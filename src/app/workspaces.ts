/**
 * Environment-layer lifecycle manager for Ticket worktrees, immutable Git snapshots, startup crash reconciliation,
 * and Paseo write-barrier/archive coordination. Single writer of `Store.workspaces`.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { latestAssignment, liveTicket, type Ticket } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import {
  BranchConflictError,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  PreDeleteVerificationError,
  RestoreConflictError,
  SnapshotIntegrityError,
  cleanupStagingSnapshot,
  createWorktreeSnapshot,
  fingerprintWorktree,
  inspectWorktree,
  readWorktreeBranch,
  removeSnapshotFiles,
  restoreWorktree,
  verifyAndRemoveWorktree,
  verifyWorktreeOwnership,
} from '../executor/git-snapshot.ts'
import { archivePaseoWorkspace, observePaseoBinding, releasePaseoWriteBarrier } from '../executor/paseo.ts'
import { executionRoot } from './execution-environment.ts'
import type { Store } from './store.ts'
import type {
  PaseoObservation,
  RecoveryPlan,
  SnapshotHistoryEntry,
  WorkspaceBrokenReason,
  WorkspaceItemView,
  WorkspaceProbe,
  WorkspaceRecord,
  WorkspaceState,
  WorkspacesView,
} from './workspace-model.ts'

const now = (): string => new Date().toISOString()

/** Raised when a workspace operation races with a newer generation or conflicting state. */
export class WorkspaceConflictError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkspaceConflictError' }
}
/** Raised when a workspace request is invalid or refused due to current preconditions/blockers. */
export class WorkspaceBadRequestError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkspaceBadRequestError' }
}
/** Raised when a workspace operation targets a Ticket or snapshot that does not exist. */
export class WorkspaceNotFoundError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkspaceNotFoundError' }
}
/** Raised when a workspace is deterministically blocked (broken, unexpected path, or missing plan) so delivery pauses instead of retrying. */
export class WorkspaceBlockedError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkspaceBlockedError' }
}

export interface WorkspacesHost {
  readonly store: Pick<Store, 'tickets' | 'workspaces' | 'settings' | 'atomic'>
  readonly machine: Pick<Machine, 'stateDir'>
  /** Single narrow quiescence seam on the executor: stops & strictly verifies all writers/jobs/subagents are idle. */
  quiesceTicket(ticketId: string, reason: string): Promise<void>
  verifyDirectory(directory: string): Promise<void>
  onWorkspaceRestored?: (ticketId: string) => void
  observePaseo?: (stateDir: string, ticketId: string) => Promise<PaseoObservation>
  archivePaseo?: (stateDir: string, ticketId: string, operationId?: string) => Promise<{ archived: boolean; barrierSet?: boolean }>
  releasePaseoBarrier?: (stateDir: string, ticketId: string, operationId?: string, force?: boolean) => Promise<void>
  maxSnapshotBytes?: number
  fetchOnRestore?: boolean
}

function historyFromPlan(plan: RecoveryPlan, override?: Partial<SnapshotHistoryEntry>): SnapshotHistoryEntry | undefined {
  if (!plan.snapshotDir) return undefined
  return {
    generation: plan.generation,
    createdAt: plan.createdAt,
    snapshotDir: plan.snapshotDir,
    ...(plan.bundlePath ? { bundlePath: plan.bundlePath } : {}),
    bundleBytes: plan.bundleBytes ?? 0,
    ...(plan.baseKeepRef ? { baseKeepRef: plan.baseKeepRef } : {}),
    managedRepo: plan.managedRepo,
    commonGitDir: plan.commonGitDir,
    mode: plan.mode,
    isUniqueCopy: plan.isUniqueCopy,
    ...override,
  }
}

function isTicketOwnedBranch(branch: string | null | undefined, directory: string, ticketShortName?: string): boolean {
  if (!branch) return false
  const dirName = basename(directory)
  return (!!ticketShortName && (branch === `agent/${ticketShortName}` || branch === ticketShortName))
    || branch === `agent/${dirName}`
}

function canRestoreRecord(record: WorkspaceRecord | undefined): boolean {
  if (!record?.recoveryPlan || record.recoveryPlan.restoredAt) return false
  if (record.state === 'reclaimed') return true
  if (record.state === 'broken') {
    return record.brokenReason !== 'directory_lost_before_approval'
      && record.brokenReason !== 'unexpected_path'
      && record.brokenReason !== 'pre_delete_drift'
  }
  return false
}

