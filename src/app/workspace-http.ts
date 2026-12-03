/** Isolated HTTP route handlers and error-status mapping for managed Ticket worktrees, mounted into `http.ts`. */
import { z } from 'zod'
import { WorkspaceBadRequestError, WorkspaceConflictError, WorkspaceNotFoundError, type Workspaces } from './workspaces.ts'
import type { WorkspacesView } from './workspace-model.ts'

const EMPTY_WORKSPACES: WorkspacesView = {
  summary: { totalTickets: 0, presentWorktrees: 0, reclaimedWorktrees: 0, totalWorktreeBytes: 0, totalSnapshots: 0, totalSnapshotBytes: 0 },
  items: [],
}

/** Maps workspace domain errors to HTTP status codes, returning `undefined` for non-workspace errors. */
export function workspaceFailure(error: unknown): [number, Record<string, unknown>] | undefined {
  if (error instanceof WorkspaceNotFoundError) return [404, { error: error.message }]
  if (error instanceof WorkspaceBadRequestError) return [400, { error: error.message }]
  if (error instanceof WorkspaceConflictError) return [409, { error: error.message }]
  return undefined
}

export type WorkspaceHttpApi = Pick<Workspaces, 'list' | 'refresh' | 'item' | 'reclaim' | 'reclaimBatch' | 'restore' | 'deleteSnapshot' | 'resetPaseoBinding'>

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
    'POST workspaces/reclaim-batch': async ({ body }: { body: () => Promise<unknown> }) => {
      const parsed = z.object({
        ticketIds: z.array(z.string().trim().min(1)).optional(),
        all: z.boolean().optional(),
      }).strict().parse(await body())
      if (parsed.ticketIds !== undefined) {
        if (parsed.ticketIds.length === 0) {
          return { attempted: 0, reclaimed: [], skipped: [], failed: [], freedBytes: 0 }
        }
        const resolved: string[] = []
        const unknownSkipped: { ticketId: string; reason: string }[] = []
        for (const rawId of parsed.ticketIds) {
          try {
            resolved.push(resolveTicketId(rawId))
          } catch {
            unknownSkipped.push({ ticketId: rawId, reason: 'ticket_not_found' })
          }
        }
        return requireEnabled().reclaimBatch(resolved, unknownSkipped)
      }
      if (parsed.all === true) {
        return requireEnabled().reclaimBatch(undefined)
      }
      throw new WorkspaceBadRequestError('Batch reclaim requires explicit ticketIds or { all: true }')
    },
    'POST tickets/:id/workspace/reclaim': async ({ params, body }: { params: { id: string }; body: () => Promise<unknown> }) => {
      const { expectedGeneration } = z.object({ expectedGeneration: z.number().int().nonnegative() }).parse(await body())
      return requireEnabled().reclaim(resolveTicketId(params.id), expectedGeneration)
    },
    'POST tickets/:id/workspace/restore': async ({ params, body }: { params: { id: string }; body: () => Promise<unknown> }) => {
      const { expectedGeneration } = z.object({ expectedGeneration: z.number().int().nonnegative() }).parse(await body())
      return requireEnabled().restore(resolveTicketId(params.id), expectedGeneration)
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
