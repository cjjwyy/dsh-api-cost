/**
 * Normalize the public OpenCode Go price sheet and calculate the USD list
 * price of a token bucket. No network or credential access happens here.
 */

export const PRICE_URL = 'https://opencode.ai/inference/go/v1/models'
export const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
export const USAGE_DOCS_URL = 'https://opencode.ai/docs/console/go/'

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
  const needs = [
    ['input', 'inputTokens', model.input],
    ['output', 'outputTokens', model.output],
    ['cacheRead', 'cacheReadTokens', model.cacheRead],
    ['cacheWrite', 'cacheWriteTokens', model.cacheWrite],
  ]
  let amount = 0
  for (const [label, field, price] of needs) {
    const tokens = bucket[field] ?? 0
    if (tokens === 0) continue
    if (price === null || price === undefined) return { amount: null, reason: `unpriced_${label}` }
    amount += tokens * price
  }
  const factor = multiplierAt(model.multipliers, bucket.hour)
  return { amount: amount * factor / 1e6, factor }
}

export function calculateTotal(models, buckets) {
  const byModel = {}
  let total = 0
  let unpricedBuckets = 0
  for (const bucket of buckets ?? []) {
    const key = `${bucket.provider}/${bucket.model}`
    const priced = bucket.provider === 'opencode-go' ? calculateBucket(models?.[bucket.model], bucket) : { amount: null, reason: 'unsupported_provider' }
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
