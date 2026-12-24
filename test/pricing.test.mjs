import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_GO_ROUTES, buildRoutes, calculateBucket, calculateTotal, formatQuota, formatUsd,
  matchesWindow, multiplierAt, normalizeGoRoutes, normalizePricing, quotaUsed, resolveModel,
  windowQuota,
} from '../lib/pricing.js'

const RAW = {
  data: [
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      cost: {
        text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } },
        multipliers: [{
          when: {
            utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
            any: [
              { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
              { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] },
            ],
          },
          factor: 2,
        }],
      },
      go: { monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 } },
    },
    {
      id: 'tiered-model',
      cost: {
        text: {
          input: { price: 1.2, cache: { read: 0.1, write: 1.5 }, overrides: [{ threshold: 128000, price: 2.4 }] },
          output: { price: 4.5 },
        },
      },
      go: { monthly_usage: { go: 15 } },
    },
    { id: 'zero-output', cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
  ],
}

test('normalizes numeric official rates, caches, multipliers and plan allowances', () => {
  const normalized = normalizePricing(RAW, 1234)
  assert.equal(normalized.fetchedAt, 1234)
  assert.equal(normalized.models['deepseek-v4.1-flash'].input, 0.15)
  assert.equal(normalized.models['deepseek-v4.1-flash'].cacheRead, 0.003)
  assert.equal(normalized.models['deepseek-v4.1-flash'].cacheWrite, null)
  assert.equal(normalized.models['deepseek-v4.1-flash'].conditional, false)
  assert.equal(normalized.models['deepseek-v4.1-flash'].multipliers.length, 1)
  assert.deepEqual(normalized.models['deepseek-v4.1-flash'].monthlyUsage, { go: 100, 'go-plus': 200, 'go-teams': 105 })
  assert.equal(normalized.models['tiered-model'].conditional, true)
  assert.equal(normalized.models['tiered-model'].cacheWrite, 1.5)
  assert.equal(normalized.models['zero-output'].output, 0)
  assert.throws(() => normalizePricing({}), /Invalid price sheet/)
  assert.throws(() => normalizePricing({ data: [] }), /no models/)
})

test('peak multiplier uses UTC weekday and half-open windows', () => {
  const rules = normalizePricing(RAW).models['deepseek-v4.1-flash'].multipliers
  assert.equal(new Date(Date.UTC(2026, 11, 24, 0, 59, 59)).getUTCDay(), 4)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 24, 0, 59, 59)), 1)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 24, 1, 0, 0)), 2)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 24, 3, 59, 59)), 2)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 24, 4, 0, 0)), 1)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 24, 6, 0, 0)), 2)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 24, 10, 0, 0)), 1)
  assert.equal(multiplierAt(rules, Date.UTC(2026, 11, 26, 2, 0, 0)), 1, 'Saturday is off-peak')
  assert.equal(matchesWindow({ utc_days: { in: ['thu'] } }, Date.UTC(2026, 11, 24, 2)), true)
  assert.equal(matchesWindow({ future_rule: true }, Date.UTC(2026, 11, 24, 2)), false)
})

test('calculates DSH usage without double-counting cached input', () => {
  const models = normalizePricing(RAW).models
  const model = models['deepseek-v4.1-flash']
  const bucket = {
    hour: Date.UTC(2026, 11, 24, 2),
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cacheReadTokens: 2_000_000,
  }
  const peak = calculateBucket(model, bucket)
  assert.equal(peak.factor, 2)
  assert.ok(Math.abs(peak.amount - 0.912) < 1e-12, '(.15 + .3 + .006) * 2')
  const base = calculateBucket(model, { ...bucket, hour: Date.UTC(2026, 11, 24, 12) })
  assert.equal(base.factor, 1)
  assert.ok(Math.abs(base.amount - 0.456) < 1e-12)
})

test('fails closed for conditional, unknown or incomplete prices', () => {
  const models = normalizePricing(RAW).models
  const tokens = { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, hour: 0 }
  assert.equal(calculateBucket(models['tiered-model'], tokens).amount, null)
  assert.equal(calculateBucket(models['tiered-model'], tokens).reason, 'conditional_pricing')
  assert.equal(calculateBucket(undefined, tokens).reason, 'missing_model')
  assert.equal(calculateBucket(models['deepseek-v4.1-flash'], { ...tokens, cacheWriteTokens: 10 }).reason, 'unpriced_cacheWrite')
  assert.equal(calculateBucket(models['zero-output'], tokens).amount, 0)
})