async function pathExistsStrict(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Single-writer lifecycle manager for Ticket worktrees, snapshots, and Paseo workspace archival. */
export class Workspaces {
  private readonly ticketLocks = new Map<string, Promise<void>>()
  private readonly repoLocks = new Map<string, Promise<void>>()
  private readonly activeOps = new Set<Promise<unknown>>()
  private refreshing?: Promise<WorkspacesView>

  constructor(private readonly host: WorkspacesHost) {}

  /** Error classifier injected into `DshExecutor` so the executor never imports workspace error types. */
  isPermanentError(error: unknown): boolean {
    return error instanceof WorkspaceBlockedError
      || error instanceof SnapshotIntegrityError
      || error instanceof BranchConflictError
      || error instanceof RestoreConflictError
  }

  private workRoot(): string {
    return executionRoot(this.host.store.settings(), this.host.machine.stateDir)
  }

  private snapshotsRoot(): string {
    return join(this.host.machine.stateDir, 'worktree-snapshots')
  }

  private maxSnapshotBytes(): number {
    return this.host.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES
  }

  private observePaseo(ticketId: string): Promise<PaseoObservation> {
    return (this.host.observePaseo ?? observePaseoBinding)(this.host.machine.stateDir, ticketId)
  }

  private archivePaseo(ticketId: string, operationId: string): Promise<{ archived: boolean; barrierSet?: boolean }> {
    return (this.host.archivePaseo ?? archivePaseoWorkspace)(this.host.machine.stateDir, ticketId, operationId)
  }

  private releasePaseoBarrier(ticketId: string, operationId?: string, force = false): Promise<void> {
    return (this.host.releasePaseoBarrier ?? releasePaseoWriteBarrier)(this.host.machine.stateDir, ticketId, operationId, force)
  }

  private async withLock<T>(locks: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(resolve => { release = resolve })
    const chained = previous.then(() => next)
    locks.set(key, chained)
    await previous.catch(() => {})
    try { return await work() } finally {
      release()
      if (locks.get(key) === chained) locks.delete(key)
    }
  }

  private withTicketLock<T>(ticketId: string, work: () => Promise<T>): Promise<T> {
    const promise = this.withLock(this.ticketLocks, ticketId, work)
    const tracked = promise.then(() => {}, () => {}).finally(() => { this.activeOps.delete(tracked) })
    this.activeOps.add(tracked)
    return promise
  }

  private withRepoLock<T>(repoKey: string, work: () => Promise<T>): Promise<T> {
    return this.withLock(this.repoLocks, repoKey, work)
  }

  /** Waits for all in-flight workspace operations and refreshes to settle cleanly before Store closes. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.activeOps, ...(this.refreshing ? [this.refreshing] : [])])
  }

  /** Records when the local host observed `ticketId` end, seeding the local retention clock. */
  noteTicketEnded(ticketId: string, at = now()): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const directory = ticket?.execution?.directory
    if (!ticket || !directory) return
    this.host.store.atomic(() => {
      const existing = this.host.store.workspaces.get(ticketId)
      if (existing) {
        this.host.store.workspaces.save({ ...existing, endedObservedAt: at, updatedAt: at })
      } else {
        this.host.store.workspaces.save({
          ticketId,
          directory,
          state: existsSync(directory) ? 'present' : 'absent',
          generation: 0,
          endedObservedAt: at,
          updatedAt: at,
        })
      }
    })
  }

  private markBroken(ticketId: string, reason: WorkspaceBrokenReason, message: string): void {
    this.host.store.atomic(() => {
      const latest = this.host.store.workspaces.get(ticketId)
      if (!latest) return
      this.host.store.workspaces.save({
        ...latest,
        state: 'broken',
        operationId: undefined,
        operationPhase: undefined,
        brokenReason: reason,
        lastError: message,
        updatedAt: now(),
      })
    })
  }

  /**
   * Shared single-repo-lock verify-and-remove path used by BOTH `reclaim()` and crash-recovery `reconcile()`.
   * On any bundle or drift failure, preserves the live directory intact and marks `broken`.
   */
  private async executeApprovedDeletion(ticketId: string, current: WorkspaceRecord, operationId: string): Promise<WorkspaceRecord> {
    const plan = current.recoveryPlan
    if (!plan) {
      await this.releasePaseoBarrier(ticketId, operationId).catch(() => {})
      this.markBroken(ticketId, 'snapshot_missing', 'Approved deletion is missing its committed recovery plan')
      throw new SnapshotIntegrityError('Approved deletion is missing its committed recovery plan')
    }
    const ticket = this.host.store.tickets.get(ticketId)
    try {
      await this.withRepoLock(plan.commonGitDir, () => verifyAndRemoveWorktree({
        plan,
        directory: current.directory,
        workRoot: this.workRoot(),
        ticketShortName: ticket?.execution?.name,
        ownedBranch: current.ownedBranch,
      }))
    } catch (error) {
      const barrierNote = await this.releasePaseoBarrier(ticketId, operationId).then(() => '', e => `; barrier release also failed: ${e instanceof Error ? e.message : String(e)}`)
      const reason: WorkspaceBrokenReason = error instanceof PreDeleteVerificationError ? error.reason : 'reconcile_error'
      const message = `${error instanceof Error ? error.message : String(error)}${barrierNote}`
      this.markBroken(ticketId, reason, `Pre-delete verification or removal failed (source preserved if present): ${message}`)
      throw error
    }

    // Directory is safely removed; KEEP Paseo write barrier held across `reclaimed` until restore verification completes!
    const paseoAfter = await this.observePaseo(ticketId)
    const at = now()
    let saved!: WorkspaceRecord
    this.host.store.atomic(() => {
      const latest = this.host.store.workspaces.get(ticketId) ?? current
      saved = {
        ...latest,
        state: 'reclaimed',
        generation: latest.generation + 1,
        operationId: undefined,
        operationPhase: undefined,
        paseoBarrierOpId: latest.paseoBarrierOpId ?? operationId,
        brokenReason: undefined,
        lastError: undefined,
        lastProbe: {
          ...(latest.lastProbe ?? { probedAt: at, exists: false, directoryBytes: 0, ownershipOk: true, blockers: [] }),
          probedAt: at,
          exists: false,
          directoryBytes: 0,
          paseo: paseoAfter,
        },
        updatedAt: at,
      }
      this.host.store.workspaces.save(saved)
    })
    return saved
  }

  /**
   * Startup reconciliation run before `executor.resume()`, `passes.start()`, and `effects.start()`.
   * Finishes `delete_approved` safely, cleans up ONLY unpublished `.tmp-*` staging dirs on pre-approval crashes
   * (NEVER deleting a published bundle if the source dir vanished), and preserves any unexpected dir on restore crash.
   */
  async reconcile(): Promise<void> {
    const at = now()
    for (const ticket of this.host.store.tickets.list()) {
      if (!ticket.execution?.directory) continue
      const existing = this.host.store.workspaces.get(ticket.id)
      if (!existing && !liveTicket(ticket)) {
        this.host.store.workspaces.save({
          ticketId: ticket.id,
          directory: ticket.execution.directory,
          state: existsSync(ticket.execution.directory) ? 'present' : 'absent',
          generation: 0,
          endedObservedAt: at,
          updatedAt: at,
        })
      }
    }

    for (const record of this.host.store.workspaces.byState('reclaiming', 'restoring')) {
      await this.withTicketLock(record.ticketId, async () => {
        const current = this.host.store.workspaces.get(record.ticketId)
        if (!current || (current.state !== 'reclaiming' && current.state !== 'restoring')) return
        const exists = await pathExistsStrict(current.directory).catch(() => true)

        if (current.state === 'restoring') {
          if (!exists && current.recoveryPlan && !current.recoveryPlan.restoredAt) {
            // Crash happened before worktree add created anything on disk: return cleanly to reclaimed for retry.
            this.host.store.workspaces.save({
              ...current,
              state: 'reclaimed',
              generation: current.generation + 1,
              operationId: undefined,
              operationPhase: undefined,
              brokenReason: undefined,
              lastError: undefined,
              updatedAt: now(),
            })
            return
          }
          // Directory exists on disk after restore crash: preserve it intact (may hold user edits) and block for inspection.
          this.markBroken(
            current.ticketId,
            'reconcile_error',
            'Host restarted while restoring workspace and target directory exists on disk; inspect manually before retrying',
          )
          return
        }

        // state === 'reclaiming'
        if (current.operationPhase === 'delete_approved' && current.recoveryPlan) {
          await this.executeApprovedDeletion(current.ticketId, current, current.operationId ?? `reconcile-${current.generation}`).catch(() => {})
          return
        }

        // Crash happened BEFORE delete_approved: clean ONLY unpublished `.tmp-*` staging dirs.
        // NEVER delete a published `gen-<n>` snapshot dir — if source vanished, that published bundle may be the sole copy!
        if (current.operationId) {
          await cleanupStagingSnapshot(this.snapshotsRoot(), current.ticketId, current.operationId)
        }
        const barrierOp = current.paseoBarrierOpId ?? current.operationId
        const barrierErr = barrierOp
          ? await this.releasePaseoBarrier(current.ticketId, barrierOp).then(() => undefined, e => e instanceof Error ? e.message : String(e))
          : undefined
        const ownershipOk = exists ? (await verifyWorktreeOwnership(current.directory, this.workRoot())).ok : false
        if (!exists || !ownershipOk) {
          const candidateDir = join(this.snapshotsRoot(), current.ticketId, `gen-${current.generation}`)
          const hasCandidate = existsSync(candidateDir)
          this.markBroken(
            current.ticketId,
            'directory_lost_before_approval',
            `Directory missing or changed during incomplete reclaim before deletion approval${hasCandidate ? ` (uncommitted snapshot preserved at ${candidateDir})` : ''}${barrierErr ? `; barrier release failed: ${barrierErr}` : ''}`,
          )
          return
        }
        this.host.store.workspaces.save({
          ...current,
          state: barrierErr ? 'broken' : 'present',
          operationId: undefined,
          operationPhase: undefined,
          paseoBarrierOpId: barrierErr ? barrierOp : undefined,
          brokenReason: barrierErr ? 'reconcile_error' : undefined,
          lastError: barrierErr ? `Reclaim rolled back, but Paseo barrier release failed: ${barrierErr}` : undefined,
          updatedAt: now(),
        })
      })
    }
  }

  /**
   * Ensures `ticket.execution.directory` is materialized and verified before worker launch or delivery.
   * Normal startups use lightweight ownership + branch lookup (no full directory scan).
   */
  async ensureReady(ticket: Ticket, fallbackPrepare: () => Promise<void>): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    if (!directory) return
    await this.withTicketLock(ticket.id, async () => {
      const record = this.host.store.workspaces.get(ticket.id)
      const exists = await pathExistsStrict(directory)

      if (record?.state === 'broken') {
        throw new WorkspaceBlockedError(`Workspace for ticket ${ticket.id} is broken and blocked (${record.brokenReason ?? 'unknown'}): ${record.lastError ?? 'manual recovery required'}`)
      }

      if (record?.state === 'reclaimed') {
        if (!record.recoveryPlan || record.recoveryPlan.restoredAt) {
          this.markBroken(ticket.id, 'snapshot_missing', 'Reclaimed workspace has no active committed recovery plan')
          throw new SnapshotIntegrityError(`Workspace for ticket ${ticket.id} has no recovery plan`)
        }
        if (exists) {
          this.markBroken(ticket.id, 'unexpected_path', `Unexpected directory exists at reclaimed workspace path ${directory}; refusing delivery without verified rehydration`)
          throw new WorkspaceBlockedError(`Unexpected directory exists at reclaimed workspace path ${directory}; manual inspection required`)
        }
        await this.performRestoreLocked(ticket, record)
        return
      }

      if (exists) {
        if (!record || record.state === 'absent') {
          const ownership = await verifyWorktreeOwnership(directory, this.workRoot()).catch(() => undefined)
          const branch = ownership?.ok ? await readWorktreeBranch(directory).catch(() => null) : null
          const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : record?.ownedBranch
          this.host.store.workspaces.save({
            ...(record ?? { ticketId: ticket.id, directory, generation: 0 }),
            state: 'present',
            ...(ownership?.managedRepo ? { managedRepo: ownership.managedRepo } : {}),
            ...(ownership?.commonGitDir ? { commonGitDir: ownership.commonGitDir } : {}),
            ...(ownedBranch ? { ownedBranch } : {}),
            updatedAt: now(),
          })
        }
        return
      }

      await fallbackPrepare()
      const ownership = await verifyWorktreeOwnership(directory, this.workRoot()).catch(() => undefined)
      const branch = ownership?.ok ? await readWorktreeBranch(directory).catch(() => null) : null
      const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : record?.ownedBranch
      this.host.store.workspaces.save({
        ...(record ?? { ticketId: ticket.id, directory, generation: 0 }),
        state: 'present',
        generation: (record?.generation ?? 0) + 1,
        ...(ownership?.managedRepo ? { managedRepo: ownership.managedRepo } : {}),
        ...(ownership?.commonGitDir ? { commonGitDir: ownership.commonGitDir } : {}),
        ...(ownedBranch ? { ownedBranch } : {}),
        brokenReason: undefined,
        lastError: undefined,
        updatedAt: now(),
      })
    })
  }

  /** Executes verified rehydration inside an already-held ticket lock. Shared by `ensureReady()` and manual `restore()`. */
  private async performRestoreLocked(ticket: Ticket, record: WorkspaceRecord): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    const plan = record.recoveryPlan
    if (!plan || plan.restoredAt) throw new SnapshotIntegrityError('Missing active recovery plan')
    const directory = ticket.execution?.directory ?? record.directory
    const opId = `restore-${randomUUID().slice(0, 12)}`
    const restoringGen = record.generation + 1

    this.host.store.workspaces.save({
      ...record,
      state: 'restoring',
      generation: restoringGen,
      operationId: opId,
      operationPhase: 'restoring',
      brokenReason: undefined,
      lastError: undefined,
      updatedAt: now(),
    })

    let restoredFingerprint: WorkspaceRecord['restoredFingerprint']
    try {
      await this.withRepoLock(plan.commonGitDir, () => restoreWorktree({
        plan,
        directory,
        operationId: opId,
        ticketShortName: ticket.execution?.name,
        fetchOrigin: this.host.fetchOnRestore ?? true,
      }))
      await this.host.verifyDirectory(directory)
      restoredFingerprint = await this.withRepoLock(plan.commonGitDir, () => fingerprintWorktree(directory, this.workRoot()))
      // Release the exact Paseo write barrier held since reclaim ONLY AFTER the restored worktree is fully verified!
      if (record.paseoBarrierOpId) {
        await this.releasePaseoBarrier(ticket.id, record.paseoBarrierOpId, false)
      }
      const { branch, probe } = await this.probeRestored(ticket.id, directory, record.lastProbe)
      const at = now()
      let finalGen = restoringGen + 1
      this.host.store.atomic(() => {
        const current = this.host.store.workspaces.get(ticket.id) ?? record
        finalGen = current.generation + 1
        const snapshots = [...(current.snapshots ?? [])]
        const archivedPlan = historyFromPlan(plan, { isUniqueCopy: false })
        if (archivedPlan && !snapshots.some(s => s.generation === archivedPlan.generation)) snapshots.push(archivedPlan)
        const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : current.ownedBranch
        this.host.store.workspaces.save({
          ...current,
          state: 'present',
          generation: finalGen,
          operationId: undefined,
          operationPhase: undefined,
          paseoBarrierOpId: undefined,
          restoredFingerprint: undefined,
          recoveryPlan: undefined,
          snapshots,
          ...(ownedBranch ? { ownedBranch } : {}),
          brokenReason: undefined,
          lastError: undefined,
          lastProbe: probe ?? (current.lastProbe ? { ...current.lastProbe, exists: true, branch, probedAt: at } : undefined),
          updatedAt: at,
        })
      })
      this.host.onWorkspaceRestored?.(ticket.id)
      return { operationId: opId, state: 'present', generation: finalGen }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (restoredFingerprint) {
        // Directory IS restored & fingerprinted on disk; only Paseo barrier release failed.
        // KEEP active recoveryPlan intact until `present` commits so active bundle remains protected from deletion!
        this.host.store.atomic(() => {
          const current = this.host.store.workspaces.get(ticket.id) ?? record
          const at = now()
          this.host.store.workspaces.save({
            ...current,
            state: 'broken',
            operationId: undefined,
            operationPhase: undefined,
            restoredFingerprint,
            brokenReason: 'barrier_release_failed',
            lastError: `Workspace restored on disk, but Paseo barrier release failed (retry restore to verify and release): ${message}`,
            lastProbe: current.lastProbe ? { ...current.lastProbe, exists: true, probedAt: at } : undefined,
            updatedAt: at,
          })
        })
      } else {
        const reason: WorkspaceBrokenReason = error instanceof SnapshotIntegrityError
          ? (message.includes('missing') ? 'snapshot_missing' : 'snapshot_corrupted')
          : 'restore_failed'
        this.markBroken(ticket.id, reason, message)
      }
      throw error
    }
  }

  /** Refreshes live disk/Git/Paseo stats for a just-restored worktree without failing completion on transient probe errors. */
  private async probeRestored(ticketId: string, directory: string, fallback: WorkspaceProbe | undefined): Promise<{ branch: string | null; probe: WorkspaceProbe | undefined }> {
    const [inspected, paseo] = await Promise.all([
      inspectWorktree(directory, this.workRoot(), this.maxSnapshotBytes()).catch(() => undefined),
      this.observePaseo(ticketId),
    ])
    if (inspected) {
      return { branch: inspected.probe.branch ?? null, probe: { ...inspected.probe, paseo } }
    }
    const branch = await readWorktreeBranch(directory).catch(() => null)
    const at = now()
    return { branch, probe: fallback ? { ...fallback, exists: true, branch, paseo, probedAt: at } : undefined }
  }

  /** Probes one or all ticket directories with bounded concurrency (max 3) and caches observations in SQLite. */
  async refresh(ticketIds?: string[]): Promise<WorkspacesView> {
    if (!ticketIds && this.refreshing) return this.refreshing
    let work!: Promise<WorkspacesView>
    work = (async () => {
      try {
        const tickets = ticketIds
          ? ticketIds.flatMap(id => this.host.store.tickets.get(id) ?? [])
          : this.host.store.tickets.list()
        const queue = tickets.filter(t => !!t.execution?.directory)
        const worker = async () => {
          while (queue.length) {
            const ticket = queue.shift()!
            await this.probeTicket(ticket).catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              this.host.store.atomic(() => {
                const latest = this.host.store.workspaces.get(ticket.id)
                if (!latest || latest.state === 'reclaiming' || latest.state === 'restoring') return
                this.host.store.workspaces.save({
                  ...latest,
                  lastProbe: {
                    ...(latest.lastProbe ?? { probedAt: now(), exists: false, directoryBytes: 0, ownershipOk: false, blockers: [] }),
                    probedAt: now(),
                    blockers: [...new Set([...(latest.lastProbe?.blockers ?? []), 'probe_failed'])],
                  },
                  lastError: latest.lastError ?? `Probe failed: ${message}`,
                  updatedAt: now(),
                })
              })
            })
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, queue.length || 1) }, worker))
        return this.list()
      } finally {
        if (!ticketIds && this.refreshing === work) this.refreshing = undefined
      }
    })()
    if (!ticketIds) this.refreshing = work
    return work
  }

  private async probeTicket(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory
    if (!directory) return
    await this.withTicketLock(ticket.id, async () => {
      const current = this.host.store.workspaces.get(ticket.id)
      if (current?.state === 'reclaiming' || current?.state === 'restoring') return
      const inspected = await inspectWorktree(directory, this.workRoot(), this.maxSnapshotBytes())
      const paseo = await this.observePaseo(ticket.id)
      const at = now()
      this.host.store.atomic(() => {
        const latest = this.host.store.workspaces.get(ticket.id)
        if (latest?.state === 'reclaiming' || latest?.state === 'restoring') return
        const blockers = [...inspected.probe.blockers]
        let state: WorkspaceState
        if (latest?.state === 'reclaimed') {
          state = 'reclaimed'
          if (inspected.probe.exists) blockers.push('unexpected_directory_at_reclaimed_path')
        } else if (latest?.state === 'broken') {
          state = 'broken'
        } else {
          state = inspected.probe.exists ? 'present' : 'absent'
        }
        const probe = { ...inspected.probe, blockers: [...new Set(blockers)], paseo }
        const ownedBranch = state === 'present' && probe.ownershipOk && probe.branch && isTicketOwnedBranch(probe.branch, directory, ticket.execution?.name)
          ? probe.branch : latest?.ownedBranch
        this.host.store.workspaces.save({
          ...(latest ?? { ticketId: ticket.id, directory, generation: 0 }),
          state,
          ...(probe.managedRepo ? { managedRepo: probe.managedRepo } : {}),
          ...(probe.commonGitDir ? { commonGitDir: probe.commonGitDir } : {}),
          ...(ownedBranch ? { ownedBranch } : {}),
          ...(!liveTicket(ticket) && !latest?.endedObservedAt ? { endedObservedAt: at } : {}),
          lastProbe: probe,
          updatedAt: at,
        })
      })
    })
  }

  /** Fast cached view for panel listing without spawning Git/Paseo subprocesses. */
  list(): WorkspacesView {
    const items = this.host.store.tickets.list()
      .filter(ticket => !!ticket.execution?.directory)
      .map(ticket => this.viewOf(ticket, this.host.store.workspaces.get(ticket.id)))

    let presentWorktrees = 0, reclaimedWorktrees = 0, totalWorktreeBytes = 0, totalSnapshots = 0, totalSnapshotBytes = 0
    let lastProbedAt: string | undefined
    for (const item of items) {
      if (item.state === 'present' || item.directoryExists) { presentWorktrees++; totalWorktreeBytes += item.directoryBytes }
      if (item.state === 'reclaimed') reclaimedWorktrees++
      if (item.snapshotBytes > 0) { totalSnapshots++; totalSnapshotBytes += item.snapshotBytes }
      for (const old of item.redundantSnapshots) { totalSnapshots++; totalSnapshotBytes += old.bundleBytes }
      if (item.probedAt && (!lastProbedAt || item.probedAt > lastProbedAt)) lastProbedAt = item.probedAt
    }
    return {
      summary: {
        totalTickets: items.length,
        presentWorktrees,
        reclaimedWorktrees,
        totalWorktreeBytes,
        totalSnapshots,
        totalSnapshotBytes,
        ...(lastProbedAt ? { lastProbedAt } : {}),
      },
      items,
    }
  }

  /** Fast cached workspace view for one ticket (embedded in `GET tickets/:id`). */
  item(ticketId: string): WorkspaceItemView | undefined {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket?.execution?.directory) return undefined
    return this.viewOf(ticket, this.host.store.workspaces.get(ticketId))
  }

  private viewOf(ticket: Ticket, record: WorkspaceRecord | undefined): WorkspaceItemView {
    const directory = ticket.execution?.directory ?? record?.directory ?? ''
    const probe = record?.lastProbe
    const directoryExists = probe ? probe.exists : existsSync(directory)
    const state: WorkspaceState = record?.state ?? (directoryExists ? 'present' : 'absent')
    const generation = record?.generation ?? 0
    const open = liveTicket(ticket)
    const blockers = [...(probe?.blockers ?? [])]
    if (open) blockers.unshift('ticket_open')
    const paseoRunning = Boolean(probe?.paseo?.bound && (probe.paseo.agentStatus === 'running' || probe.paseo.agentStatus === 'initializing'))
    if (probe?.paseo?.bound && probe.paseo.ownership !== 'created') {
      blockers.push(probe.paseo.ownership === 'adopted' ? 'paseo_adopted_workspace' : 'paseo_ownership_unknown')
    }
    if (paseoRunning) blockers.push('paseo_agent_running')
    if (state === 'reclaimed' && directoryExists) blockers.push('unexpected_directory_at_reclaimed_path')
    const plan = record?.recoveryPlan
    const redundantSnapshots = (record?.snapshots ?? [])
      .filter(entry => !entry.deletedAt && entry.generation !== plan?.generation)
      .map(entry => ({ generation: entry.generation, createdAt: entry.createdAt, bundleBytes: entry.bundleBytes, mode: entry.mode }))

    const paseoAllowsReclaim = !probe?.paseo?.bound || (probe.paseo.ownership === 'created' && !paseoRunning)
    const canReclaim = !open
      && state === 'present'
      && directoryExists
      && (probe ? probe.ownershipOk && probe.blockers.length === 0 : true)
      && paseoAllowsReclaim
    const canRestore = canRestoreRecord(record) && (
      record?.brokenReason === 'barrier_release_failed' ? directoryExists : !directoryExists
    )

    return {
      ticketId: ticket.id,
      ticketTitle: ticket.title,
      ticketOpen: open,
      createdAt: ticket.createdAt,
      ...(ticket.ended ? { endedOutcome: ticket.ended.outcome, endedAt: ticket.ended.at } : {}),
      ...(record?.endedObservedAt ? { endedObservedAt: record.endedObservedAt } : {}),
      directory,
      ...(record?.managedRepo ?? probe?.managedRepo ? { managedRepo: record?.managedRepo ?? probe?.managedRepo } : {}),
      state,
      generation,
      ...(record?.operationId ? { operationId: record.operationId } : {}),
      ...(record?.operationPhase ? { operationPhase: record.operationPhase } : {}),
      directoryExists,
      directoryBytes: probe?.directoryBytes ?? 0,
      ownershipOk: probe?.ownershipOk ?? false,
      blockers: [...new Set(blockers)],
      ...(probe?.branch !== undefined ? { branch: probe.branch } : {}),
      ...(probe?.detached !== undefined ? { detached: probe.detached } : {}),
      ...(probe?.aheadMain !== undefined ? { aheadMain: probe.aheadMain } : {}),
      ...(probe?.behindMain !== undefined ? { behindMain: probe.behindMain } : {}),
      ...(probe?.headReachableFromMain !== undefined ? { headReachableFromMain: probe.headReachableFromMain } : {}),
      ...(probe?.stagedCount !== undefined ? { stagedCount: probe.stagedCount } : {}),
      ...(probe?.unstagedCount !== undefined ? { unstagedCount: probe.unstagedCount } : {}),
      ...(probe?.untrackedCount !== undefined ? { untrackedCount: probe.untrackedCount } : {}),
      ...(probe?.untrackedBytes !== undefined ? { untrackedBytes: probe.untrackedBytes } : {}),
      ...(plan ? { recoveryMode: plan.mode } : {}),
      snapshotBytes: plan?.bundleBytes ?? 0,
      snapshotUniqueCopy: plan?.isUniqueCopy ?? false,
      redundantSnapshots,
      ...(probe?.paseo ? { paseo: probe.paseo } : {}),
      ...(probe?.probedAt ? { probedAt: probe.probedAt } : {}),
      ...(record?.brokenReason ? { brokenReason: record.brokenReason } : {}),
      ...(record?.lastError ? { lastError: record.lastError } : {}),
      actions: { reclaim: canReclaim, restore: canRestore },
    }
  }

  /**
   * Single-ticket manual reclaim executed directly inside the per-ticket lock until completion.
   * Quiesces DSH writers -> sets Paseo write barrier & archives -> snapshots frozen dual trees -> commits `delete_approved`
   * -> runs atomic verify-and-remove -> releases barrier.
   */
  async reclaim(ticketId: string, expectedGeneration: number): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    return this.withTicketLock(ticketId, async () => {
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket) throw new WorkspaceNotFoundError('Ticket not found')
      if (liveTicket(ticket)) throw new WorkspaceBadRequestError('Cannot reclaim workspace of an open ticket')
      const directory = ticket.execution?.directory
      if (!directory) throw new WorkspaceBadRequestError('Ticket has no execution directory')
      if (!await pathExistsStrict(directory)) throw new WorkspaceBadRequestError('Workspace directory does not exist on disk')

      const operationId = `reclaim-${randomUUID().slice(0, 12)}`
      let claimedGen = 0
      this.host.store.atomic(() => {
        const existing = this.host.store.workspaces.get(ticketId)
        const currentGen = existing?.generation ?? 0
        if (currentGen !== expectedGeneration) {
          throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${currentGen}`)
        }
        if (existing && existing.state !== 'present') {
          throw new WorkspaceConflictError(`Workspace is in state '${existing.state}', not 'present'`)
        }
        claimedGen = currentGen + 1
        const at = now()
        this.host.store.workspaces.save({
          ...(existing ?? { ticketId, directory, generation: 0 }),
          state: 'reclaiming',
          generation: claimedGen,
          operationId,
          operationPhase: 'preparing',
          paseoBarrierOpId: operationId,
          brokenReason: undefined,
          lastError: undefined,
          endedObservedAt: existing?.endedObservedAt ?? at,
          updatedAt: at,
        })
      })

      let deleteApproved = false
      let barrierAttempted = false
      try {
        // Step 1: Quiesce all DSH writers + set Paseo barrier & archive BEFORE snapshotting.
        await this.host.quiesceTicket(ticketId, 'workspace reclaim')
        barrierAttempted = true
        await this.archivePaseo(ticketId, operationId)
        await this.host.quiesceTicket(ticketId, 'workspace reclaim recheck')

        // Step 2: Re-check Ticket still ended, verify ownership, and capture immutable frozen dual-tree snapshot.
        const freshTicket = this.host.store.tickets.get(ticketId)
        if (!freshTicket || liveTicket(freshTicket)) {
          await this.releasePaseoBarrier(ticketId, operationId)
          barrierAttempted = false
          await this.revertPreApproval(ticketId, undefined)
          const reverted = this.host.store.workspaces.get(ticketId)!
          return { operationId, state: reverted.state, generation: reverted.generation }
        }
        const preCheck = await verifyWorktreeOwnership(directory, this.workRoot())
        if (!preCheck.ok || !preCheck.commonGitDir) {
          throw new WorkspaceBadRequestError(`Worktree failed ownership verification: ${preCheck.blockers.join(', ') || 'unknown'}`)
        }
        const { plan, inspected } = await this.withRepoLock(preCheck.commonGitDir, () => createWorktreeSnapshot({
          ticketId,
          generation: claimedGen,
          operationId,
          directory,
          workRoot: this.workRoot(),
          snapshotsRoot: this.snapshotsRoot(),
          endedOutcome: freshTicket.ended?.outcome,
          endedAssignmentId: latestAssignment(freshTicket)?.id,
          maxSnapshotBytes: this.maxSnapshotBytes(),
        }))

        // Step 3: Point-of-no-return transaction — re-read Ticket & verify quiescence before committing `delete_approved`.
        await this.host.quiesceTicket(ticketId, 'workspace reclaim approval')
        let approvedRecord: WorkspaceRecord | undefined
        const approved = this.host.store.atomic(() => {
          const latestTicket = this.host.store.tickets.get(ticketId)
          const latestRecord = this.host.store.workspaces.get(ticketId)
          if (!latestTicket || !latestRecord || latestRecord.operationId !== operationId || liveTicket(latestTicket)) {
            return false
          }
          const snapshots = [...(latestRecord.snapshots ?? [])]
          const prior = latestRecord.recoveryPlan ? historyFromPlan(latestRecord.recoveryPlan, { isUniqueCopy: false }) : undefined
          if (prior && !snapshots.some(s => s.generation === prior.generation)) snapshots.push(prior)
          const ownedBranch = plan.branch && isTicketOwnedBranch(plan.branch, directory, freshTicket.execution?.name)
            ? plan.branch : latestRecord.ownedBranch
          approvedRecord = {
            ...latestRecord,
            managedRepo: plan.managedRepo,
            commonGitDir: plan.commonGitDir,
            ...(ownedBranch ? { ownedBranch } : {}),
            operationPhase: 'delete_approved',
            recoveryPlan: plan,
            snapshots,
            lastProbe: { ...inspected.probe, paseo: latestRecord.lastProbe?.paseo },
            updatedAt: now(),
          }
          this.host.store.workspaces.save(approvedRecord)
          return true
        })

        if (!approved || !approvedRecord) {
          // Ticket woke before approval: NEVER auto-delete a published candidate bundle (source may have changed/vanished);
          // only clean staging, release barrier, and verify live worktree ownership before reverting to `present`.
          await cleanupStagingSnapshot(this.snapshotsRoot(), ticketId, operationId)
          await this.releasePaseoBarrier(ticketId, operationId)
          barrierAttempted = false
          await this.revertPreApproval(ticketId, undefined)
          const reverted = this.host.store.workspaces.get(ticketId)!
          return { operationId, state: reverted.state, generation: reverted.generation }
        }
        deleteApproved = true

        // Step 4: Shared atomic verify-and-remove (keeps Paseo write barrier held until restore verification completes!).
        const finalRec = await this.executeApprovedDeletion(ticketId, approvedRecord, operationId)
        return { operationId, state: finalRec.state, generation: finalRec.generation }
      } catch (error) {
        if (!deleteApproved) {
          // Clean ONLY `.tmp-*` staging; NEVER delete an already-published `gen-<n>` snapshot on rollback!
          await cleanupStagingSnapshot(this.snapshotsRoot(), ticketId, operationId)
          let barrierNote = ''
          if (barrierAttempted) {
            barrierNote = await this.releasePaseoBarrier(ticketId, operationId).then(() => '', e => `; barrier release failed: ${e instanceof Error ? e.message : String(e)}`)
          }
          const msg = `${error instanceof Error ? error.message : String(error)}${barrierNote}`
          await this.revertPreApproval(ticketId, msg, Boolean(barrierNote))
        }
        throw error
      }
    })
  }

  private async revertPreApproval(ticketId: string, error: string | undefined, forceBroken = false): Promise<void> {
    const existing = this.host.store.workspaces.get(ticketId)
    if (!existing) return
    const ownership = await verifyWorktreeOwnership(existing.directory, this.workRoot()).catch(() => ({ ok: false, exists: false }))
    this.host.store.atomic(() => {
      const latest = this.host.store.workspaces.get(ticketId)
      if (!latest) return
      const validPresent = ownership.ok && !forceBroken
      this.host.store.workspaces.save({
        ...latest,
        state: validPresent ? 'present' : 'broken',
        operationId: undefined,
        operationPhase: undefined,
        paseoBarrierOpId: forceBroken ? latest.paseoBarrierOpId : undefined,
        brokenReason: !ownership.ok ? 'directory_lost_before_approval' : forceBroken ? 'reconcile_error' : undefined,
        lastError: !ownership.ok
          ? (error ?? 'Worktree directory missing or replaced before deletion approval (candidate snapshot preserved if published)')
          : error,
        updatedAt: now(),
      })
    })
  }

  /** Manually rehydrates a `reclaimed` or restore-retryable `broken` ticket workspace directly inside the per-ticket lock. */
  async restore(ticketId: string, expectedGeneration: number): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    return this.withTicketLock(ticketId, async () => {
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket) throw new WorkspaceNotFoundError('Ticket not found')
      const existing = this.host.store.workspaces.get(ticketId)
      if (!existing) throw new WorkspaceBadRequestError('Ticket has no workspace lifecycle record')
      if (existing.generation !== expectedGeneration) {
        throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${existing.generation}`)
      }
      if (!canRestoreRecord(existing)) {
        throw new WorkspaceConflictError(`Workspace in state '${existing.state}' (${existing.brokenReason ?? 'no active plan'}) cannot be restored`)
      }
      const directory = ticket.execution?.directory ?? existing.directory
      // Retry path when directory was restored on disk and only Paseo barrier release failed:
      // Strictly verify the directory STILL matches the exact recorded worktree identity + HEAD/index/WIP before unlocking!
      if (existing.state === 'broken' && existing.brokenReason === 'barrier_release_failed' && existing.paseoBarrierOpId && existing.restoredFingerprint && existing.recoveryPlan) {
        const fp = existing.restoredFingerprint
        const plan = existing.recoveryPlan
        let liveFp: WorkspaceRecord['restoredFingerprint']
        try {
          liveFp = await this.withRepoLock(plan.commonGitDir, () => fingerprintWorktree(directory, this.workRoot()))
        } catch (error) {
          throw new WorkspaceConflictError(`Restored directory failed ownership/worktree verification before barrier release: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (
          liveFp.managedRepo !== fp.managedRepo
          || liveFp.commonGitDir !== fp.commonGitDir
          || liveFp.wtGitDir !== fp.wtGitDir
          || liveFp.headSha !== fp.headSha
          || liveFp.indexTree !== fp.indexTree
          || liveFp.wipTree !== fp.wipTree
        ) {
          throw new WorkspaceConflictError('Directory at restored path no longer matches this generation\'s verified worktree; refusing barrier release')
        }
        await this.host.verifyDirectory(directory)
        await this.releasePaseoBarrier(ticketId, existing.paseoBarrierOpId, false)
        const { branch, probe } = await this.probeRestored(ticketId, directory, existing.lastProbe)
        const opId = `release-${randomUUID().slice(0, 12)}`
        const at = now()
        const finalGen = existing.generation + 1
        this.host.store.atomic(() => {
          const latest = this.host.store.workspaces.get(ticketId) ?? existing
          const snapshots = [...(latest.snapshots ?? [])]
          const archivedPlan = historyFromPlan(plan, { isUniqueCopy: false })
          if (archivedPlan && !snapshots.some(s => s.generation === archivedPlan.generation)) snapshots.push(archivedPlan)
          const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : latest.ownedBranch
          this.host.store.workspaces.save({
            ...latest,
            state: 'present',
            generation: finalGen,
            paseoBarrierOpId: undefined,
            restoredFingerprint: undefined,
            recoveryPlan: undefined,
            snapshots,
            ...(ownedBranch ? { ownedBranch } : {}),
            brokenReason: undefined,
            lastError: undefined,
            lastProbe: probe ?? (latest.lastProbe ? { ...latest.lastProbe, exists: true, branch, probedAt: at } : undefined),
            updatedAt: at,
          })
        })
        this.host.onWorkspaceRestored?.(ticketId)
        return { operationId: opId, state: 'present', generation: finalGen }
      }
      if (await pathExistsStrict(directory)) {
        throw new WorkspaceConflictError(`Target worktree directory already exists on disk: ${directory}`)
      }
      return this.performRestoreLocked(ticket, existing)
    })
  }

  /**
   * Deletes a redundant historical snapshot generation directly inside the per-ticket lock.
   * Requires `expectedGeneration` CAS and STRICTLY refuses deleting the active `recoveryPlan` in ANY state.
   */
  async deleteSnapshot(
    ticketId: string,
    snapshotGeneration: number,
    expectedGeneration: number,
  ): Promise<{ deleted: true; generation: number }> {
    return this.withTicketLock(ticketId, async () => {
      const record = this.host.store.workspaces.get(ticketId)
      if (!record) throw new WorkspaceNotFoundError('Workspace record not found')
      if (record.generation !== expectedGeneration) {
        throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${record.generation}`)
      }
      if (record.state === 'reclaiming' || record.state === 'restoring') {
        throw new WorkspaceConflictError(`Cannot delete snapshot while workspace is in state '${record.state}'`)
      }
      if (record.recoveryPlan && record.recoveryPlan.generation === snapshotGeneration) {
        throw new WorkspaceConflictError('Refusing to delete active recovery plan snapshot')
      }
      const target = record.snapshots?.find(s => s.generation === snapshotGeneration && !s.deletedAt)
      if (!target) throw new WorkspaceNotFoundError(`Redundant snapshot generation ${snapshotGeneration} not found`)

      // Idempotent physical removal first, then commit metadata update (safe on crash/retry since lock serializes all ops).
      await this.withRepoLock(target.commonGitDir, () => removeSnapshotFiles({
        snapshotDir: target.snapshotDir,
        commonGitDir: target.commonGitDir,
        baseKeepRef: target.baseKeepRef,
      }))

      const at = now()
      let nextGen = 0
      this.host.store.atomic(() => {
        const latest = this.host.store.workspaces.get(ticketId) ?? record
        nextGen = latest.generation + 1
        this.host.store.workspaces.save({
          ...latest,
          generation: nextGen,
          snapshots: latest.snapshots?.map(s => s.generation === snapshotGeneration ? { ...s, deletedAt: at, bundleBytes: 0 } : s),
          updatedAt: at,
        })
      })
      return { deleted: true, generation: nextGen }
    })
  }
}
