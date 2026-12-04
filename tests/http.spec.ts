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
      startRefresh: (ticketId?: string) => {
        calls.push(['startRefresh', ticketId])
        return { operationId: 'refresh-1', status: 'running', ...(ticketId ? { ticketId } : {}), startedAt: '2026-12-04T00:00:00Z' }
      },
      reclaim: async (id: string, expectedGeneration: number) => {
        calls.push(['reclaim', id, expectedGeneration])
        if (id === 'missing') throw new WorkspaceNotFoundError('Workspace not found')
        if (id === 'stale') throw new WorkspaceConflictError('Workspace generation mismatch')
        if (id === 'blocked') throw new WorkspaceBadRequestError('Workspace has reclaim blockers')
        return { operationId: 'op-1', state: 'reclaimed', generation: expectedGeneration + 1 }
      },
      startReclaim: (id: string, expectedGeneration: number) => {
        calls.push(['startReclaim', id, expectedGeneration])
        return { operationId: 'op-async-1', state: 'reclaiming', generation: expectedGeneration + 1 }
      },
      restore: async (id: string, expectedGeneration?: number) => {
        calls.push(['restore', id, expectedGeneration])
        return { operationId: 'op-2', state: 'present', generation: (expectedGeneration ?? 0) + 1 }
      },
      startRestore: (id: string, expectedGeneration: number) => {
        calls.push(['startRestore', id, expectedGeneration])
        return { operationId: 'op-async-2', state: 'restoring', generation: expectedGeneration + 1 }
      },
      deleteSnapshot: async (id: string, generation: number, expectedGeneration: number) => {
        calls.push(['deleteSnapshot', id, generation, expectedGeneration])
        if (generation === 1) throw new WorkspaceConflictError('Cannot delete active snapshot')
        return { deleted: true, generation: expectedGeneration + 1 }
      },
      reclaimBatch: async (ids?: string[], preSkipped: { ticketId: string; reason: string }[] = []) => {
        calls.push(['reclaimBatch', ids, preSkipped])
        const list = ids ?? ['t1']
        return { attempted: list.length, reclaimed: list, skipped: preSkipped, failed: [], freedBytes: list.length ? 100 : 0 }
      },
      startReclaimBatch: (opts?: { retentionDays?: number | null; targets?: unknown[]; preSkipped?: { ticketId: string; reason: string }[] }) => {
        calls.push(['startReclaimBatch', opts])
        return {
          operationId: 'batch-1',
          status: 'running',
          retentionDays: opts?.retentionDays ?? null,
          done: 0,
          total: opts?.targets?.length ?? 1,
          reclaimed: [],
          skipped: opts?.preSkipped ?? [],
          failed: [],
          freedBytes: 0,
          startedAt: '2026-12-04T00:00:00Z',
        }
      },
      stopReclaimBatch: (operationId?: string) => {
        calls.push(['stopReclaimBatch', operationId])
        return { stopping: true }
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
  expect(await call('POST', 'workspaces/refresh/start')).toEqual({
    status: 200, body: { operationId: 'refresh-1', status: 'running', startedAt: '2026-12-04T00:00:00Z' },
  })
  expect(await call('POST', 'workspaces/refresh/start?ticketId=t1')).toEqual({
    status: 200, body: { operationId: 'refresh-1', status: 'running', ticketId: 't1', startedAt: '2026-12-04T00:00:00Z' },
  })
  expect(await call('POST', 'workspaces/refresh/start?ticketId=unknown')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  // Strict batch reclaim validation: bad JSON -> 400, unknown key -> 400, empty `{}` -> 400, contradictory selectors -> 400.
  expect(await call('POST', 'workspaces/reclaim-batch', 'not json')).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketId: ['t1'] })).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch', {})).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch/start', { all: true, retentionDays: 7 })).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch/start', { targets: [], ticketIds: [] })).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch/start', {
    targets: [{ ticketId: 't1', expectedGeneration: 1 }, { ticketId: 't1', expectedGeneration: 2 }],
  })).toMatchObject({ status: 400 })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketIds: [] })).toEqual({
    status: 200, body: { attempted: 0, reclaimed: [], skipped: [], failed: [], freedBytes: 0 },
  })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketIds: ['t1', 'unknown'] })).toEqual({
    status: 200,
    body: { attempted: 1, reclaimed: ['t1'], skipped: [{ ticketId: 'unknown', reason: 'ticket_not_found' }], failed: [], freedBytes: 100 },
  })
  expect(await call('POST', 'workspaces/reclaim-batch', { all: true })).toMatchObject({ status: 200, body: { reclaimed: ['t1'] } })
  expect(await call('POST', 'workspaces/reclaim-batch/start', {
    retentionDays: 7,
    targets: [{ ticketId: 't1', expectedGeneration: 2 }, { ticketId: 'unknown', expectedGeneration: 0 }],
  })).toMatchObject({
    status: 200,
    body: { operationId: 'batch-1', status: 'running', retentionDays: 7, skipped: [{ ticketId: 'unknown', reason: 'ticket_not_found' }] },
  })
  // Batch stop accepts empty body, `{ operationId }`, and rejects malformed non-empty JSON.
  expect(await call('POST', 'workspaces/reclaim-batch/stop')).toEqual({ status: 200, body: { stopping: true } })
  expect(await call('POST', 'workspaces/reclaim-batch/stop', { operationId: 'batch-1' })).toEqual({ status: 200, body: { stopping: true } })
  expect(await call('POST', 'workspaces/reclaim-batch/stop', 'not json')).toMatchObject({ status: 400 })
  expect(await call('POST', 'tickets/t1/workspace/paseo/reset', { expectedGeneration: 2 })).toEqual({
    status: 200, body: { ticketId: 't1', generation: 3, creationGeneration: 1, label: 'b-t1-g1', uncertainRequests: [] },
  })
  expect(await call('POST', 'tickets/t1/workspace/reclaim', {})).toMatchObject({ status: 400, body: { issues: [{ path: 'expectedGeneration' }] } })
  expect(await call('POST', 'tickets/unknown/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('POST', 'tickets/missing/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 404, body: { error: 'Workspace not found' } })
  expect(await call('POST', 'tickets/stale/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 409, body: { error: 'Workspace generation mismatch' } })
  expect(await call('POST', 'tickets/blocked/workspace/reclaim', { expectedGeneration: 1 })).toEqual({ status: 400, body: { error: 'Workspace has reclaim blockers' } })
  expect(await call('POST', 'tickets/t1/workspace/reclaim', { expectedGeneration: 2 })).toEqual({ status: 200, body: { operationId: 'op-1', state: 'reclaimed', generation: 3 } })
  expect(await call('POST', 'tickets/t1/workspace/reclaim', { expectedGeneration: 2, async: true })).toEqual({ status: 200, body: { operationId: 'op-async-1', state: 'reclaiming', generation: 3 } })
  expect(await call('POST', 'tickets/t1/workspace/restore', { expectedGeneration: 3 })).toEqual({ status: 200, body: { operationId: 'op-2', state: 'present', generation: 4 } })
  expect(await call('POST', 'tickets/t1/workspace/restore', { expectedGeneration: 3, async: true })).toEqual({ status: 200, body: { operationId: 'op-async-2', state: 'restoring', generation: 4 } })
  expect(await call('POST', 'tickets/t1/workspace/snapshots/delete', { generation: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'expectedGeneration' }] } })
  expect(await call('POST', 'tickets/t1/workspace/snapshots/delete', { generation: 1, expectedGeneration: 4 })).toEqual({ status: 409, body: { error: 'Cannot delete active snapshot' } })
  expect(await call('POST', 'tickets/t1/workspace/snapshots/delete', { generation: 0, expectedGeneration: 4 })).toEqual({ status: 200, body: { deleted: true, generation: 5 } })
  expect(calls).toEqual([
    ['refresh', undefined],
    ['refresh', ['t1']],
    ['startRefresh', undefined],
    ['startRefresh', 't1'],
    ['reclaimBatch', [], []],
    ['reclaimBatch', ['t1'], [{ ticketId: 'unknown', reason: 'ticket_not_found' }]],
    ['reclaimBatch', undefined, []],
    ['startReclaimBatch', { retentionDays: 7, targets: [{ ticketId: 't1', expectedGeneration: 2 }], preSkipped: [{ ticketId: 'unknown', reason: 'ticket_not_found' }] }],
    ['stopReclaimBatch', undefined],
    ['stopReclaimBatch', 'batch-1'],
    ['resetPaseoBinding', 't1', 2],
    ['reclaim', 'missing', 1],
    ['reclaim', 'stale', 1],
    ['reclaim', 'blocked', 1],
    ['reclaim', 't1', 2],
    ['startReclaim', 't1', 2],
    ['restore', 't1', 3],
    ['startRestore', 't1', 3],
    ['deleteSnapshot', 't1', 1, 4],
    ['deleteSnapshot', 't1', 0, 4],
  ])
})

