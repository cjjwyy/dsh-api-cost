import test from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, createState, registerProjection, StateSchema } from '../lib/projection.js'

function message(time, usage, provider = 'opencode-go', model = 'deepseek-v4.1-flash') {
  return {
    type: 'assistant/message',
    time,
    data: { usage, message: { source: { kind: 'model', provider, model } } },
  }
}

test('initial state passes the wire schema', () => {
  const initial = createState()
  assert.deepEqual(StateSchema.parse(initial), initial)
})

test('only settled assistant usage is counted, once per final message', () => {
  const t = Date.UTC(2026, 11, 24, 2, 15)
  const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5000, totalTokens: 5120 }
  const start = createState()
  assert.equal(applyEvent(start, { type: 'assistant/chunk', time: t, data: { usage } }), start)
  assert.equal(applyEvent(start, { type: 'user/message', time: t, data: { usage } }), start)
  assert.equal(applyEvent(start, message(t, null)), start)
  assert.equal(applyEvent(start, message(t, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })), start)
  const one = applyEvent(start, message(t, usage))
  assert.equal(one.requests, 1)
  assert.equal(one.updatedAt, t)
  assert.deepEqual(one.last, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(one.buckets, [{
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    hour: Date.UTC(2026, 11, 24, 2),
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 5000,
    cacheWriteTokens: 0,
    responses: 1,
    minPromptTokens: 5100,
    maxPromptTokens: 5100,
  }])
  assert.equal(start.requests, 0, 'previous state is not mutated')
  assert.equal(StateSchema.parse(one).requests, 1)
})

test('aggregates same model and UTC hour, splitting other hours and models', () => {
  const t1 = Date.UTC(2026, 11, 24, 2, 1)
  const t2 = Date.UTC(2026, 11, 24, 2, 59)
  const t3 = Date.UTC(2026, 11, 24, 3, 0)
  let state = createState()
  state = applyEvent(state, message(t1, { inputTokens: 10, outputTokens: 1, cacheReadTokens: 100, cacheWriteTokens: 7 }))
  state = applyEvent(state, message(t2, { inputTokens: 20, outputTokens: 2, cacheReadTokens: 200 }))
  state = applyEvent(state, message(t3, { inputTokens: 30, outputTokens: 3, cacheReadTokens: 300 }))
  state = applyEvent(state, message(t3, { inputTokens: 40, outputTokens: 4, cacheReadTokens: 400 }, 'another-provider', 'another-model'))
  assert.equal(state.requests, 4)
  assert.equal(state.buckets.length, 3)
  assert.deepEqual(state.buckets[0], {
    provider: 'opencode-go', model: 'deepseek-v4.1-flash', hour: Date.UTC(2026, 11, 24, 2),
    inputTokens: 30, outputTokens: 3, cacheReadTokens: 300, cacheWriteTokens: 7, responses: 2,
    minPromptTokens: 117, maxPromptTokens: 220,
  })
  assert.equal(state.buckets[1].hour, Date.UTC(2026, 11, 24, 3))
  assert.equal(state.buckets[2].provider, 'another-provider')
  assert.equal(state.buckets[2].model, 'another-model')
  assert.equal(state.buckets[2].minPromptTokens, 440)
  assert.equal(state.buckets[2].maxPromptTokens, 440)
  assert.deepEqual(state.last, { provider: 'another-provider', model: 'another-model' })
})

test('malformed or un-timed records are ignored safely', () => {
  const state = createState()
  assert.equal(applyEvent(state, null), state)
  assert.equal(applyEvent(state, message(undefined, { inputTokens: 1 })), state)
  assert.equal(applyEvent(state, message(-1, { inputTokens: 1 })), state)
  const odd = applyEvent(state, message(0, { inputTokens: '10', outputTokens: Infinity, cacheReadTokens: 3.9 }))
  assert.equal(odd.requests, 1)
  assert.equal(odd.buckets[0].inputTokens, 0)
  assert.equal(odd.buckets[0].outputTokens, 0)
  assert.equal(odd.buckets[0].cacheReadTokens, 3)
  const unknown = applyEvent(state, { type: 'assistant/message', time: 1, data: { usage: { inputTokens: 1 }, message: {} } })
  assert.deepEqual(unknown.last, { provider: 'unknown', model: 'unknown' })
})

test('registers the named projection and exposes its view', () => {
  let definition
  const disposer = () => {}
  const result = registerProjection({
    sessionProjections: {
      register(def) { definition = def; return disposer },
    },
  })
  assert.equal(result, disposer)
  assert.equal(definition.key, 'apiCost')
  assert.equal(definition.stateVersion, 1)
  assert.equal(definition.wire.summary, false)
  assert.deepEqual(definition.wire.view(definition.init()), definition.init())
  assert.deepEqual(definition.wire.viewSchema.parse(definition.init()), definition.init())
})
