/**
 * Normalize public price sheets and calculate the USD list price of a token
 * bucket. The catalogue is bundled from the pi-ai package shipped with DSH;
 * OpenCode Go is refreshed live by official.js. No network or credential
 * access happens here.
 */

import { CATALOG, CATALOG_META } from './catalog.generated.js'

export const PRICE_URL = 'https://opencode.ai/inference/go/v1/models'
export const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
export const USAGE_DOCS_URL = 'https://opencode.ai/docs/console/go/'

export const CATALOG_LABEL = 'DSH 内置模型目录'

/**
 * Routes known to share the official OpenCode Go price sheet and account
 * usage. `opencode-go-new` is a user-declared DSH route whose base URL points
 * at opencode.ai/inference/go/openai/v1. Deployments can extend or replace
 * this table through plugin config `goRoutes: { route: { apiKeyEnv } }`.
 */
export const DEFAULT_GO_ROUTES = Object.freeze({
  'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
  'opencode-go-new': { apiKeyEnv: 'OPENCODE_GO_NEW_API_KEY' },
})

/**
 * DSH's native DeepSeek adapters use route ids that differ from the pi-ai
 * catalogue owner `deepseek`. Account and DeepSeek API routes bill at the
 * official DeepSeek API prices bundled in that catalogue, so recognize both
 * without requiring a custom relay mapping.
 */
export const DEEPSEEK_DSH_ROUTES = Object.freeze({
  'deepseek-account': 'deepseek',
  'deepseek-official': 'deepseek',
})

export function normalizeGoRoutes(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : DEFAULT_GO_ROUTES
  const routes = {}
  const entries = Object.entries(source)
  const defaultGo = entries.find(([route]) => route === 'opencode-go')
  const defaultGoKey = typeof defaultGo?.[1] === 'string' ? defaultGo[1] : defaultGo?.[1]?.apiKeyEnv
  routes['opencode-go'] = {
    apiKeyEnv: typeof defaultGoKey === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(defaultGoKey)
      ? defaultGoKey : DEFAULT_GO_ROUTES['opencode-go'].apiKeyEnv,
  }
  for (const [route, value] of entries) {
    if (!route || route.length > 300 || route === 'opencode-go' || RESERVED_KEYS.has(route)) continue
    const apiKeyEnv = typeof value === 'string' ? value : value?.apiKeyEnv
    if (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) continue
    routes[route] = { apiKeyEnv }
  }
  return routes
}

export function catalogProviders() {
  const providers = {}
  for (const [id, models] of Object.entries(CATALOG)) {
    const copy = {}
    for (const [modelId, model] of Object.entries(models)) {
      copy[modelId] = {
        ...model,
        ...(Array.isArray(model.tiers) ? { tiers: model.tiers.map((tier) => ({ ...tier })) } : {}),
      }
    }
    providers[id] = {
      kind: 'catalog',
      label: id,
      source: CATALOG_META.source,
      version: CATALOG_META.version,
      fetchedAt: CATALOG_META.generatedAt,
      models: copy,
    }
  }
  return providers
}

const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * Map a custom pi-ai route to a provider in the bundled catalogue. The
 * optional `models` map translates local model ids to catalogue ids, for
 * relays or deployments that rename them. No prices are user-supplied.
 */
export function normalizeCatalogRoutes(input) {
  const routes = {}
  const models = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { routes, models }
  for (const [route, value] of Object.entries(input)) {
    if (!route || route.length > 300 || RESERVED_KEYS.has(route)) continue
    const owner = typeof value === 'string' ? value : value?.provider ?? value?.catalog
    if (typeof owner !== 'string' || !Object.hasOwn(CATALOG, owner) || owner === 'opencode-go') continue
    routes[route] = owner
    const aliases = value && typeof value === 'object' && !Array.isArray(value) ? value.models : null
    if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) continue
    const mapped = {}
    for (const [localId, catalogId] of Object.entries(aliases)) {
      if (!localId || localId.length > 300 || RESERVED_KEYS.has(localId)
        || typeof catalogId !== 'string' || !catalogId || catalogId.length > 300) continue
      mapped[localId] = catalogId
    }
    if (Object.keys(mapped).length > 0) models[route] = mapped
  }
  return { routes, models }
}

