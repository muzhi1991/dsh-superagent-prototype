/** Isolated HTTP route handlers and error-status mapping for managed Ticket worktrees, mounted into `http.ts`. */
import { z } from 'zod'
import { WorkspaceBadRequestError, WorkspaceConflictError, WorkspaceNotFoundError, type Workspaces } from './workspaces.ts'
import type { BatchReclaimTarget, WorkspacesView } from './workspace-model.ts'

const EMPTY_WORKSPACES: WorkspacesView = {
  summary: { totalTickets: 0, presentWorktrees: 0, reclaimedWorktrees: 0, totalWorktreeBytes: 0, totalSnapshots: 0, totalSnapshotBytes: 0 },
  items: [],
}

const BatchReclaimBody = z.object({
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  targets: z.array(z.object({
    ticketId: z.string().trim().min(1),
    expectedGeneration: z.number().int().nonnegative(),
  }).strict()).optional(),
  ticketIds: z.array(z.string().trim().min(1)).optional(),
  all: z.boolean().optional(),
}).strict()

const BatchStopBody = z.object({
  operationId: z.string().trim().min(1).optional(),
}).strict()

/** Maps workspace domain errors to HTTP status codes, returning `undefined` for non-workspace errors. */
export function workspaceFailure(error: unknown): [number, Record<string, unknown>] | undefined {
  if (error instanceof WorkspaceNotFoundError) return [404, { error: error.message }]
  if (error instanceof WorkspaceBadRequestError) return [400, { error: error.message }]
  if (error instanceof WorkspaceConflictError) return [409, { error: error.message }]
  return undefined
}

export type WorkspaceHttpApi = Pick<
  Workspaces,
  | 'list'
  | 'refresh'
  | 'startRefresh'
  | 'item'
  | 'reclaim'
  | 'startReclaim'
  | 'reclaimBatch'
  | 'startReclaimBatch'
  | 'stopReclaimBatch'
  | 'restore'
  | 'startRestore'
  | 'deleteSnapshot'
  | 'resetPaseoBinding'
>

function parseBatchRequest(
  raw: unknown,
  resolveTicketId: (id: string) => string,
): {
  retentionDays?: number | null
  targets?: BatchReclaimTarget[]
  ticketIds?: string[]
  preSkipped: { ticketId: string; reason: string }[]
} {
  const parsed = BatchReclaimBody.parse(raw)
  if (parsed.targets !== undefined && parsed.ticketIds !== undefined) {
    throw new WorkspaceBadRequestError('Specify either targets or ticketIds, not both')
  }
  if (parsed.all === true && typeof parsed.retentionDays === 'number') {
    throw new WorkspaceBadRequestError('Cannot combine { all: true } with numeric retentionDays')
  }
  const hasSelector = parsed.retentionDays !== undefined
    || parsed.targets !== undefined
    || parsed.ticketIds !== undefined
    || parsed.all === true
  if (!hasSelector) {
    throw new WorkspaceBadRequestError('Batch reclaim requires retentionDays, targets, ticketIds, or { all: true }')
  }
  const retentionDays = parsed.retentionDays !== undefined ? parsed.retentionDays : (parsed.all === true ? null : undefined)
  if (parsed.targets !== undefined) {
    const seen = new Set<string>()
    const targets: BatchReclaimTarget[] = []
    const preSkipped: { ticketId: string; reason: string }[] = []
    for (const entry of parsed.targets) {
      if (seen.has(entry.ticketId)) {
        throw new WorkspaceBadRequestError(`Duplicate ticketId in batch reclaim targets: ${entry.ticketId}`)
      }
      seen.add(entry.ticketId)
      try {
        targets.push({ ticketId: resolveTicketId(entry.ticketId), expectedGeneration: entry.expectedGeneration })
      } catch {
        preSkipped.push({ ticketId: entry.ticketId, reason: 'ticket_not_found' })
      }
    }
    return { retentionDays, targets, preSkipped }
  }
  if (parsed.ticketIds !== undefined) {
    const seen = new Set<string>()
    const resolved: string[] = []
    const preSkipped: { ticketId: string; reason: string }[] = []
    for (const rawId of parsed.ticketIds) {
      if (seen.has(rawId)) continue
      seen.add(rawId)
      try {
        resolved.push(resolveTicketId(rawId))
      } catch {
        preSkipped.push({ ticketId: rawId, reason: 'ticket_not_found' })
      }
    }
    return { retentionDays, ticketIds: resolved, preSkipped }
  }
  return { retentionDays: retentionDays ?? null, preSkipped: [] }
}

