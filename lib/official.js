import { createHash } from 'node:crypto'
import {
  PLANS, PRICE_URL, USAGE_URL, buildRoutes, catalogProviders,
  normalizeCatalogRoutes, normalizeGoRoutes, normalizePricing,
} from './pricing.js'

const PRICE_TTL_MS = 6 * 60 * 60 * 1000
const USAGE_TTL_MS = 15 * 1000
const ERROR_TTL_MS = 5 * 1000
const TIMEOUT_MS = 9000

class HttpError extends Error {
  constructor(status) {
    super(`Official endpoint returned HTTP ${status}`)
    this.status = status
  }
}

function failureCode(error) {
  if (error instanceof HttpError) return `http_${error.status}`
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout'
  if (error instanceof SyntaxError) return 'invalid_response'
  if (error instanceof TypeError && /Invalid price sheet/.test(error.message)) return 'invalid_price_sheet'
  return 'network_error'
}

function resetTime(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (typeof raw.percent !== 'number' || !Number.isFinite(raw.percent) || raw.percent < 0) return null
  return {
    status: raw.status === 'rate-limited' ? 'rate-limited' : 'ok',
    percent: raw.percent,
    resetsAt: resetTime(raw.resetsAt ?? raw.resets_at),
  }
}

export function normalizeUsage(payload, fetchedAt) {
  const raw = payload?.usage
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const windows = {}
  for (const id of ['rolling', 'weekly', 'monthly']) {
    const window = normalizeWindow(raw[id])
    if (window === null) return null
    windows[id] = window
  }
  return { status: 'ok', fetchedAt, windows }
}

/**
 * Server-side official data client. The credential is resolved for each usage
 * request and is used only as the Authorization header to opencode.ai; it is
 * never cached in plaintext here and never included in a returned snapshot.
 */