it('includes executor retention field metadata in GET settings while preserving value and revision', async () => {
  const settings = SettingsSchema.parse({})
  const call = serve({
    store: {
      settings: () => settings,
      blockRevision: () => 2,
      get: () => undefined,
    },
    sources: {
      instances: () => [],
      kind: () => undefined,
      environments: () => [],
      declarations: () => [],
    },
    health: {},
    configured: () => false,
    machine: { stateDir: '/srv/dsh-superagent' },
  })
  const res = await call('GET', 'settings')
  expect(res.status).toBe(200)
  const executorBlock = (res.body.blocks as Record<string, Record<string, unknown>>).executor!
  expect(executorBlock.value).toEqual(settings.executor)
  expect(executorBlock.revision).toBe(2)
  expect(executorBlock.fields).toEqual([
    expect.objectContaining({
      key: 'worktreeAutoReclaim',
      type: 'select',
      section: { zh: '工作区自动回收策略', en: 'Worktree retention policy' },
      options: [
        { value: 'off', label: { zh: '关闭', en: 'Off' } },
        { value: 'dry-run', label: { zh: '仅预览候选（dry-run）', en: 'Dry-run' } },
        { value: 'auto', label: { zh: '自动回收', en: 'Automatic' } },
      ],
    }),
    expect.objectContaining({
      key: 'worktreeRetentionDays',
      type: 'number',
      section: { zh: '工作区自动回收策略', en: 'Worktree retention policy' },
      min: 1,
      max: 30,
    }),
  ])
  // Type-level check (P2 #6): older server responses omitting `fields` remain assignable to SettingsView['blocks']['executor'].
  const legacyExecutor: import('../src/app/views/settings.ts').SettingsView['blocks']['executor'] = {
    value: settings.executor,
    revision: 2,
  }
  expect(legacyExecutor.fields).toBeUndefined()
})