/** Builds the `/orchestrator/api` workspace route handlers delegated from `http.ts`. */
export function workspaceRoutes(
  workspaces: () => WorkspaceHttpApi | undefined,
  resolveTicketId: (id: string) => string,
  requireEnabled: () => WorkspaceHttpApi,
) {
  return {
    'GET workspaces': () => workspaces()?.list() ?? EMPTY_WORKSPACES,
    'POST workspaces/refresh': async ({ query }: { query: Record<string, string | undefined> }) => {
      const manager = workspaces()
      if (!manager) return EMPTY_WORKSPACES
      const ticketId = query.ticketId?.trim()
      return manager.refresh(ticketId ? [ticketId] : undefined)
    },
    'POST workspaces/refresh/start': ({ query }: { query: Record<string, string | undefined> }) => {
      const ticketId = query.ticketId?.trim()
      return requireEnabled().startRefresh(ticketId ? resolveTicketId(ticketId) : undefined)
    },
    'POST workspaces/reclaim-batch': async ({ body }: { body: () => Promise<unknown> }) => {
      const req = parseBatchRequest(await body(), resolveTicketId)
      if (req.ticketIds !== undefined) {
        return requireEnabled().reclaimBatch(req.ticketIds, req.preSkipped, { retentionDays: req.retentionDays })
      }
      if (req.targets !== undefined) {
        return requireEnabled().reclaimBatch(undefined, req.preSkipped, { retentionDays: req.retentionDays, targets: req.targets })
      }
      return requireEnabled().reclaimBatch(undefined, [], { retentionDays: req.retentionDays })
    },
    'POST workspaces/reclaim-batch/start': async ({ body }: { body: () => Promise<unknown> }) => {
      const req = parseBatchRequest(await body(), resolveTicketId)
      return requireEnabled().startReclaimBatch(req)
    },
    'POST workspaces/reclaim-batch/stop': async ({ body }: { body: (maxBytes?: number, allowEmpty?: boolean) => Promise<unknown> }) => {
      const raw = await body(undefined, true)
      const parsed = raw === undefined ? {} : BatchStopBody.parse(raw)
      return requireEnabled().stopReclaimBatch(parsed.operationId)
    },
    'POST tickets/:id/workspace/reclaim': async ({ params, body }: { params: { id: string }; body: () => Promise<unknown> }) => {
      const { expectedGeneration, async: runAsync } = z.object({
        expectedGeneration: z.number().int().nonnegative(),
        async: z.boolean().optional(),
      }).parse(await body())
      const id = resolveTicketId(params.id)
      return runAsync ? requireEnabled().startReclaim(id, expectedGeneration) : requireEnabled().reclaim(id, expectedGeneration)
    },
    'POST tickets/:id/workspace/restore': async ({ params, body }: { params: { id: string }; body: () => Promise<unknown> }) => {
      const { expectedGeneration, async: runAsync } = z.object({
        expectedGeneration: z.number().int().nonnegative(),
        async: z.boolean().optional(),
      }).parse(await body())
      const id = resolveTicketId(params.id)
      return runAsync ? requireEnabled().startRestore(id, expectedGeneration) : requireEnabled().restore(id, expectedGeneration)
    },
    'POST tickets/:id/workspace/snapshots/delete': async ({ params, body }: { params: { id: string }; body: () => Promise<unknown> }) => {
      const { generation, expectedGeneration } = z.object({
        generation: z.number().int().nonnegative(),
        expectedGeneration: z.number().int().nonnegative(),
      }).parse(await body())
      return requireEnabled().deleteSnapshot(resolveTicketId(params.id), generation, expectedGeneration)
    },
    'POST tickets/:id/workspace/paseo/reset': async ({ params, body }: { params: { id: string }; body: () => Promise<unknown> }) => {
      const { expectedGeneration } = z.object({ expectedGeneration: z.number().int().nonnegative() }).parse(await body())
      return requireEnabled().resetPaseoBinding(resolveTicketId(params.id), expectedGeneration)
    },
  }
}
