import test from 'node:test'
import assert from 'node:assert/strict'
import { CATALOG, CATALOG_META } from '../lib/catalog.generated.js'
import { createOfficialClient } from '../lib/official.js'
import { buildRoutes, calculateBucket, calculateTotal, catalogProviders, normalizeCatalogRoutes, resolveModel } from '../lib/pricing.js'

test('embedded pi-ai catalog covers only DSH-served chat models with sorted tier pricing', () => {
  assert.equal(CATALOG_META.source, '@earendil-works/pi-ai')
  assert.equal(CATALOG_META.version, '1.9.0')
  assert.equal(CATALOG_META.license, 'MIT')
  const providers = Object.keys(CATALOG)
  assert.equal(providers.length, 42)
  assert.ok(providers.includes('openai') && providers.includes('anthropic') && providers.includes('google'))
  assert.equal(providers.includes('google-ai-ultra'), false)
  let models = 0
  let tiered = 0
  for (const [provider, group] of Object.entries(CATALOG)) {
    for (const [id, model] of Object.entries(group)) {
      models += 1
      assert.equal(model.id, id, `${provider}/${id} keeps its id`)
      assert.equal(typeof model.name, 'string')
      if (model.conditional) continue
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        assert.equal(typeof model[key], 'number', `${provider}/${id}.${key}`)
        assert.ok(Number.isFinite(model[key]) && model[key] >= 0)
      }
      if (model.tiers) {
        tiered += 1
        for (let i = 1; i < model.tiers.length; i += 1) {
          assert.ok(model.tiers[i].inputTokensAbove > model.tiers[i - 1].inputTokensAbove)
        }
        for (const tier of model.tiers) {
          for (const key of ['inputTokensAbove', 'input', 'output', 'cacheRead', 'cacheWrite']) {
            assert.ok(Number.isFinite(tier[key]) && tier[key] >= 0)
          }
        }
      }
    }
  }
  assert.equal(models, 1699)
  assert.ok(tiered > 20)
  // The same id is also an upstream classifier, but DSH only serves the chat
  // entry. Its real tiered chat price must not be lost to that collision.
  assert.equal(CATALOG.openai['gpt-6-luna'].conditional, undefined)
  assert.equal(CATALOG.openai['gpt-6-luna'].input, 0.1)
  assert.equal(CATALOG.openai['gpt-6-luna'].tiers[0].inputTokensAbove, 272000)
  // Image-generation-only entries are not conversation models in DSH.
  assert.equal(CATALOG.openai['gpt-image-2'], undefined)
  assert.equal(CATALOG.openrouter['black-forest-labs/flux-3-1-image'], undefined)
})

test('catalog providers stay isolated and Go aliases resolve to the live official sheet', () => {
  const provided = catalogProviders()
  assert.equal(provided.openai.kind, 'catalog')
  assert.equal(provided.openai.models['gpt-6-luna'].input, 0.1)
  provided.openai.models.injected = { input: 0, output: 0 }
  assert.equal(catalogProviders().openai.models.injected, undefined)
  const routes = buildRoutes()
  assert.equal(routes['opencode-go-new'], 'opencode-go')
  assert.equal(routes.openai, 'openai')
  assert.equal(buildRoutes({ custom: { apiKeyEnv: 'CUSTOM_KEY' } }).custom, 'opencode-go')
})

test('embedded chat catalog prices real OpenAI, Anthropic and DeepSeek entries, including tier boundaries', () => {
  const luna = CATALOG.openai['gpt-6-luna']
  const low = calculateBucket(luna, {
    inputTokens: 200_000, outputTokens: 100_000, cacheReadTokens: 50_000, cacheWriteTokens: 10_000,
    minPromptTokens: 260_000, maxPromptTokens: 260_000,
  })
  assert.equal(low.tier, null)
  assert.ok(Math.abs(low.amount - 0.07175) < 1e-12)
  const high = calculateBucket(luna, {
    inputTokens: 300_000, outputTokens: 100_000, cacheReadTokens: 50_000, cacheWriteTokens: 10_000,
    minPromptTokens: 360_000, maxPromptTokens: 360_000,
  })
  assert.equal(high.tier, 272_000)
  assert.ok(Math.abs(high.amount - 0.1385) < 1e-12)
  const mixed = calculateBucket(luna, {
    inputTokens: 250_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    minPromptTokens: 250_000, maxPromptTokens: 300_000,
  })
  assert.equal(mixed.amount, null)
  assert.equal(mixed.reason, 'tier_ambiguous')
  assert.equal(calculateBucket(CATALOG.anthropic['claude-opus-4-5'], { inputTokens: 1_000_000 }).amount, 5)
  assert.ok(Math.abs(calculateBucket(CATALOG.deepseek['deepseek-v4-pro'], { inputTokens: 1_000_000 }).amount - 1.32) < 1e-12)
})