it('returns 409 on both sync and async empty batch selectors when a batch or auto-sweep is active', async () => {
  const busy = () => { throw new WorkspaceConflictError('A batch reclaim or auto-sweep is already in progress') }
  const call = serve({
    store: { tickets: { get: (id: string) => ({ id }) } },
    workspaces: {
      list: () => ({ summary: { totalTickets: 0, presentWorktrees: 0, reclaimedWorktrees: 0, totalWorktreeBytes: 0, totalSnapshots: 0, totalSnapshotBytes: 0 }, items: [] }),
      refresh: async () => ({ summary: { totalTickets: 0, presentWorktrees: 0, reclaimedWorktrees: 0, totalWorktreeBytes: 0, totalSnapshots: 0, totalSnapshotBytes: 0 }, items: [] }),
      startRefresh: () => ({ operationId: 'r1', status: 'running', startedAt: '2026-12-04T00:00:00Z' }),
      item: () => undefined,
      reclaim: async () => ({ operationId: 'o1', state: 'reclaimed', generation: 1 }),
      startReclaim: () => ({ operationId: 'o1', state: 'reclaiming', generation: 1 }),
      restore: async () => ({ operationId: 'o2', state: 'present', generation: 2 }),
      startRestore: () => ({ operationId: 'o2', state: 'restoring', generation: 2 }),
      deleteSnapshot: async () => ({ deleted: true, generation: 2 }),
      resetPaseoBinding: async () => ({ ticketId: 't1', generation: 2, creationGeneration: 1, label: 'l', uncertainRequests: [] }),
      reclaimBatch: async () => busy(),
      startReclaimBatch: () => busy(),
      stopReclaimBatch: () => ({ stopping: true }),
    },
  })
  expect(await call('POST', 'workspaces/reclaim-batch', { ticketIds: [] })).toMatchObject({ status: 409 })
  expect(await call('POST', 'workspaces/reclaim-batch', { targets: [] })).toMatchObject({ status: 409 })
  expect(await call('POST', 'workspaces/reclaim-batch/start', { ticketIds: [] })).toMatchObject({ status: 409 })
  expect(await call('POST', 'workspaces/reclaim-batch/start', { targets: [] })).toMatchObject({ status: 409 })
})