test('total keeps priced value separate from unsupported buckets', () => {
  const models = normalizePricing(RAW).models
  const result = calculateTotal(models, [
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', hour: 0, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { provider: 'other', model: 'deepseek-v4.1-flash', hour: 0, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { provider: 'opencode-go', model: 'tiered-model', hour: 0, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ])
  assert.ok(Math.abs(result.amount - 0.15) < 1e-12)
  assert.equal(result.unpricedBuckets, 2)
  assert.equal(result.byModel['other/deepseek-v4.1-flash'].reason, 'unsupported_provider')
  assert.equal(result.byModel['opencode-go/tiered-model'].reason, 'conditional_pricing')
})

test('subscription allowance is model and plan specific', () => {
  const model = normalizePricing(RAW).models['deepseek-v4.1-flash']
  assert.equal(windowQuota(model, 'go', 'rolling'), 20)
  assert.equal(windowQuota(model, 'go', 'weekly'), 50)
  assert.equal(windowQuota(model, 'go', 'monthly'), 100)
  assert.equal(windowQuota(model, 'go-plus', 'rolling'), 40)
  assert.equal(windowQuota(model, 'go-teams', 'rolling'), 21)
  assert.equal(windowQuota(model, 'api', 'rolling'), null)
  assert.equal(windowQuota(model, 'missing', 'rolling'), null)
  const used = quotaUsed(model, 'go', 'rolling', 12.5)
  assert.equal(used.quota, 20)
  assert.equal(used.used, 2.5)
  assert.equal(quotaUsed(model, 'go', 'rolling', -1), null)
})

test('formatting is stable for tiny and large USD amounts', () => {
  assert.equal(formatUsd(0), '$0.00')
  assert.equal(formatUsd(0.0000123), '$0.000012')
  assert.equal(formatUsd(0.04123), '$0.0412')
  assert.equal(formatUsd(12.3456), '$12.346')
  assert.equal(formatUsd(123.456), '$123.46')
  assert.equal(formatUsd(null), '--')
  assert.equal(formatQuota(0), '$0')
  assert.equal(formatQuota(0.4), '$0.40')
  assert.equal(formatQuota(0.0012), '$0.0012')
  assert.equal(formatQuota(20), '$20')
})

test('tiered rates use per-response prompt size and refuse ambiguous aggregates', () => {
  const model = {
    input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.2, multipliers: [],
    tiers: [{ inputTokensAbove: 1000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2.4 }],
  }
  const tokens = { inputTokens: 600, outputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100, hour: 0 }
  const base = calculateBucket(model, { ...tokens, minPromptTokens: 700, maxPromptTokens: 1000 })
  assert.equal(base.tier, null)
  assert.ok(Math.abs(base.amount - 0.00095) < 1e-12)
  const high = calculateBucket(model, { ...tokens, minPromptTokens: 1001, maxPromptTokens: 1001 })
  assert.equal(high.tier, 1000)
  assert.ok(Math.abs(high.amount - 0.0018) < 1e-12)
  assert.equal(calculateBucket(model, { ...tokens, minPromptTokens: 1000, maxPromptTokens: 1001 }).reason, 'tier_ambiguous')
  assert.equal(calculateBucket(model, { ...tokens, minPromptTokens: 1200, maxPromptTokens: 1100 }).reason, 'invalid_usage')
  assert.equal(calculateBucket(model, { ...tokens, minPromptTokens: 900 }).reason, 'invalid_usage')
  assert.equal(calculateBucket(model, { ...tokens, responses: 1 }).tier, null)
  assert.equal(calculateBucket(model, { ...tokens, inputTokens: 700, responses: 1 }).tier, 1000)
  assert.equal(calculateBucket(model, { ...tokens, inputTokens: 700, responses: 2 }).reason, 'tier_ambiguous')
  assert.equal(calculateBucket(model, { ...tokens, inputTokens: 500, responses: 2 }).tier, null)
  assert.equal(calculateBucket(model, { ...tokens, inputTokens: '600' }).reason, 'invalid_usage')
  assert.equal(calculateBucket({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, { ...tokens, inputTokens: -1 }).reason, 'invalid_usage')
  assert.equal(calculateBucket({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, { ...tokens, inputTokens: '600' }).reason, 'invalid_usage')
  assert.equal(calculateBucket({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, multipliers: [{ when: {}, factor: 1.5 }] }, { ...tokens, hour: undefined }).reason, 'invalid_usage')
})

test('routes price catalog providers, Go aliases, and custom Go routes', () => {
  const routes = buildRoutes({ 'opencode-go': {}, 'opencode-go-new': { apiKeyEnv: 'GO_KEY' }, custom: { apiKeyEnv: 'CUSTOM_KEY' } })
  assert.equal(routes.openai, 'openai')
  assert.equal(routes['opencode-go-new'], 'opencode-go')
  assert.equal(routes.custom, 'opencode-go')
  assert.equal(routes.unlisted, undefined)
  assert.equal(DEFAULT_GO_ROUTES['opencode-go-new'].apiKeyEnv, 'OPENCODE_GO_NEW_API_KEY')
  assert.equal(normalizeGoRoutes({ custom: { apiKeyEnv: 'BAD KEY' } })['opencode-go'].apiKeyEnv, 'OPENCODE_GO_API_KEY')
  const models = normalizePricing(RAW).models
  const pricing = {
    routes,
    providers: {
      openai: { models: { 'gpt-test': { input: 1, output: 10, cacheRead: 0.25, cacheWrite: 1.25, multipliers: [] } } },
      'opencode-go': { models },
    },
  }
  assert.equal(resolveModel(pricing, 'opencode-go-new', 'deepseek-v4.1-flash').input, 0.15)
  assert.equal(resolveModel(pricing, 'openai', 'missing'), undefined)
  const token = (provider, model, hour = Date.UTC(2026, 11, 24, 12)) => ({
    provider, model, hour, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  })
  const total = calculateTotal(pricing, [
    token('openai', 'gpt-test'),
    token('opencode-go-new', 'deepseek-v4.1-flash'),
    token('custom', 'deepseek-v4.1-flash'),
    token('anthropic', 'missing-model'),
    token('unknown', 'whatever'),
  ])
  assert.ok(Math.abs(total.amount - 1.3) < 1e-12)
  assert.equal(total.unpricedBuckets, 2)
  assert.equal(total.byModel['anthropic/missing-model'].reason, 'missing_model')
  assert.equal(total.byModel['unknown/whatever'].reason, 'unsupported_provider')
})