export function createOfficialClient(options = {}) {
  const ctx = options.ctx
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? Date.now
  const goRoutes = normalizeGoRoutes(options.goRoutes)
  const catalogRoutes = normalizeCatalogRoutes(options.catalogRoutes)
  const routes = buildRoutes(goRoutes, catalogRoutes.routes)
  const catalog = catalogProviders()
  const catalogFallback = {
    ...catalog,
    'opencode-go': {
      ...catalog['opencode-go'],
      kind: 'catalog-fallback',
      label: 'OpenCode Go',
      stale: true,
    },
  }
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const priceTtl = options.priceTtl ?? PRICE_TTL_MS
  const usageTtl = options.usageTtl ?? USAGE_TTL_MS
  let priceCache = null
  let priceFailure = null
  let priceInflight = null
  let pendingUsage = null
  const usageCache = new Map()

  async function requestJson(url, headers = {}) {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'dsh-api-cost/0.2.0', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new HttpError(response.status)
    try {
      return await response.json()
    } catch (error) {
      if (error?.name === 'SyntaxError') throw error
      throw error
    }
  }

  async function refreshPricing() {
    try {
      const payload = await requestJson(PRICE_URL)
      const normalized = normalizePricing(payload, now())
      const value = {
        source: normalized.source,
        fetchedAt: normalized.fetchedAt,
        models: normalized.models,
        providers: {
          ...catalog,
          'opencode-go': {
            kind: 'official-live',
            label: 'OpenCode Go',
            source: normalized.source,
            fetchedAt: normalized.fetchedAt,
            models: normalized.models,
            stale: false,
          },
        },
        routes,
        routeModels: catalogRoutes.models,
      }
      priceCache = { value, receivedAt: now() }
      priceFailure = null
      return { ...value, stale: false }
    } catch (error) {
      priceFailure = failureCode(error)
      if (priceCache) {
        const previous = priceCache.value.providers['opencode-go']
        return {
          ...priceCache.value,
          stale: true,
          refreshError: priceFailure,
          providers: {
            ...priceCache.value.providers,
            'opencode-go': { ...previous, stale: true, refreshError: priceFailure },
          },
        }
      }
      return {
        source: PRICE_URL,
        fetchedAt: null,
        models: {},
        providers: catalogFallback,
        routes,
        routeModels: catalogRoutes.models,
        stale: true,
        error: priceFailure,
      }
    }
  }

  async function getPricing(force = false) {
    const current = now()
    const fresh = priceCache && current - priceCache.receivedAt < priceTtl
    if (!force && fresh) return { ...priceCache.value, stale: false }
    // A forced refresh joins any request already in progress; an in-flight
    // response was fetched after this call, so it is safe to share.
    if (!priceInflight) {
      priceInflight = refreshPricing().finally(() => { priceInflight = null })
    }
    const result = await priceInflight
    if (result.models && Object.keys(result.models).length === 0 && priceCache) {
      return { ...priceCache.value, stale: true, refreshError: priceFailure ?? 'refresh_failed' }
    }
    return result
  }

  async function readUsage(force) {
    let service
    try {
      service = ctx?.get?.('credentials')
    } catch {
      service = undefined
    }
    if (!service || typeof service.resolve !== 'function') {
      return { status: 'not_configured', fetchedAt: now(), error: 'credentials_service_unavailable' }
    }
    let key = ''
    let rejected = false
    // A deployment may declare the official Go endpoint under another route
    // name. Try the conventional route first, then its declared aliases.
    for (const { apiKeyEnv } of Object.values(goRoutes)) {
      let credential
      try {
        credential = await service.resolve(apiKeyEnv)
      } catch {
        rejected = true
        continue
      }
      const candidate = typeof credential?.value === 'string' ? credential.value.trim() : ''
      if (candidate) {
        key = candidate
        break
      }
    }
    if (!key) {
      return rejected
        ? { status: 'error', fetchedAt: now(), error: 'credential_resolution_failed' }
        : { status: 'not_configured', fetchedAt: now() }
    }
    const digest = createHash('sha256').update(key).digest('hex')
    const cached = usageCache.get(digest)
    const current = now()
    if (!force && cached && current - cached.receivedAt < (cached.value.status === 'ok' ? usageTtl : Math.min(usageTtl, ERROR_TTL_MS))) {
      return cached.value
    }
    let value
    try {
      const payload = await requestJson(USAGE_URL, { authorization: `Bearer ${key}` })
      const normalized = normalizeUsage(payload, now())
      value = normalized ?? { status: 'error', fetchedAt: now(), error: 'invalid_usage_response' }
    } catch (error) {
      const code = failureCode(error)
      if (code === 'http_401' || code === 'http_403') value = { status: 'auth_error', fetchedAt: now(), error: code }
      else if (code === 'http_429') value = { status: 'rate_limited', fetchedAt: now(), error: code }
      else value = { status: 'error', fetchedAt: now(), error: code }
    }
    if (usageCache.size > 20) usageCache.clear()
    usageCache.set(digest, { receivedAt: now(), value })
    return value
  }

  // Ordinary polling coalesces concurrent callers; an explicit refresh always
  // starts its own request and is never silently replaced by a cached result.
  async function getUsageSafe(force = false) {
    if (!force && pendingUsage) return pendingUsage
    const task = readUsage(force)
    if (!force) {
      pendingUsage = task
      task.finally(() => { if (pendingUsage === task) pendingUsage = null })
    }
    return task
  }

  async function snapshot(input = {}) {
    const plan = PLANS.some((item) => item.id === input.plan) ? input.plan : 'go'
    const force = input.refresh === true
    const usagePromise = plan === 'api'
      ? Promise.resolve({ status: 'not_requested', fetchedAt: now() })
      : getUsageSafe(force)
    const [pricing, usage] = await Promise.all([getPricing(force), usagePromise])
    return { ok: true, now: now(), plans: PLANS, pricing, usage }
  }

  return { getPricing, getUsage: getUsageSafe, snapshot }
}