/** Provider route -> catalogue owner. Everything not listed is unpriced. */
export function buildRoutes(goRoutes = DEFAULT_GO_ROUTES, catalogRoutes = {}) {
  const routes = {}
  for (const id of Object.keys(CATALOG)) routes[id] = id
  for (const [id, owner] of Object.entries(DEEPSEEK_DSH_ROUTES)) routes[id] = owner
  const enabled = normalizeGoRoutes(goRoutes)
  for (const id of Object.keys(enabled)) routes[id] = 'opencode-go'
  const custom = normalizeCatalogRoutes(catalogRoutes).routes
  for (const id of Object.keys(custom)) {
    if (!Object.hasOwn(routes, id)) routes[id] = custom[id]
  }
  return routes
}

export function goRouteEntries(goRoutes = DEFAULT_GO_ROUTES) {
  return Object.entries(normalizeGoRoutes(goRoutes))
}

export const PLANS = Object.freeze([
  { id: 'api', label: 'API 按量', subscription: false },
  { id: 'go', label: 'Go', subscription: true },
  { id: 'go-plus', label: 'Go Plus', subscription: true },
  { id: 'go-teams', label: 'Go Teams', subscription: true },
])

export const WINDOWS = Object.freeze([
  { id: 'rolling', label: '5 小时', share: 0.2 },
  { id: 'weekly', label: '每周', share: 0.5 },
  { id: 'monthly', label: '每月', share: 1 },
])

export function isPlan(id) {
  return PLANS.some((plan) => plan.id === id)
}

function rate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function optionalObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeMultipliers(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => {
    return item && typeof item === 'object'
      && item.when && typeof item.when === 'object'
      && typeof item.factor === 'number' && Number.isFinite(item.factor) && item.factor > 0
  }).map((item) => ({ when: item.when, factor: item.factor }))
}

/**
 * Keep the pricing fields used by the meter. A model with non-numeric or
 * conditional pricing is still listed, but the calculator will refuse to
 * produce a misleading number for it.
 */
export function normalizePricing(payload, fetchedAt = Date.now()) {
  if (!payload || !Array.isArray(payload.data)) {
    throw new TypeError('Invalid price sheet: expected a data array')
  }
  const models = {}
  for (const raw of payload.data) {
    if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) continue
    const cost = optionalObject(raw.cost)
    const text = optionalObject(cost.text)
    const input = optionalObject(text.input)
    const output = optionalObject(text.output)
    const cache = optionalObject(input.cache)
    const overrides = input.overrides !== undefined || output.overrides !== undefined
    const monthlyUsage = {}
    for (const [plan, amount] of Object.entries(optionalObject(raw.go?.monthly_usage))) {
      const n = rate(amount)
      if (n !== null) monthlyUsage[plan] = n
    }
    models[raw.id] = {
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
      input: rate(input.price),
      output: rate(output.price),
      cacheRead: rate(cache.read),
      cacheWrite: rate(cache.write),
      conditional: overrides,
      multipliers: normalizeMultipliers(cost.multipliers),
      monthlyUsage,
    }
  }
  if (Object.keys(models).length === 0) {
    throw new TypeError('Invalid price sheet: no models')
  }
  return { source: PRICE_URL, fetchedAt, models }
}

/**
 * Resolve a provider route through the snapshot's route table. Pricing data
 * from before multi-provider support has only `models` for official Go.
 */
