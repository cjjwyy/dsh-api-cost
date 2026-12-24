import test from 'node:test'
import assert from 'node:assert/strict'
import { createOfficialClient, normalizeUsage } from '../lib/official.js'

const SECRET = 'sk-test-never-return-this'
const PRICES = {
  data: [{
    id: 'deepseek-v4.1-flash',
    cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
    go: { monthly_usage: { go: 100 } },
  }],
}
const USAGE = {
  usage: {
    rolling: { status: 'ok', percent: 12, resetsAt: '2026-12-24T14:00:00Z' },
    weekly: { status: 'ok', percent: 4, resetsAt: 1798147200 },
    monthly: { status: 'rate-limited', percent: 100, resetsAt: 1798732800000 },
  },
}

function context(credential = { value: SECRET }, seen = []) {
  return {
    get(name) {
      if (name !== 'credentials') return undefined
      return {
        async resolve(key) {
          seen.push(key)
          return credential
        },
      }
    },
  }
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

test('normalizes all three official windows and reset timestamps', () => {
  const result = normalizeUsage(USAGE, 123)
  assert.equal(result.status, 'ok')
  assert.equal(result.windows.rolling.percent, 12)
  assert.equal(result.windows.rolling.resetsAt, Date.parse('2026-12-24T14:00:00Z'))
  assert.equal(result.windows.monthly.status, 'rate-limited')
  assert.equal(result.windows.weekly.resetsAt, 1798147200 * 1000)
  assert.equal(normalizeUsage({ usage: {} }, 123), null)
  assert.equal(normalizeUsage({}, 123), null)
})

test('pricing is cached, refreshes after TTL, and never sends credentials', async () => {
  let clock = 1000
  let calls = 0
  const fetchImpl = async (url, init) => {
    calls += 1
    assert.equal(url, 'https://opencode.ai/inference/go/v1/models')
    assert.equal(init.headers.authorization, undefined)
    assert.equal(init.method, 'GET')
    return response(200, PRICES)
  }
  const client = createOfficialClient({ ctx: context(), fetchImpl, now: () => clock, priceTtl: 100, usageTtl: 50 })
  const first = await client.getPricing()
  const second = await client.getPricing()
  assert.equal(calls, 1)
  assert.equal(first.stale, false)
  assert.equal(second.models['deepseek-v4.1-flash'].input, 0.15)
  await client.getPricing(true)
  assert.equal(calls, 2)
  clock += 101
  await client.getPricing()
  assert.equal(calls, 3)
})

test('failed price refresh keeps last official cache; initial failure returns no models', async () => {
  let clock = 1000
  let mode = 'fail'
  const fetchImpl = async () => {
    if (mode === 'fail') throw new TypeError('network down')
    return response(200, PRICES)
  }
  const client = createOfficialClient({ ctx: context(), fetchImpl, now: () => clock, priceTtl: 100 })
  const empty = await client.getPricing()
  assert.deepEqual(empty.models, {})
  assert.equal(empty.error, 'network_error')
  mode = 'ok'
  const good = await client.getPricing()
  assert.equal(good.stale, false)
  mode = 'fail'
  clock += 101
  const stale = await client.getPricing()
  assert.equal(stale.stale, true)
  assert.equal(stale.refreshError, 'network_error')
  assert.equal(stale.models['deepseek-v4.1-flash'].input, 0.15)
  assert.equal(stale.fetchedAt, 1000)
})

test('snapshot queries usage with resolved credential and never exposes it', async () => {
  let clock = 5000
  const calls = []
  const seen = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/models')) return response(200, PRICES)
    if (url.endsWith('/usage')) return response(200, USAGE)
    throw new Error('unexpected URL')
  }
  const client = createOfficialClient({ ctx: context(undefined, seen), fetchImpl, now: () => clock, usageTtl: 50 })
  const snap = await client.snapshot({ plan: 'go' })
  assert.equal(snap.ok, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(seen, ['OPENCODE_GO_API_KEY'])
  assert.equal(calls[0].init.headers.authorization, undefined)
  assert.equal(calls[1].url, 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(calls[1].init.headers.authorization, `Bearer ${SECRET}`)
  assert.equal(snap.usage.status, 'ok')
  assert.equal(snap.usage.windows.weekly.percent, 4)
  assert.equal(JSON.stringify(snap).includes(SECRET), false)
  await client.snapshot({ plan: 'go' })
  assert.equal(calls.length, 2, 'both official responses are cached')
  clock += 51
  await client.snapshot({ plan: 'go' })
  assert.equal(calls.length, 3, 'price still cached; usage refreshed')
  await client.snapshot({ plan: 'go', refresh: true })
  assert.equal(calls.length, 5, 'manual refresh bypasses both caches')
})

test('API plan skips subscription usage entirely', async () => {
  const seen = []
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return response(200, PRICES)
  }
  const client = createOfficialClient({ ctx: context(undefined, seen), fetchImpl })
  const snap = await client.snapshot({ plan: 'api' })
  assert.equal(snap.usage.status, 'not_requested')
  assert.deepEqual(calls, ['https://opencode.ai/inference/go/v1/models'])
  assert.deepEqual(seen, [])
  assert.equal(JSON.stringify(snap).includes(SECRET), false)
})

test('missing or rejected credentials produce explicit usage errors', async () => {
  const priceOnly = async () => response(200, PRICES)
  const missing = createOfficialClient({ ctx: context({ value: '' }), fetchImpl: priceOnly })
  assert.equal((await missing.snapshot()).usage.status, 'not_configured')
  const noService = createOfficialClient({ ctx: { get: () => undefined }, fetchImpl: priceOnly })
  assert.equal((await noService.snapshot()).usage.status, 'not_configured')
  const rejecting = createOfficialClient({ ctx: { get: () => ({ resolve: async () => { throw new Error('store unavailable') } }) }, fetchImpl: priceOnly })
  assert.equal((await rejecting.snapshot()).usage.status, 'error')
  const authDenied = createOfficialClient({
    ctx: context(),
    fetchImpl: async (url) => url.endsWith('/models') ? response(200, PRICES) : response(401, { error: 'nope' }),
  })
  const result = await authDenied.snapshot()
  assert.equal(result.usage.status, 'auth_error')
  assert.equal(result.usage.error, 'http_401')
  assert.equal(JSON.stringify(result).includes(SECRET), false)
})

test('invalid usage payload and upstream 429 are reported safely', async () => {
  const invalid = createOfficialClient({
    ctx: context(),
    fetchImpl: async (url) => url.endsWith('/models') ? response(200, PRICES) : response(200, { usage: { rolling: {} } }),
  })
  const one = await invalid.snapshot()
  assert.equal(one.usage.status, 'error')
  assert.equal(one.usage.error, 'invalid_usage_response')
  const limited = createOfficialClient({
    ctx: context(),
    fetchImpl: async (url) => url.endsWith('/models') ? response(200, PRICES) : response(429, {}),
  })
  const two = await limited.snapshot()
  assert.equal(two.usage.status, 'rate_limited')
  assert.equal(two.usage.error, 'http_429')
})