test('DSH native DeepSeek routes use the bundled DeepSeek API catalog prices', () => {
  const routes = buildRoutes()
  assert.equal(routes['deepseek-account'], 'deepseek')
  assert.equal(routes['deepseek-official'], 'deepseek')
  assert.equal(routes.deepseek, 'deepseek')
  const pricing = { routes, providers: catalogProviders() }
  const bucket = (provider, model) => ({
    provider, model, hour: 0,
    inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0,
  })
  const total = calculateTotal(pricing, [
    bucket('deepseek-account', 'deepseek-flash'),
    bucket('deepseek-official', 'deepseek-v4-pro'),
    bucket('deepseek-account', 'unlisted-model'),
  ])
  // Flash: $0.30 input + $0.12 output + $0.006 cache read.
  // Pro:   $1.32 input + $0.396 output + $0.044 cache read.
  assert.ok(Math.abs(total.byModel['deepseek-account/deepseek-flash'].amount - 0.426) < 1e-12)
  assert.ok(Math.abs(total.byModel['deepseek-official/deepseek-v4-pro'].amount - 1.76) < 1e-12)
  assert.ok(Math.abs(total.amount - 2.186) < 1e-12)
  assert.equal(total.unpricedBuckets, 1)
  assert.equal(total.byModel['deepseek-account/unlisted-model'].reason, 'missing_model')
})

test('custom pi-ai routes map to catalog owners and optional catalog model ids without overriding built-ins', () => {
  const custom = {
    relay: 'openrouter',
    bedrock: { provider: 'amazon-bedrock', models: { 'local-nova': 'amazon.nova-pro-v1:0' } },
    openai: 'anthropic',
    'deepseek-account': 'openai',
    'deepseek-official': 'openrouter',
    'opencode-go-new': 'openai',
    broken: 'not-a-catalog-provider',
    __proto__: 'openai',
  }
  const normalized = normalizeCatalogRoutes(custom)
  assert.equal(normalized.routes.relay, 'openrouter')
  assert.equal(normalized.routes.bedrock, 'amazon-bedrock')
  assert.deepEqual(normalized.models, { bedrock: { 'local-nova': 'amazon.nova-pro-v1:0' } })
  assert.equal(normalized.routes.broken, undefined)
  const routes = buildRoutes(undefined, custom)
  assert.equal(routes.relay, 'openrouter')
  assert.equal(routes.bedrock, 'amazon-bedrock')
  assert.equal(routes.openai, 'openai')
  assert.equal(routes['deepseek-account'], 'deepseek')
  assert.equal(routes['deepseek-official'], 'deepseek')
  assert.equal(routes['opencode-go-new'], 'opencode-go')
  const pricing = { routes, routeModels: normalized.models, providers: catalogProviders() }
  assert.equal(resolveModel(pricing, 'relay', 'anthropic/claude-sonnet-4.5').id, 'anthropic/claude-sonnet-4.5')
  assert.equal(resolveModel(pricing, 'bedrock', 'local-nova').id, 'amazon.nova-pro-v1:0')
  assert.equal(resolveModel(pricing, 'constructor', 'anything'), undefined)
})

test('credential lookup tries declared Go routes and official price failure falls back to catalog', async () => {
  const seen = []
  const ctx = {
    get() {
      return {
        async resolve(name) {
          seen.push(name)
          return name === 'CUSTOM_KEY' ? { value: 'secret-value' } : undefined
        },
      }
    },
  }
  const fetchImpl = async (url) => {
    if (url.endsWith('/models')) throw new TypeError('offline')
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage')
    return {
      ok: true,
      async json() {
        return {
          usage: {
            rolling: { status: 'ok', percent: 5, resetsAt: 1 },
            weekly: { status: 'ok', percent: 2, resetsAt: 2 },
            monthly: { status: 'ok', percent: 1, resetsAt: 3 },
          },
        }
      },
    }
  }
  const client = createOfficialClient({
    ctx,
    fetchImpl,
    goRoutes: { custom: { apiKeyEnv: 'CUSTOM_KEY' } },
    catalogRoutes: { relay: 'openrouter', bedrock: { provider: 'amazon-bedrock', models: { local: 'amazon.nova-pro-v1:0' } } },
  })
  const snap = await client.snapshot({ plan: 'go' })
  assert.deepEqual(seen, ['OPENCODE_GO_API_KEY', 'CUSTOM_KEY'])
  assert.equal(snap.usage.status, 'ok')
  assert.deepEqual(snap.pricing.models, {})
  assert.equal(snap.pricing.stale, true)
  assert.equal(snap.pricing.error, 'network_error')
  assert.equal(snap.pricing.routes.custom, 'opencode-go')
  assert.equal(snap.pricing.routes.relay, 'openrouter')
  assert.deepEqual(snap.pricing.routeModels, { bedrock: { local: 'amazon.nova-pro-v1:0' } })
  assert.equal(snap.pricing.providers.openai.kind, 'catalog')
  assert.equal(snap.pricing.providers['opencode-go'].kind, 'catalog-fallback')
  assert.ok(snap.pricing.providers['opencode-go'].models['deepseek-v4.1-flash'])
  assert.equal(JSON.stringify(snap).includes('secret-value'), false)
})
