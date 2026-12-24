import { createOfficialClient } from './lib/official.js'
import { isTrustedRequest, sendJson } from './lib/http.js'
import { registerProjection } from './lib/projection.js'

export const name = 'dsh-api-cost'
export const inject = ['sessionProjections', 'webServer']

export const SNAPSHOT_PATH = '/api/api-cost/snapshot'

function createSnapshotHandler(official) {
  return async function apiCostSnapshot(req, res) {
    if (!isTrustedRequest(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET' })
      return
    }
    try {
      const url = new URL(req.url ?? SNAPSHOT_PATH, 'http://localhost')
      const snapshot = await official.snapshot({
        plan: url.searchParams.get('plan') ?? 'go',
        refresh: url.searchParams.get('refresh') === '1',
      })
      sendJson(res, 200, snapshot)
    } catch {
      // Never reflect upstream exception text: it is neither useful to the UI
      // nor guaranteed to be free of request/credential details.
      sendJson(res, 500, { ok: false, error: 'internal_error' })
    }
  }
}

export function apply(ctx, config = {}) {
  ctx.effect(() => registerProjection(ctx), 'dsh-api-cost: session projection')
  const official = createOfficialClient({ ctx, goRoutes: config.goRoutes, catalogRoutes: config.catalogRoutes })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SNAPSHOT_PATH,
    auth: 'required',
    handler: createSnapshotHandler(official),
  }), 'dsh-api-cost: official snapshot route')
}
