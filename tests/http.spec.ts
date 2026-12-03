import { expect, it } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { WorkspaceBadRequestError, WorkspaceConflictError, WorkspaceNotFoundError } from '../src/app/workspaces.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('serves workspace inventory, refresh, reclaim, restore, and snapshot deletion with proper error codes', async () => {
  const calls: unknown[] = []
  const sample = {
    summary: { totalTickets: 1, presentWorktrees: 1, reclaimedWorktrees: 0, totalWorktreeBytes: 4096, totalSnapshots: 0, totalSnapshotBytes: 0 },
    items: [],
  }
  const call = serve({
    store: { tickets: { get: (id: string) => id === 'unknown' ? undefined : { id } } },
    workspaces: {
      list: () => sample,
      refresh: async (ticketIds?: string[]) => { calls.push(['refresh', ticketIds]); return sample },
      reclaim: async (id: string, expectedGeneration: number) => {
        calls.push(['reclaim', id, expectedGeneration])
        if (id === 'missing') throw new WorkspaceNotFoundError('Workspace not found')
        if (id === 'stale') throw new WorkspaceConflictError('Workspace generation mismatch')
        if (id === 'blocked') throw new WorkspaceBadRequestError('Workspace has reclaim blockers')
        return { operationId: 'op-1', state: 'reclaimed', generation: expectedGeneration + 1 }
      },
      restore: async (id: string, expectedGeneration?: number) => {
        calls.push(['restore', id, expectedGeneration])
        return { operationId: 'op-2', state: 'present', generation: (expectedGeneration ?? 0) + 1 }
      },
      deleteSnapshot: async (id: string, generation: number, expectedGeneration: number) => {
        calls.push(['deleteSnapshot', id, generation, expectedGeneration])
        if (generation === 1) throw new WorkspaceConflictError('Cannot delete active snapshot')
        return { deleted: true, generation: expectedGeneration + 1 }
      },
      reclaimBatch: async (ids?: string[], preSkipped: { ticketId: string; reason: string }[] = []) => {
        calls.push(['reclaimBatch', ids, preSkipped])
        return { attempted: ids?.length ?? 1, reclaimed: ids ?? ['t1'], skipped: preSkipped, failed: [], freedBytes: 100 }
      },
      resetPaseoBinding: async (id: string, expectedGeneration: number) => {
        calls.push(['resetPaseoBinding', id, expectedGeneration])
        return { ticketId: id, generation: expectedGeneration + 1, creationGeneration: 1, label: `b-${id}-g1`, uncertainRequests: [] }
      },
    },
  })
  expect(await call('GET', 'workspaces')).toEqual({ status: 200, body: sample })
  expect(await call('POST', 'workspaces/refresh')).toEqual({ status: 200, body: sample })
  expect(await call('POST', 'workspaces/refresh?ticketId=t1')).toEqual({ status: 200, body: sample })
  // Strict batch reclaim validation: bad JSON -> 400, unknown key -> 400, empty `{}` -> 400, `[]` -> no-op, missing ID -> skipped (not 404).
  expect(await call('POST', 'workspaces/reclaim-batch', 'not json')).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketId: ['t1'] })).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch', {})).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketIds: [] })).toEqual({
    status: 200, body: { attempted: 0, reclaimed: [], skipped: [], failed: [], freedBytes: 0 },
  })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketIds: ['t1', 'unknown'] })).toEqual({
    status: 200,
    body: { attempted: 1, reclaimed: ['t1'], skipped: [{ ticketId: 'unknown', reason: 'ticket_not_found' }], failed: [], freedBytes: 100 },
  })
  expect(await call('POST', 'workspaces/reclaim-batch', { all: true })).toMatchObject({ status: 200, body: { reclaimed: ['t1'] } })
  expect(await call('POST', 'tickets/t1/workspace/paseo/reset', { expectedGeneration: 2 })).toEqual({
    status: 200, body: { ticketId: 't1', generation: 3, creationGeneration: 1, label: 'b-t1-g1', uncertainRequests: [] },
  })
  expect(await call('POST', 'tickets/t1/workspace/reclaim', {})).toMatchObject({ status: 400, body: { issues: [{ path: 'expectedGeneration' }] } })
  expect(await call('POST', 'tickets/unknown/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('POST', 'tickets/missing/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 404, body: { error: 'Workspace not found' } })
  expect(await call('POST', 'tickets/stale/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 409, body: { error: 'Workspace generation mismatch' } })
  expect(await call('POST', 'tickets/blocked/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 400, body: { error: 'Workspace has reclaim blockers' } })
  expect(await call('POST', 'tickets/t1/workspace/reclaim', { expectedGeneration: 2 })).toEqual({ status: 200, body: { operationId: 'op-1', state: 'reclaimed', generation: 3 } })
  expect(await call('POST', 'tickets/t1/workspace/restore', { expectedGeneration: 3 })).toEqual({ status: 200, body: { operationId: 'op-2', state: 'present', generation: 4 } })
  expect(await call('POST', 'tickets/t1/workspace/snapshots/delete', { generation: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'expectedGeneration' }] } })
  expect(await call('POST', 'tickets/t1/workspace/snapshots/delete', { generation: 1, expectedGeneration: 4 })).toEqual({ status: 409, body: { error: 'Cannot delete active snapshot' } })
  expect(await call('POST', 'tickets/t1/workspace/snapshots/delete', { generation: 0, expectedGeneration: 4 })).toEqual({ status: 200, body: { deleted: true, generation: 5 } })
  expect(calls).toEqual([
    ['refresh', undefined],
    ['refresh', ['t1']],
    ['reclaimBatch', ['t1'], [{ ticketId: 'unknown', reason: 'ticket_not_found' }]],
    ['reclaimBatch', undefined, []],
    ['resetPaseoBinding', 't1', 2],
    ['reclaim', 'missing', 1],
    ['reclaim', 'stale', 1],
    ['reclaim', 'blocked', 1],
    ['reclaim', 't1', 2],
    ['restore', 't1', 3],
    ['deleteSnapshot', 't1', 1, 4],
    ['deleteSnapshot', 't1', 0, 4],
  ])
})
