import { z } from 'zod'

/**
 * Session projection: only final assistant/message records carry settled
 * usage. Streaming deltas are ignored, so each model response counts once.
 * Buckets use the UTC hour of the response; official multipliers currently
 * change on exact UTC hour boundaries.
 */

const count = z.number().int().nonnegative()
const name = z.string().max(300)

export const BucketSchema = z.object({
  provider: name,
  model: name,
  hour: z.number().int().nonnegative(),
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  responses: count,
  // Added in 0.2: per-response prompt size bounds used by tiered price
  // sheets. Optional so snapshots persisted by older versions still parse.
  minPromptTokens: count.optional(),
  maxPromptTokens: count.optional(),
})

export const StateSchema = z.object({
  v: z.literal(1),
  requests: count,
  buckets: z.array(BucketSchema),
  last: z.object({ provider: name, model: name }).nullable(),
  updatedAt: z.number().nonnegative().nullable(),
})

export const PROJECTION_KEY = 'apiCost'

export function createState() {
  return { v: 1, requests: 0, buckets: [], last: null, updatedAt: null }
}

function tokens(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * Split out from the runtime hook so accounting can be tested with synthetic
 * session events. Unknown or malformed records leave the state untouched.
 */
export function applyEvent(state, event) {
  if (!event || event.type !== 'assistant/message') return state
  const data = event.data
  const usage = data?.usage
  if (!usage || typeof usage !== 'object') return state
  const source = data.message?.source
  const provider = typeof source?.provider === 'string' && source.provider ? source.provider.slice(0, 300) : 'unknown'
  const model = typeof source?.model === 'string' && source.model ? source.model.slice(0, 300) : 'unknown'
  const time = typeof event.time === 'number' && Number.isFinite(event.time) && event.time >= 0 ? event.time : null
  if (time === null) return state
  const inputTokens = tokens(usage.inputTokens)
  const outputTokens = tokens(usage.outputTokens)
  const cacheReadTokens = tokens(usage.cacheReadTokens)
  const cacheWriteTokens = tokens(usage.cacheWriteTokens)
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) return state
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  const hour = Math.floor(time / 3_600_000) * 3_600_000
  const key = `${provider}\u0000${model}\u0000${hour}`
  const index = state.buckets.findIndex((item) => `${item.provider}\u0000${item.model}\u0000${item.hour}` === key)
  const buckets = state.buckets.slice()
  if (index === -1) {
    buckets.push({
      provider, model, hour, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, responses: 1,
      minPromptTokens: promptTokens, maxPromptTokens: promptTokens,
    })
  } else {
    const old = buckets[index]
    buckets[index] = {
      ...old,
      inputTokens: old.inputTokens + inputTokens,
      outputTokens: old.outputTokens + outputTokens,
      cacheReadTokens: old.cacheReadTokens + cacheReadTokens,
      cacheWriteTokens: old.cacheWriteTokens + cacheWriteTokens,
      responses: old.responses + 1,
      ...(typeof old.minPromptTokens === 'number' && typeof old.maxPromptTokens === 'number' ? {
        minPromptTokens: Math.min(old.minPromptTokens, promptTokens),
        maxPromptTokens: Math.max(old.maxPromptTokens, promptTokens),
      } : {}),
    }
  }
  return { v: 1, requests: state.requests + 1, buckets, last: { provider, model }, updatedAt: time }
}

/**
 * Wire the accounting to DSH. Kept separate from pure logic for unit tests.
 * `sessionProjections` is a Cordis service supplied by the host.
 */
export function registerProjection(ctx) {
  return ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateSchema: StateSchema,
    wire: { viewSchema: StateSchema, view: (state) => state, summary: false },
    stateVersion: 1,
    init: createState,
    apply: applyEvent,
  })
}