export function resolveModel(pricing, provider, modelId) {
  let owner
  if (pricing?.routes && Object.hasOwn(pricing.routes, provider)) owner = pricing.routes[provider]
  else if (provider === 'opencode-go') owner = 'opencode-go'
  if (!owner) return undefined
  const aliases = pricing?.routeModels && Object.hasOwn(pricing.routeModels, provider) ? pricing.routeModels[provider] : null
  const alias = aliases && Object.hasOwn(aliases, modelId) ? aliases[modelId] : undefined
  const resolvedId = alias ?? modelId
  const providerData = pricing?.providers && Object.hasOwn(pricing.providers, owner) ? pricing.providers[owner] : null
  if (providerData) {
    const models = providerData.models
    return models && Object.hasOwn(models, resolvedId) ? models[resolvedId] : undefined
  }
  const models = pricing?.models
  return owner === 'opencode-go' && models && Object.hasOwn(models, resolvedId) ? models[resolvedId] : undefined
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function normalizeClock(value) {
  if (typeof value !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return null
  return h * 60 + min
}

function compareClock(actual, operator, expected) {
  const limit = normalizeClock(expected)
  if (limit === null) return false
  if (operator === 'gte') return actual >= limit
  if (operator === 'gt') return actual > limit
  if (operator === 'lte') return actual <= limit
  if (operator === 'lt') return actual < limit
  if (operator === 'eq') return actual === limit
  return false
}

/**
 * Evaluate the small condition vocabulary used by the official sheet:
 * all/any, utc_days, utc_hours. Unknown conditions never match, so a new
 * server-side rule fails closed instead of silently undercharging.
 */
export function matchesWindow(condition, when) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false
  const date = new Date(when)
  if (!Number.isFinite(date.getTime())) return false
  if (Array.isArray(condition.all)) {
    if (!condition.all.every((part) => matchesWindow(part, when))) return false
  }
  if (Array.isArray(condition.any)) {
    if (!condition.any.some((part) => matchesWindow(part, when))) return false
  }
  for (const [key, rule] of Object.entries(condition)) {
    if (key === 'all' || key === 'any') continue
    if (key === 'utc_days') {
      if (!rule || typeof rule !== 'object' || !Array.isArray(rule.in)) return false
      if (!rule.in.includes(DAYS[date.getUTCDay()])) return false
      continue
    }
    if (key === 'utc_hours') {
      if (!rule || typeof rule !== 'object') return false
      const actual = date.getUTCHours() * 60 + date.getUTCMinutes()
      const checks = Object.entries(rule)
      if (checks.length === 0) return false
      if (!checks.every(([operator, expected]) => compareClock(actual, operator, expected))) return false
      continue
    }
    return false
  }
  return true
}

export function multiplierAt(multipliers, when) {
  if (!Array.isArray(multipliers)) return 1
  let factor = 1
  for (const rule of multipliers) {
    if (rule && matchesWindow(rule.when, when)) factor *= rule.factor
  }
  return factor
}

/**
 * `inputTokens` excludes cached reads in DSH's usage object. Rates are USD per
 * million tokens. This is a list-price estimate before credits or discounts.
 */
export function calculateBucket(model, bucket) {
  if (!model) return { amount: null, reason: 'missing_model' }
  if (model.conditional) return { amount: null, reason: 'conditional_pricing' }
  const tokens = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    .map((field) => bucket[field] ?? 0)
  if (tokens.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    return { amount: null, reason: 'invalid_usage' }
  }
  const tiers = Array.isArray(model.tiers) ? model.tiers : []
  let rates = model
  let tier = null
  if (tiers.length > 0) {
    const promptTokens = tokens[0] + tokens[2] + tokens[3]
    const tierIndex = (value) => {
      let index = -1
      for (let i = 0; i < tiers.length; i += 1) {
        if (value > tiers[i].inputTokensAbove) index = i
      }
      return index
    }
    let index
    const min = bucket.minPromptTokens
    const max = bucket.maxPromptTokens
    const validRange = typeof min === 'number' && Number.isFinite(min) && min >= 0
      && typeof max === 'number' && Number.isFinite(max) && max >= min
    if (validRange) {
      const low = tierIndex(min)
      const high = tierIndex(max)
      if (low !== high) return { amount: null, reason: 'tier_ambiguous' }
      index = high
    } else if (min !== undefined && min !== null || max !== undefined && max !== null) {
      return { amount: null, reason: 'invalid_usage' }
    } else if ((bucket.responses ?? 1) === 1) {
      // A single response's aggregate is its per-response prompt size.
      index = tierIndex(promptTokens)
    } else if (promptTokens <= tiers[0].inputTokensAbove) {
      // With only an old aggregate bucket, all responses can be placed in
      // the base tier only when their combined prompt is still below it.
      index = -1
    } else {
      // Multiple historical responses may have crossed a threshold
      // separately even if their aggregate is above it. Do not guess.
      return { amount: null, reason: 'tier_ambiguous' }
    }
    if (index >= 0) {
      rates = tiers[index]
      tier = tiers[index].inputTokensAbove
    }
  }
  const needs = [
    ['input', 'inputTokens', rates.input],
    ['output', 'outputTokens', rates.output],
    ['cacheRead', 'cacheReadTokens', rates.cacheRead],
    ['cacheWrite', 'cacheWriteTokens', rates.cacheWrite],
  ]
  let amount = 0
  for (let index = 0; index < needs.length; index += 1) {
    const [label, , price] = needs[index]
    const count = tokens[index]
    if (count === 0) continue
    if (price === null || price === undefined) return { amount: null, reason: `unpriced_${label}` }
    amount += count * price
  }
  const multipliers = Array.isArray(model.multipliers) ? model.multipliers : []
  if (multipliers.length > 0 && (typeof bucket.hour !== 'number' || !Number.isFinite(bucket.hour) || bucket.hour < 0)) {
    return { amount: null, reason: 'invalid_usage' }
  }
  const factor = multiplierAt(multipliers, bucket.hour)
  return { amount: amount * factor / 1e6, factor, tier }
}

export function calculateTotal(pricing, buckets) {
  const routed = Boolean(pricing && (pricing.routes || pricing.providers))
  const byModel = {}
  let total = 0
  let unpricedBuckets = 0
  for (const bucket of buckets ?? []) {
    const key = `${bucket.provider}/${bucket.model}`
    let model
    if (routed) model = resolveModel(pricing, bucket.provider, bucket.model)
    else if (bucket.provider === 'opencode-go') model = pricing?.[bucket.model]
    let missingReason = 'unsupported_provider'
    if (routed ? Boolean(pricing?.routes && Object.hasOwn(pricing.routes, bucket.provider)) : bucket.provider === 'opencode-go') {
      missingReason = 'missing_model'
    }
    const priced = model ? calculateBucket(model, bucket) : { amount: null, reason: missingReason }
    if (priced.amount === null) {
      unpricedBuckets += 1
      byModel[key] ??= { amount: null, buckets: 0, reason: priced.reason }
      byModel[key].buckets += 1
    } else {
      total += priced.amount
      byModel[key] ??= { amount: 0, buckets: 0 }
      byModel[key].amount += priced.amount
      byModel[key].buckets += 1
    }
  }
  return { amount: total, unpricedBuckets, byModel }
}

export function planLabel(plan) {
  return PLANS.find((item) => item.id === plan)?.label ?? plan
}

/** Official Go limits: rolling 5h = 20%, weekly = 50%, monthly = 100%. */
export function windowQuota(model, plan, windowId) {
  const window = WINDOWS.find((item) => item.id === windowId)
  const monthly = model?.monthlyUsage?.[plan]
  if (!window || typeof monthly !== 'number' || !Number.isFinite(monthly) || monthly < 0) return null
  return monthly * window.share
}

export function quotaUsed(model, plan, windowId, percent) {
  const quota = windowQuota(model, plan, windowId)
  if (quota === null || typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return null
  return { used: quota * percent / 100, quota }
}

export function formatUsd(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '--'
  if (amount === 0) return '$0.00'
  if (amount < 0.0001) return `$${amount.toFixed(6)}`
  if (amount < 1) return `$${amount.toFixed(4)}`
  if (amount < 100) return `$${amount.toFixed(3)}`
  if (amount < 10000) return `$${amount.toFixed(2)}`
  return `$${Math.round(amount).toLocaleString('en-US')}`
}

export function formatQuota(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '--'
  if (Number.isInteger(amount)) return `$${amount}`
  if (amount < 0.01) return `$${amount.toFixed(4)}`
  if (amount < 1) return `$${amount.toFixed(2)}`
  return `$${amount.toFixed(2).replace(/\.?0+$/, '')}`
}
