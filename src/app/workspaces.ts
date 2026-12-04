/**
 * Environment-layer lifecycle manager for Ticket worktrees, immutable Git snapshots, startup crash reconciliation,
 * and Paseo write-barrier/archive coordination. Single writer of `Store.workspaces`.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { lstat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { latestAssignment, liveTicket, type Ticket } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import {
  BranchConflictError,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  PreDeleteVerificationError,
  RestoreConflictError,
  SnapshotIntegrityError,
  WORKTREE_IDENTITY_MARKER_FILE,
  cleanupStagingSnapshot,
  createWorktreeSnapshot,
  deriveExpectedUntrackedEntriesFromPlan,
  fingerprintWorktree,
  inspectWorktree,
  readWorktreeBranch,
  readWorktreeIdentityMarker,
  removeSnapshotFiles,
  restoreWorktree,
  verifyAndRemoveWorktree,
  verifyUntrackedManifestOnDisk,
  verifyWorktreeOwnership,
} from '../executor/git-snapshot.ts'
import { archivePaseoWorkspace, observePaseoBinding, releasePaseoWriteBarrier, resetPaseoBinding } from '../executor/paseo.ts'
import { executionRoot } from './execution-environment.ts'
import type { Store } from './store.ts'
import { buildWorkspaceItemDisplay, WORKSPACE_AUTO_MODE_LABELS, WORKSPACE_CAPABILITIES } from './workspace-copy.ts'
import type {
  AutoSweepResult,
  BatchReclaimResult,
  BatchReclaimTarget,
  PaseoObservation,
  RecoveryPlan,
  ResetPaseoBindingResult,
  SnapshotHistoryEntry,
  UntrackedEntry,
  WorkspaceBatchOperation,
  WorkspaceBrokenReason,
  WorkspaceItemView,
  WorkspaceProbe,
  WorkspaceRecord,
  WorkspaceRefreshOperation,
  WorkspaceState,
  WorkspaceTicketOperation,
  WorkspacesView,
} from './workspace-model.ts'

const now = (): string => new Date().toISOString()
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000
const DEFAULT_INITIAL_SWEEP_DELAY_MS = 5 * 60 * 1000

function deriveObservedState(latestState: WorkspaceState | undefined, exists: boolean): WorkspaceState {
  if (latestState === 'reclaimed' || latestState === 'broken' || latestState === 'reclaiming' || latestState === 'restoring') {
    return latestState
  }
  return exists ? 'present' : 'absent'
}

/**
 * Resolves the ticket's known worktree identity (`commonGitDir`, `expectedWtGitDir`, `expectedMarker`),
 * falling back to the latest restored snapshot history entry for legacy records (including `absent` records)
 * so delivery, probes, auto-reclaim, and pre-delete verification share one consistent identity source.
 */
function resolveKnownWorktreeIdentity(record: WorkspaceRecord | undefined): {
  commonGitDir?: string
  expectedWtGitDir?: string
  expectedMarker?: string
} {
  if (!record) return {}
  const canUseHistoryFallback = record.state === 'present' || record.state === 'reclaiming' || record.state === 'absent'
  const latestRestored = canUseHistoryFallback
    ? [...(record.snapshots ?? [])]
      .reverse()
      .find(s => s.generation !== record.recoveryPlan?.generation && Boolean(s.restoredMarker && s.restoredWtGitDir))
    : undefined
  const expectedWtGitDir = record.activeWtGitDir ?? latestRestored?.restoredWtGitDir
  const expectedMarker = record.activeRestoredMarker ?? latestRestored?.restoredMarker
  return {
    ...(record.commonGitDir ? { commonGitDir: record.commonGitDir } : {}),
    ...(expectedWtGitDir ? { expectedWtGitDir } : {}),
    ...(expectedMarker ? { expectedMarker } : {}),
  }
}

/**
 * Verifies that a live worktree at a ticket's path still matches the ticket's known identity
 * (`commonGitDir`, `expectedWtGitDir`, and unique per-worktree marker written on create/restore),
 * preventing another legitimate worktree from being silently treated as this ticket's worktree.
 */
async function verifyKnownWorktreeIdentity(
  record: WorkspaceRecord | undefined,
  ownership: { ok: boolean; commonGitDir?: string; wtGitDir?: string },
): Promise<string | undefined> {
  if (!record || !ownership.ok) return undefined
  const { commonGitDir, expectedWtGitDir, expectedMarker } = resolveKnownWorktreeIdentity(record)
  if (commonGitDir && ownership.commonGitDir !== commonGitDir) {
    return 'worktree_identity_mismatch'
  }
  if (expectedWtGitDir && ownership.wtGitDir !== expectedWtGitDir) {
    return 'worktree_identity_mismatch'
  }
  if (expectedMarker) {
    if (!ownership.wtGitDir) return 'worktree_identity_mismatch'
    const liveMarker = await readWorktreeIdentityMarker(ownership.wtGitDir)
    if (!liveMarker || liveMarker !== expectedMarker) {
      return 'worktree_identity_mismatch'
    }
  }
  return undefined
}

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
  archivePaseo?: (stateDir: string, ticketId: string, operationId?: string, options?: { refuseRunning?: boolean }) => Promise<{ archived: boolean; barrierSet?: boolean }>
  releasePaseoBarrier?: (stateDir: string, ticketId: string, operationId?: string, force?: boolean) => Promise<void>
  resetPaseoBinding?: (stateDir: string, ticketId: string) => Promise<{ creationGeneration: number; label: string; uncertainRequests: string[] }>
  maxSnapshotBytes?: number
  fetchOnRestore?: boolean
  autoSweepIntervalMs?: number
  initialSweepDelayMs?: number
  nowMs?: () => number
}

function ticketLastActivityAt(ticket: Pick<Ticket, 'updatedAt' | 'ended'>): string | undefined {
  const updatedMs = Date.parse(ticket.updatedAt)
  const endedMs = ticket.ended?.at ? Date.parse(ticket.ended.at) : Number.NaN
  if (Number.isFinite(updatedMs) && Number.isFinite(endedMs)) {
    return updatedMs >= endedMs ? ticket.updatedAt : ticket.ended!.at
  }
  if (Number.isFinite(updatedMs)) return ticket.updatedAt
  return ticket.ended?.at
}

function isAtOrBeforeCutoff(lastActivityAt: string | undefined, cutoffMs: number): boolean {
  if (!lastActivityAt) return false
  const atMs = Date.parse(lastActivityAt)
  return Number.isFinite(atMs) && atMs <= cutoffMs
}

function isRetentionElapsed(lastActivityAt: string | undefined, retentionDays: number, nowMs: number): boolean {
  return isAtOrBeforeCutoff(lastActivityAt, nowMs - retentionDays * DAY_MS)
}

function cloneBatchOp(op: WorkspaceBatchOperation): WorkspaceBatchOperation {
  return {
    ...op,
    reclaimed: [...op.reclaimed],
    skipped: op.skipped.map(item => ({ ...item })),
    failed: op.failed.map(item => ({ ...item })),
  }
}

function cloneRefreshOp(op: WorkspaceRefreshOperation): WorkspaceRefreshOperation {
  return { ...op }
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

function probePathPresenceSync(target: string): 'exists' | 'missing' | 'unreadable' {
  try {
    lstatSync(target)
    return 'exists'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return 'unreadable'
  }
}

/** Single-writer lifecycle manager for Ticket worktrees, snapshots, and Paseo workspace archival. */
export class Workspaces {
  private readonly ticketLocks = new Map<string, Promise<void>>()
  private readonly repoLocks = new Map<string, Promise<void>>()
  private readonly activeOps = new Set<Promise<unknown>>()
  private readonly dryRunProbes = new Map<string, WorkspaceProbe>()
  private readonly ticketOps = new Map<string, WorkspaceTicketOperation>()
  private readonly ticketRefreshInFlight = new Map<string, Promise<WorkspacesView>>()
  private readonly ticketRefreshOps = new Map<string, WorkspaceRefreshOperation>()
  private globalRefreshOp?: WorkspaceRefreshOperation
  private latestRefreshOp?: WorkspaceRefreshOperation
  private batchOp?: WorkspaceBatchOperation
  private batchStopRequested = false
  private refreshing?: Promise<WorkspacesView>
  private batching?: Promise<BatchReclaimResult>
  private sweeping?: Promise<AutoSweepResult>
  private sweepTimer?: ReturnType<typeof setTimeout>
  private stopping = false
  private lastAutoSweepAt?: string

  constructor(private readonly host: WorkspacesHost) {}

  private saveRecord(record: WorkspaceRecord): void {
    this.dryRunProbes.delete(record.ticketId)
    this.host.store.workspaces.save(record)
  }

  private effectiveProbe(ticketId: string, record: WorkspaceRecord | undefined): WorkspaceProbe | undefined {
    const dry = this.dryRunProbes.get(ticketId)
    const stored = record?.lastProbe
    if (!dry) return stored
    if (record?.updatedAt && record.updatedAt > dry.probedAt) return stored
    if (stored && stored.probedAt > dry.probedAt) return stored
    return dry
  }

  private currentMs(): number {
    return this.host.nowMs ? this.host.nowMs() : Date.now()
  }

  private resetPaseo(ticketId: string): Promise<{ creationGeneration: number; label: string; uncertainRequests: string[] }> {
    return (this.host.resetPaseoBinding ?? resetPaseoBinding)(this.host.machine.stateDir, ticketId)
  }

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

  private archivePaseo(
    ticketId: string,
    operationId: string,
    options?: { refuseRunning?: boolean },
  ): Promise<{ archived: boolean; barrierSet?: boolean }> {
    return (this.host.archivePaseo ?? archivePaseoWorkspace)(this.host.machine.stateDir, ticketId, operationId, options)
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

  /** Starts the low-frequency background auto-reclaim and redundant snapshot cleanup timer. */
  startScheduler(): void {
    if (this.stopping || this.sweepTimer) return
    const delay = Math.max(10, this.host.initialSweepDelayMs ?? DEFAULT_INITIAL_SWEEP_DELAY_MS)
    this.scheduleNextSweep(delay)
  }

  private scheduleNextSweep(delayMs: number): void {
    if (this.stopping) return
    if (this.sweepTimer) clearTimeout(this.sweepTimer)
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined
      if (this.stopping) return
      void this.runAutoSweep().catch(() => {}).finally(() => {
        if (!this.stopping) {
          this.scheduleNextSweep(Math.max(10, this.host.autoSweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS))
        }
      })
    }, delayMs)
    this.sweepTimer.unref?.()
  }

  /** Synchronously halts scheduling of future background sweeps (call at the start of Runtime shutdown). */
  stopScheduler(): void {
    this.stopping = true
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer)
      this.sweepTimer = undefined
    }
  }

  /** Stops the scheduler and waits for all in-flight workspace operations, refreshes, batches, and sweeps to settle cleanly before Store closes. */
  async drain(): Promise<void> {
    this.stopScheduler()
    await Promise.allSettled([
      ...this.activeOps,
      ...(this.refreshing ? [this.refreshing] : []),
      ...(this.batching ? [this.batching] : []),
      ...(this.sweeping ? [this.sweeping] : []),
    ])
  }

  /** Records when the local host observed `ticketId` end, seeding the local retention clock. */
  noteTicketEnded(ticketId: string, at = now()): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const directory = ticket?.execution?.directory
    if (!ticket || !directory) return
    this.host.store.atomic(() => {
      const existing = this.host.store.workspaces.get(ticketId)
      if (existing) {
        this.saveRecord({ ...existing, endedObservedAt: at, updatedAt: at })
      } else {
        this.saveRecord({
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
      this.saveRecord({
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
    const { expectedWtGitDir, expectedMarker } = resolveKnownWorktreeIdentity(current)
    try {
      await this.withRepoLock(plan.commonGitDir, () => verifyAndRemoveWorktree({
        plan,
        directory: current.directory,
        workRoot: this.workRoot(),
        ticketShortName: ticket?.execution?.name,
        ownedBranch: current.ownedBranch,
        expectedWtGitDir,
        expectedMarker,
        preservedUntrackedPaths: current.preservedUntrackedPaths,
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
        activeWtGitDir: undefined,
        activeRestoredMarker: undefined,
        preservedUntrackedPaths: undefined,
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
      this.saveRecord(saved)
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
        this.saveRecord({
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
          if (exists && current.restoredFingerprint && current.paseoBarrierOpId && current.recoveryPlan && !current.recoveryPlan.restoredAt) {
            // Crash happened while retrying Paseo barrier release on an already-fingerprinted directory: keep retryable.
            this.saveRecord({
              ...current,
              state: 'broken',
              generation: current.generation + 1,
              operationId: undefined,
              operationPhase: undefined,
              brokenReason: 'barrier_release_failed',
              lastError: 'Host restarted while retrying Paseo barrier release; retry restore to verify and release',
              updatedAt: now(),
            })
            return
          }
          if (!exists && current.recoveryPlan && !current.recoveryPlan.restoredAt) {
            // Crash happened before worktree add created anything on disk: return cleanly to reclaimed for retry.
            this.saveRecord({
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
        this.saveRecord({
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
        const knownId = resolveKnownWorktreeIdentity(record)
        const hasIdentityEvidence = Boolean(knownId.commonGitDir || knownId.expectedWtGitDir || knownId.expectedMarker)
        if (hasIdentityEvidence || !record || record.state === 'absent') {
          const ownership = await verifyWorktreeOwnership(directory, this.workRoot()).catch(() => undefined)
          if (hasIdentityEvidence) {
            if (!ownership?.ok) {
              throw new WorkspaceBlockedError(`Workspace for ticket ${ticket.id} failed ownership verification (${ownership?.blockers.join(', ') || 'unknown'}); refusing delivery`)
            }
            const identityBlocker = await verifyKnownWorktreeIdentity(record, ownership)
            if (identityBlocker) {
              throw new WorkspaceBlockedError(`Workspace for ticket ${ticket.id} failed identity verification (${identityBlocker}): directory no longer matches this ticket's recorded worktree`)
            }
          }
          if (!record || record.state === 'absent') {
            const branch = ownership?.ok ? await readWorktreeBranch(directory).catch(() => null) : null
            const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : record?.ownedBranch
            this.saveRecord({
              ...(record ?? { ticketId: ticket.id, directory, generation: 0 }),
              state: 'present',
              ...(ownership?.managedRepo ? { managedRepo: ownership.managedRepo } : {}),
              ...(ownership?.commonGitDir ? { commonGitDir: ownership.commonGitDir } : {}),
              ...(ownedBranch ? { ownedBranch } : {}),
              updatedAt: now(),
            })
          }
        }
        return
      }

      await fallbackPrepare()
      const ownership = await verifyWorktreeOwnership(directory, this.workRoot()).catch(() => undefined)
      const branch = ownership?.ok ? await readWorktreeBranch(directory).catch(() => null) : null
      const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : record?.ownedBranch
      let activeWtGitDir: string | undefined
      let activeRestoredMarker: string | undefined
      if (ownership?.ok && ownership.wtGitDir && ownership.commonGitDir) {
        const wtGitDir = ownership.wtGitDir
        const marker = randomUUID()
        await this.withRepoLock(ownership.commonGitDir, () =>
          writeFile(join(wtGitDir, WORKTREE_IDENTITY_MARKER_FILE), `${marker}\n`, { mode: 0o600 }),
        ).catch(() => {})
        if (await readWorktreeIdentityMarker(wtGitDir) === marker) {
          activeWtGitDir = wtGitDir
          activeRestoredMarker = marker
        }
      }
      this.saveRecord({
        ...(record ?? { ticketId: ticket.id, directory, generation: 0 }),
        state: 'present',
        generation: (record?.generation ?? 0) + 1,
        ...(ownership?.managedRepo ? { managedRepo: ownership.managedRepo } : {}),
        ...(ownership?.commonGitDir ? { commonGitDir: ownership.commonGitDir } : {}),
        ...(activeWtGitDir ? { activeWtGitDir, activeRestoredMarker } : {}),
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
    const opId = `restore-${randomUUID().slice(0, 12)}`
    const restoringGen = record.generation + 1

    const claimed: WorkspaceRecord = {
      ...record,
      state: 'restoring',
      generation: restoringGen,
      operationId: opId,
      operationPhase: 'restoring',
      brokenReason: undefined,
      lastError: undefined,
      updatedAt: now(),
    }
    this.saveRecord(claimed)
    return this.performRestoreBodyLocked(ticket, claimed, opId)
  }

  /** Runs the disk restore and verified finalization for a record already claimed in `state: 'restoring'`. */
  private async performRestoreBodyLocked(
    ticket: Ticket,
    record: WorkspaceRecord,
    opId: string,
  ): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    const plan = record.recoveryPlan
    if (!plan || plan.restoredAt) throw new SnapshotIntegrityError('Missing active recovery plan')
    const directory = ticket.execution?.directory ?? record.directory

    let barrierReleaseAttempted = false
    let expectedFingerprint: WorkspaceRecord['restoredFingerprint']
    try {
      // Mint the restored worktree fingerprint & unique identity marker atomically inside the SAME repo lock
      // that executes `restoreWorktree` so a replacement worktree can NEVER be issued a valid marker!
      expectedFingerprint = await this.withRepoLock(plan.commonGitDir, async () => {
        const { restoredManifest, restoredPreservedPaths } = await restoreWorktree({
          plan,
          directory,
          operationId: opId,
          ticketShortName: ticket.execution?.name,
          fetchOrigin: this.host.fetchOnRestore ?? true,
        })
        const effectiveManifest = plan.mode === 'fresh_main_plus_untracked'
          ? (restoredManifest ?? plan.untrackedManifest)
          : undefined
        if (plan.mode === 'fresh_main_plus_untracked') {
          if (!effectiveManifest) {
            throw new SnapshotIntegrityError('Missing verified untracked manifest after fresh_main_plus_untracked restore')
          }
          await verifyUntrackedManifestOnDisk(directory, effectiveManifest)
        }
        // Include `restoredPreservedPaths` (derived from `indexTree -> wipTree`) so legacy `b7ae5f1` plans without
        // `plan.preservedPaths` still verify newly ignored untracked files under legacy filtered Git semantics!
        const isLegacyFromSnapshotHead = plan.mode === 'from_snapshot_head' && plan.untrackedEncoding !== 'raw'
        const fingerprintPaths = [...new Set([
          ...(effectiveManifest?.map(e => e.path) ?? []),
          ...(plan.preservedPaths ?? []),
          ...(restoredPreservedPaths ?? []),
        ])]
        const fp = await fingerprintWorktree(
          directory,
          this.workRoot(),
          fingerprintPaths,
          isLegacyFromSnapshotHead ? { legacyGitAddAll: true } : undefined,
        )
        if (fp.commonGitDir !== plan.commonGitDir || fp.managedRepo !== plan.managedRepo) {
          throw new Error('Restored worktree repository identity does not match recovery plan')
        }
        if (plan.mode === 'from_snapshot_head') {
          if (plan.headSha && fp.headSha !== plan.headSha) throw new Error('Restored worktree HEAD does not match recovery plan')
          if (plan.indexTree && fp.indexTree !== plan.indexTree) throw new Error('Restored worktree index does not match recovery plan')
          if (plan.wipTree && fp.wipTree !== plan.wipTree) throw new Error('Restored worktree content does not match recovery plan')
        }
        const marker = randomUUID()
        await writeFile(join(fp.wtGitDir, WORKTREE_IDENTITY_MARKER_FILE), `${marker}\n`, { mode: 0o600 })
        return {
          ...fp,
          restoredMarker: marker,
          ...(effectiveManifest ? { restoredManifest: effectiveManifest } : {}),
          ...(restoredPreservedPaths?.length ? { restoredPreservedPaths } : {}),
        }
      })

      return await this.verifyAndFinalizeRestoreLocked({
        ticket,
        record,
        plan,
        directory,
        expectedFp: expectedFingerprint,
        opId,
        isRetry: false,
        onBeforeBarrierRelease: () => { barrierReleaseAttempted = true },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (barrierReleaseAttempted && expectedFingerprint) {
        // Directory IS verified & fingerprinted on disk; only Paseo barrier release failed (real barrier still held!).
        // KEEP active recoveryPlan & paseoBarrierOpId intact until retry verifies and releases cleanly!
        this.host.store.atomic(() => {
          const current = this.host.store.workspaces.get(ticket.id) ?? record
          const at = now()
          this.saveRecord({
            ...current,
            state: 'broken',
            operationId: undefined,
            operationPhase: undefined,
            restoredFingerprint: expectedFingerprint,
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

  /**
   * Shared verified finalization path for BOTH `performRestoreLocked()` and `restore()`'s `barrier_release_failed` retry.
   * Performs ALL async checks (`verifyDirectory`, `probeRestored`, full 6-field fingerprint + marker + `untrackedManifest` check)
   * BEFORE releasing the Paseo write barrier, then commits `state: 'present'` synchronously right after barrier release so
   * there is zero async failure window after barrier release and zero chance of downgrading a snapshot on a drifted/replaced tree.
   */
  private async verifyAndFinalizeRestoreLocked(params: {
    ticket: Ticket
    record: WorkspaceRecord
    plan: RecoveryPlan
    directory: string
    expectedFp: NonNullable<WorkspaceRecord['restoredFingerprint']>
    opId: string
    isRetry: boolean
    onBeforeBarrierRelease?: () => void
  }): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    const { ticket, record, plan, directory, expectedFp, opId, isRetry, onBeforeBarrierRelease } = params
    const effectiveManifest = plan.mode === 'fresh_main_plus_untracked'
      ? (expectedFp.restoredManifest ?? plan.untrackedManifest)
      : undefined
    // Pre-upgrade (`b7ae5f1`) `barrier_release_failed` records have no `restoredMarker` or `restoredManifest` and
    // computed `wipTree` without `forceAddPaths`; verify their 6-field fingerprint using legacy `git add -A` first,
    // then reconstruct expected untracked entries directly from `plan`'s frozen bundle (NEVER `liveFp.wipTree`),
    // verify every entry on disk, and verify the full force-staged `wipTree` matches `plan.wipTree` before minting a marker!
    const isLegacyFingerprint = isRetry && !expectedFp.restoredMarker && !expectedFp.restoredManifest
    const isLegacyFromSnapshotHead = plan.mode === 'from_snapshot_head' && plan.untrackedEncoding !== 'raw'
    const fingerprintPaths = isLegacyFingerprint
      ? undefined
      : [...new Set([
          ...(effectiveManifest?.map(e => e.path) ?? []),
          ...(plan.preservedPaths ?? []),
          ...(expectedFp.restoredPreservedPaths ?? []),
        ])]
    let legacyExpectedEntries: UntrackedEntry[] | undefined
    let legacyDerivedUntrackedPaths: string[] = []
    let finalMarker = expectedFp.restoredMarker
    const verifyMatchesExpected = async (mintMarkerIfMissing = false) => {
      await this.withRepoLock(plan.commonGitDir, async () => {
        let liveFp: WorkspaceRecord['restoredFingerprint']
        try {
          liveFp = await fingerprintWorktree(
            directory,
            this.workRoot(),
            fingerprintPaths,
            (isLegacyFingerprint || isLegacyFromSnapshotHead) ? { legacyGitAddAll: true } : undefined,
          )
        } catch (error) {
          const msg = `Restored directory failed ownership/worktree verification: ${error instanceof Error ? error.message : String(error)}`
          throw isRetry ? new WorkspaceConflictError(msg) : new Error(msg)
        }
        const liveMarker = expectedFp.restoredMarker ? await readWorktreeIdentityMarker(liveFp.wtGitDir) : undefined
        if (plan.mode === 'fresh_main_plus_untracked') {
          if (!effectiveManifest) {
            const msg = 'Missing verified untracked manifest for fresh_main_plus_untracked restore'
            throw isRetry ? new WorkspaceConflictError(msg) : new SnapshotIntegrityError(msg)
          }
          try {
            await verifyUntrackedManifestOnDisk(directory, effectiveManifest)
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            throw isRetry ? new WorkspaceConflictError(msg) : error
          }
        }
        if (
          liveFp.managedRepo !== expectedFp.managedRepo
          || liveFp.commonGitDir !== expectedFp.commonGitDir
          || liveFp.wtGitDir !== expectedFp.wtGitDir
          || liveFp.headSha !== expectedFp.headSha
          || liveFp.indexTree !== expectedFp.indexTree
          || liveFp.wipTree !== expectedFp.wipTree
          || (expectedFp.restoredMarker && liveMarker !== expectedFp.restoredMarker)
        ) {
          const msg = 'Restored worktree drifted or was replaced during post-restore verification; preserving recovery snapshot'
          throw isRetry ? new WorkspaceConflictError(msg) : new Error(msg)
        }
        if (isLegacyFingerprint && plan.mode === 'from_snapshot_head') {
          if ((plan.headSha && liveFp.headSha !== plan.headSha) || (plan.indexTree && liveFp.indexTree !== plan.indexTree)) {
            throw new WorkspaceConflictError('Restored worktree HEAD/index does not match recovery plan; preserving recovery snapshot')
          }
          try {
            legacyExpectedEntries ??= await deriveExpectedUntrackedEntriesFromPlan(plan)
            const expectedPaths = legacyExpectedEntries.map(e => e.path)
            await verifyUntrackedManifestOnDisk(directory, legacyExpectedEntries, { filtered: plan.untrackedEncoding !== 'raw' })
            const fullLiveFp = await fingerprintWorktree(
              directory,
              this.workRoot(),
              expectedPaths,
              plan.untrackedEncoding !== 'raw' ? { legacyGitAddAll: true } : undefined,
            )
            if (plan.wipTree && fullLiveFp.wipTree !== plan.wipTree) {
              throw new Error('Restored worktree content does not match recovery plan wipTree')
            }
            legacyDerivedUntrackedPaths = expectedPaths
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            throw new WorkspaceConflictError(`Legacy snapshot verification failed (preserving recovery snapshot): ${msg}`)
          }
        }
        if (mintMarkerIfMissing && !finalMarker) {
          const marker = randomUUID()
          await writeFile(join(liveFp.wtGitDir, WORKTREE_IDENTITY_MARKER_FILE), `${marker}\n`, { mode: 0o600 })
          finalMarker = marker
        }
      })
    }

    if (isRetry) {
      await verifyMatchesExpected(false)
    }
    await this.host.verifyDirectory(directory)
    const initialPreservedPaths = [...new Set([
      ...(effectiveManifest?.map(e => e.path) ?? []),
      ...(plan.preservedPaths ?? []),
      ...(expectedFp.restoredPreservedPaths ?? []),
      ...legacyDerivedUntrackedPaths,
    ])]
    const { branch, probe } = await this.probeRestored(ticket.id, directory, record.lastProbe, initialPreservedPaths)
    // Final full identity + content + manifest check AFTER `verifyDirectory` and `probeRestored`, RIGHT BEFORE releasing barrier!
    // For legacy `b7ae5f1` retries without a marker, atomically mint the migrated marker inside this same repo lock!
    await verifyMatchesExpected(true)
    const persistedPreservedPaths = [...new Set([
      ...(effectiveManifest?.map(e => e.path) ?? []),
      ...(plan.preservedPaths ?? []),
      ...(expectedFp.restoredPreservedPaths ?? []),
      ...legacyDerivedUntrackedPaths,
    ])]

    onBeforeBarrierRelease?.()
    if (record.paseoBarrierOpId) {
      await this.releasePaseoBarrier(ticket.id, record.paseoBarrierOpId, false)
    }

    // Synchronous atomic commit immediately after barrier release (zero async window after barrier is lifted).
    const at = now()
    const finalizedProbe = probe
      ? {
          ...probe,
          ...(probe.paseo ? { paseo: { ...probe.paseo, writeBarrier: undefined } } : {}),
          probedAt: at,
        }
      : undefined
    let finalGen = record.generation + 1
    this.host.store.atomic(() => {
      const current = this.host.store.workspaces.get(ticket.id) ?? record
      finalGen = current.generation + 1
      const snapshots = [...(current.snapshots ?? [])]
      const isLegacyPlan = plan.untrackedEncoding !== 'raw'
      const archivedPlan = historyFromPlan(plan, {
        isUniqueCopy: (isLegacyFingerprint || isLegacyPlan) ? plan.isUniqueCopy : false,
        restoredWtGitDir: expectedFp.wtGitDir,
        ...(finalMarker ? { restoredMarker: finalMarker } : {}),
      })
      if (archivedPlan && !snapshots.some(s => s.generation === archivedPlan.generation)) snapshots.push(archivedPlan)
      const ownedBranch = branch && isTicketOwnedBranch(branch, directory, ticket.execution?.name) ? branch : current.ownedBranch
      this.saveRecord({
        ...current,
        state: 'present',
        generation: finalGen,
        operationId: undefined,
        operationPhase: undefined,
        paseoBarrierOpId: undefined,
        restoredFingerprint: undefined,
        activeWtGitDir: expectedFp.wtGitDir,
        ...(finalMarker ? { activeRestoredMarker: finalMarker } : {}),
        preservedUntrackedPaths: persistedPreservedPaths.length ? persistedPreservedPaths : undefined,
        recoveryPlan: undefined,
        snapshots,
        ...(ownedBranch ? { ownedBranch } : {}),
        brokenReason: undefined,
        lastError: undefined,
        lastProbe: finalizedProbe ?? (current.lastProbe ? { ...current.lastProbe, exists: true, branch, probedAt: at } : undefined),
        updatedAt: at,
      })
    })
    try {
      this.host.onWorkspaceRestored?.(ticket.id)
    } catch {
      // `state: 'present'` is already committed and barrier released; isolate post-commit notification failures
      // so the restored workspace is never reverted to an unretryable `broken` state.
    }
    return { operationId: opId, state: 'present', generation: finalGen }
  }

  /** Refreshes live disk/Git/Paseo stats for a just-restored worktree without failing completion on transient probe errors. */
  private async probeRestored(
    ticketId: string,
    directory: string,
    fallback: WorkspaceProbe | undefined,
    preservedUntrackedPaths?: string[],
  ): Promise<{ branch: string | null; probe: WorkspaceProbe | undefined }> {
    const [inspected, paseo] = await Promise.all([
      inspectWorktree(directory, this.workRoot(), this.maxSnapshotBytes(), preservedUntrackedPaths).catch(() => undefined),
      this.observePaseo(ticketId),
    ])
    if (inspected) {
      return { branch: inspected.probe.branch ?? null, probe: { ...inspected.probe, paseo } }
    }
    const branch = await readWorktreeBranch(directory).catch(() => null)
    const at = now()
    return { branch, probe: fallback ? { ...fallback, exists: true, branch, paseo, probedAt: at } : undefined }
  }

  private activeOrLatestRefreshOp(): WorkspaceRefreshOperation | undefined {
    if (this.globalRefreshOp?.status === 'running') return this.globalRefreshOp
    for (const op of this.ticketRefreshOps.values()) {
      if (op.status === 'running') return op
    }
    return this.latestRefreshOp
  }

  private refreshOpForTicket(ticketId: string): WorkspaceRefreshOperation | undefined {
    const scoped = this.ticketRefreshOps.get(ticketId)
    const global = this.globalRefreshOp
    if (scoped?.status === 'running') return scoped
    if (global?.status === 'running') return global
    if (scoped && global) return scoped.startedAt >= global.startedAt ? scoped : global
    return scoped ?? global
  }

  private async probeTicketSafe(ticket: Ticket): Promise<string | undefined> {
    try {
      await this.probeTicket(ticket)
      return undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const at = now()
      this.host.store.atomic(() => {
        const latest = this.host.store.workspaces.get(ticket.id)
        if (latest?.state === 'reclaiming' || latest?.state === 'restoring') return
        const directory = ticket.execution?.directory ?? latest?.directory ?? ''
        const exists = directory ? probePathPresenceSync(directory) === 'exists' : false
        this.saveRecord({
          ...(latest ?? { ticketId: ticket.id, directory, generation: 0 }),
          state: deriveObservedState(latest?.state, exists),
          ...(!liveTicket(ticket) && !latest?.endedObservedAt ? { endedObservedAt: at } : {}),
          lastProbe: {
            ...(latest?.lastProbe ?? { probedAt: at, exists, directoryBytes: 0, ownershipOk: false, blockers: [] }),
            probedAt: at,
            exists,
            ownershipOk: false,
            blockers: [...new Set([...(latest?.lastProbe?.blockers ?? []), 'probe_failed'])],
          },
          lastError: latest?.lastError ?? `Probe failed: ${message}`,
          updatedAt: at,
        })
      })
      return message
    }
  }

  /** Starts a non-blocking global or single-ticket refresh and immediately returns the active operation snapshot. */
  startRefresh(ticketId?: string): WorkspaceRefreshOperation {
    if (this.stopping) throw new WorkspaceConflictError('Workspace manager is stopping')
    if (ticketId !== undefined) {
      if (!this.host.store.tickets.get(ticketId)) throw new WorkspaceNotFoundError('Ticket not found')
      const existingOp = this.ticketRefreshOps.get(ticketId)
      if (this.ticketRefreshInFlight.has(ticketId) && existingOp?.status === 'running') {
        return cloneRefreshOp(existingOp)
      }
      const op: WorkspaceRefreshOperation = {
        operationId: `refresh-${randomUUID().slice(0, 12)}`,
        status: 'running',
        ticketId,
        startedAt: now(),
      }
      this.ticketRefreshOps.set(ticketId, op)
      this.latestRefreshOp = op
      const work = this.runRefresh([ticketId], op)
      this.ticketRefreshInFlight.set(ticketId, work)
      const tracked = work.then(() => {}, () => {}).finally(() => {
        if (this.ticketRefreshInFlight.get(ticketId) === work) this.ticketRefreshInFlight.delete(ticketId)
        this.activeOps.delete(tracked)
      })
      this.activeOps.add(tracked)
      return cloneRefreshOp(op)
    }

    if (this.refreshing && this.globalRefreshOp?.status === 'running') {
      return cloneRefreshOp(this.globalRefreshOp)
    }
    const op: WorkspaceRefreshOperation = {
      operationId: `refresh-${randomUUID().slice(0, 12)}`,
      status: 'running',
      startedAt: now(),
    }
    this.globalRefreshOp = op
    this.latestRefreshOp = op
    void this.runRefresh(undefined, op).catch(() => {})
    return cloneRefreshOp(op)
  }

  /** Probes one or all ticket directories with bounded concurrency (max 3) and caches observations in SQLite. */
  async refresh(ticketIds?: string[]): Promise<WorkspacesView> {
    if (!ticketIds && this.refreshing) return this.refreshing
    if (ticketIds && ticketIds.length === 1) {
      const existing = this.ticketRefreshInFlight.get(ticketIds[0]!)
      if (existing) return existing
    }
    const op: WorkspaceRefreshOperation | undefined = !ticketIds
      ? { operationId: `refresh-${randomUUID().slice(0, 12)}`, status: 'running', startedAt: now() }
      : ticketIds.length === 1
        ? { operationId: `refresh-${randomUUID().slice(0, 12)}`, status: 'running', ticketId: ticketIds[0]!, startedAt: now() }
        : undefined
    if (op) {
      if (op.ticketId) this.ticketRefreshOps.set(op.ticketId, op)
      else this.globalRefreshOp = op
      this.latestRefreshOp = op
    }
    const work = this.runRefresh(ticketIds, op)
    if (ticketIds && ticketIds.length === 1) {
      const id = ticketIds[0]!
      this.ticketRefreshInFlight.set(id, work)
      const tracked = work.then(() => {}, () => {}).finally(() => {
        if (this.ticketRefreshInFlight.get(id) === work) this.ticketRefreshInFlight.delete(id)
        this.activeOps.delete(tracked)
      })
      this.activeOps.add(tracked)
    }
    return work
  }

  private runRefresh(ticketIds: string[] | undefined, op: WorkspaceRefreshOperation | undefined): Promise<WorkspacesView> {
    let settled = false
    let work!: Promise<WorkspacesView>
    work = (async () => {
      try {
        const tickets = ticketIds
          ? ticketIds.flatMap(id => this.host.store.tickets.get(id) ?? [])
          : this.host.store.tickets.list()
        const queue = tickets.filter(t => !!t.execution?.directory)
        const failures: string[] = []
        const worker = async () => {
          while (queue.length) {
            const ticket = queue.shift()!
            const failed = await this.probeTicketSafe(ticket)
            if (failed) failures.push(failed)
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, queue.length || 1) }, worker))
        if (op) {
          if (failures.length > 0) {
            op.status = 'failed'
            op.error = failures.length === 1 ? failures[0]! : `${failures.length} workspace probes failed (first: ${failures[0]!})`
          } else {
            op.status = 'completed'
          }
          op.finishedAt = now()
        }
        return this.list()
      } catch (error) {
        if (op) {
          op.status = 'failed'
          op.error = error instanceof Error ? error.message : String(error)
          op.finishedAt = now()
        }
        throw error
      } finally {
        settled = true
        if (!ticketIds && this.refreshing === work) this.refreshing = undefined
      }
    })()
    if (!ticketIds && !settled) this.refreshing = work
    return work
  }

  private async probeTicket(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory
    if (!directory) return
    await this.withTicketLock(ticket.id, async () => {
      const current = this.host.store.workspaces.get(ticket.id)
      if (current?.state === 'reclaiming' || current?.state === 'restoring') return
      const inspected = await inspectWorktree(directory, this.workRoot(), this.maxSnapshotBytes(), current?.preservedUntrackedPaths)
      const identityBlocker = await verifyKnownWorktreeIdentity(current, inspected.ownership)
      const paseo = await this.observePaseo(ticket.id)
      const at = now()
      this.host.store.atomic(() => {
        const latest = this.host.store.workspaces.get(ticket.id)
        if (latest?.state === 'reclaiming' || latest?.state === 'restoring') return
        const blockers = [...inspected.probe.blockers]
        if (identityBlocker) blockers.push(identityBlocker)
        const state = deriveObservedState(latest?.state, inspected.probe.exists)
        if (state === 'reclaimed' && inspected.probe.exists) blockers.push('unexpected_directory_at_reclaimed_path')
        const probe = { ...inspected.probe, blockers: [...new Set(blockers)], paseo }
        const ownedBranch = !identityBlocker && state === 'present' && probe.ownershipOk && probe.branch && isTicketOwnedBranch(probe.branch, directory, ticket.execution?.name)
          ? probe.branch : latest?.ownedBranch
        this.saveRecord({
          ...(latest ?? { ticketId: ticket.id, directory, generation: 0 }),
          state,
          ...(!identityBlocker && probe.managedRepo ? { managedRepo: probe.managedRepo } : {}),
          ...(!identityBlocker && probe.commonGitDir ? { commonGitDir: probe.commonGitDir } : {}),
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
    const executor = this.host.store.settings().executor
    const autoReclaimMode = executor.worktreeAutoReclaim ?? 'off'
    const items = this.host.store.tickets.list()
      .filter(ticket => !!ticket.execution?.directory)
      .map(ticket => {
        const record = this.host.store.workspaces.get(ticket.id)
        return this.viewOf(ticket, record, executor, this.effectiveProbe(ticket.id, record))
      })

    let presentWorktrees = 0, reclaimedWorktrees = 0, totalWorktreeBytes = 0, totalSnapshots = 0, totalSnapshotBytes = 0, autoReclaimCandidates = 0
    let lastProbedAt: string | undefined
    for (const item of items) {
      if (item.state === 'present' || item.directoryExists) { presentWorktrees++; totalWorktreeBytes += item.directoryBytes }
      if (item.state === 'reclaimed') reclaimedWorktrees++
      if (item.autoReclaimCandidate) autoReclaimCandidates++
      if (item.snapshotBytes > 0) { totalSnapshots++; totalSnapshotBytes += item.snapshotBytes }
      for (const old of item.redundantSnapshots) { totalSnapshots++; totalSnapshotBytes += old.bundleBytes }
      if (item.probedAt && (!lastProbedAt || item.probedAt > lastProbedAt)) lastProbedAt = item.probedAt
    }
    const refreshOp = this.activeOrLatestRefreshOp()
    const operations = this.batchOp || refreshOp || this.globalRefreshOp
      ? {
          ...(this.batchOp ? { batch: cloneBatchOp(this.batchOp) } : {}),
          ...(refreshOp ? { refresh: cloneRefreshOp(refreshOp) } : {}),
          ...(this.globalRefreshOp ? { globalRefresh: cloneRefreshOp(this.globalRefreshOp) } : {}),
        }
      : undefined
    return {
      capabilities: WORKSPACE_CAPABILITIES,
      summary: {
        totalTickets: items.length,
        presentWorktrees,
        reclaimedWorktrees,
        totalWorktreeBytes,
        totalSnapshots,
        totalSnapshotBytes,
        autoReclaimMode,
        autoReclaimCandidates,
        ...(this.lastAutoSweepAt ? { lastAutoSweepAt: this.lastAutoSweepAt } : {}),
        ...(lastProbedAt ? { lastProbedAt } : {}),
        display: { autoReclaimMode: WORKSPACE_AUTO_MODE_LABELS[autoReclaimMode] },
      },
      ...(operations ? { operations } : {}),
      items,
    }
  }

  /** Fast cached workspace view for one ticket (embedded in `GET tickets/:id`). */
  item(ticketId: string): WorkspaceItemView | undefined {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket?.execution?.directory) return undefined
    const record = this.host.store.workspaces.get(ticketId)
    return {
      ...this.viewOf(ticket, record, this.host.store.settings().executor, this.effectiveProbe(ticketId, record)),
      capabilities: WORKSPACE_CAPABILITIES,
    }
  }

  private viewOf(
    ticket: Ticket,
    record: WorkspaceRecord | undefined,
    executor: ReturnType<Store['settings']>['executor'],
    probeOverride?: WorkspaceProbe,
  ): WorkspaceItemView {
    const directory = ticket.execution?.directory ?? record?.directory ?? ''
    const probe = probeOverride ?? record?.lastProbe
    const directoryExists = probe ? probe.exists : existsSync(directory)
    const state: WorkspaceState = deriveObservedState(record?.state, directoryExists)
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
    const canResetPaseoBinding = Boolean(
      probe?.paseo?.bound
      && (probe.paseo.agentMissing || probe.paseo.launchUncertain)
      && !paseoRunning
      && !probe.paseo.writeBarrier
      && !record?.paseoBarrierOpId
      && state !== 'reclaiming'
      && state !== 'restoring',
    )
    const autoMode = executor.worktreeAutoReclaim ?? 'off'
    const retentionDays = executor.worktreeRetentionDays ?? 7
    const lastActivityAt = ticketLastActivityAt(ticket) ?? ticket.updatedAt
    const autoReclaimCandidate = autoMode !== 'off'
      && canReclaim
      && Boolean(probe)
      && isRetentionElapsed(lastActivityAt, retentionDays, this.currentMs())

    const uniqueBlockers = [...new Set(blockers)]
    const lastOp = this.ticketOps.get(ticket.id)
    const ticketRefresh = this.refreshOpForTicket(ticket.id)
    return {
      ticketId: ticket.id,
      ticketTitle: ticket.title,
      ticketOpen: open,
      createdAt: ticket.createdAt,
      updatedAt: lastActivityAt,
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
      blockers: uniqueBlockers,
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
      ...(autoReclaimCandidate ? { autoReclaimCandidate: true } : {}),
      ...(lastOp ? { lastOperation: { ...lastOp } } : {}),
      ...(ticketRefresh ? { refresh: cloneRefreshOp(ticketRefresh) } : {}),
      display: buildWorkspaceItemDisplay(state, plan?.mode, probe?.paseo, uniqueBlockers),
      actions: {
        reclaim: canReclaim,
        restore: canRestore,
        ...(canResetPaseoBinding ? { resetPaseoBinding: true } : {}),
      },
    }
  }

  private autoPolicyAllowsWorktree(ticket: Ticket | undefined): boolean {
    if (this.stopping || !ticket || liveTicket(ticket)) return false
    const settings = this.host.store.settings()
    if (settings.paused || settings.executor.worktreeAutoReclaim !== 'auto') return false
    return isRetentionElapsed(ticketLastActivityAt(ticket), settings.executor.worktreeRetentionDays ?? 7, this.currentMs())
  }

  private revertPreBarrier(
    ticketId: string,
    operationId: string,
    previousState: WorkspaceState,
    previousPaseoBarrierOpId: string | undefined,
    error: string,
  ): void {
    this.host.store.atomic(() => {
      const latest = this.host.store.workspaces.get(ticketId)
      if (!latest || latest.operationId !== operationId) return
      this.saveRecord({
        ...latest,
        state: previousState,
        generation: latest.generation + 1,
        operationId: undefined,
        operationPhase: undefined,
        paseoBarrierOpId: previousPaseoBarrierOpId,
        brokenReason: undefined,
        lastError: error,
        updatedAt: now(),
      })
    })
  }

  /**
   * Starts a non-blocking single-ticket reclaim: synchronously verifies fast preconditions and claims `state: 'reclaiming'`
   * under the per-ticket lock, returning `<1s` while the snapshot/archive/delete lifecycle runs in the background.
   */
  startReclaim(ticketId: string, expectedGeneration: number): { operationId: string; state: WorkspaceState; generation: number } {
    if (this.stopping) throw new WorkspaceConflictError('Workspace manager is stopping')
    if (this.ticketLocks.has(ticketId)) {
      throw new WorkspaceConflictError('Another workspace operation is already in progress for this ticket')
    }
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) throw new WorkspaceNotFoundError('Ticket not found')
    if (liveTicket(ticket)) throw new WorkspaceBadRequestError('Cannot reclaim workspace of an open ticket')
    const directory = ticket.execution?.directory
    if (!directory) throw new WorkspaceBadRequestError('Ticket has no execution directory')
    const presence = probePathPresenceSync(directory)
    if (presence === 'missing') throw new WorkspaceBadRequestError('Workspace directory does not exist on disk')
    if (presence === 'unreadable') throw new WorkspaceBadRequestError('Workspace directory is unreadable')

    const operationId = `reclaim-${randomUUID().slice(0, 12)}`
    const startedAt = now()
    let claimedGen = 0
    let previousState: WorkspaceState = 'present'
    let previousPaseoBarrierOpId: string | undefined
    let preRecord: WorkspaceRecord | undefined
    this.host.store.atomic(() => {
      const existing = this.host.store.workspaces.get(ticketId)
      const currentGen = existing?.generation ?? 0
      if (currentGen !== expectedGeneration) {
        throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${currentGen}`)
      }
      if (existing && existing.state !== 'present' && existing.state !== 'absent') {
        throw new WorkspaceConflictError(`Workspace is in state '${existing.state}', not 'present'`)
      }
      preRecord = existing
      previousState = existing?.state ?? 'present'
      previousPaseoBarrierOpId = existing?.paseoBarrierOpId
      claimedGen = currentGen + 1
      this.saveRecord({
        ...(existing ?? { ticketId, directory, generation: 0 }),
        state: 'reclaiming',
        generation: claimedGen,
        operationId,
        operationPhase: 'preparing',
        paseoBarrierOpId: operationId,
        brokenReason: undefined,
        lastError: undefined,
        endedObservedAt: existing?.endedObservedAt ?? startedAt,
        updatedAt: startedAt,
      })
    })

    const op: WorkspaceTicketOperation = { operationId, kind: 'reclaim', status: 'running', startedAt }
    this.ticketOps.set(ticketId, op)

    const work = this.withTicketLock(ticketId, async () => {
      let enteredBody = false
      try {
        if (this.stopping) {
          this.revertPreBarrier(ticketId, operationId, previousState, previousPaseoBarrierOpId, 'Workspace manager is stopping')
          op.status = 'failed'
          op.error = 'Workspace manager is stopping'
          op.finishedAt = now()
          return
        }
        const preOwnership = await verifyWorktreeOwnership(directory, this.workRoot())
        if (!preOwnership.ok) {
          const msg = `Worktree failed ownership verification: ${preOwnership.blockers.join(', ') || 'unknown'}`
          this.revertPreBarrier(ticketId, operationId, previousState, previousPaseoBarrierOpId, msg)
          op.status = 'failed'
          op.error = msg
          op.finishedAt = now()
          return
        }
        const preIdentityBlocker = await verifyKnownWorktreeIdentity(preRecord, preOwnership)
        if (preIdentityBlocker) {
          const msg = "Worktree identity mismatch: directory at ticket path no longer matches this ticket's recorded worktree"
          this.revertPreBarrier(ticketId, operationId, previousState, previousPaseoBarrierOpId, msg)
          op.status = 'failed'
          op.error = msg
          op.finishedAt = now()
          return
        }
        enteredBody = true
        const outcome = await this.executeReclaimBodyLocked(ticketId, directory, operationId, claimedGen)
        if (outcome.state === 'reclaimed') {
          op.status = 'completed'
        } else {
          op.status = 'failed'
          op.error = `Reclaim reverted to state '${outcome.state}'`
        }
        op.finishedAt = now()
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (!enteredBody) {
          this.revertPreBarrier(ticketId, operationId, previousState, previousPaseoBarrierOpId, msg)
        }
        op.status = 'failed'
        op.error = msg
        op.finishedAt = now()
      }
    })
    void work.catch(() => {})
    return { operationId, state: 'reclaiming', generation: claimedGen }
  }

  /**
   * Single-ticket manual or automatic reclaim executed directly inside the per-ticket lock until completion.
   * Quiesces DSH writers -> sets Paseo write barrier & archives -> snapshots frozen dual trees -> commits `delete_approved`
   * -> runs atomic verify-and-remove -> releases barrier.
   */
  async reclaim(
    ticketId: string,
    expectedGeneration: number,
    options?: { autoPolicy?: boolean; retentionCutoffMs?: number },
  ): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    return this.withTicketLock(ticketId, async () => {
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket) throw new WorkspaceNotFoundError('Ticket not found')
      if (liveTicket(ticket)) throw new WorkspaceBadRequestError('Cannot reclaim workspace of an open ticket')
      if (options?.autoPolicy && !this.autoPolicyAllowsWorktree(ticket)) {
        throw new WorkspaceConflictError('Auto-reclaim policy or retention window no longer allows reclaiming this ticket')
      }
      if (options?.retentionCutoffMs !== undefined && !isAtOrBeforeCutoff(ticketLastActivityAt(ticket), options.retentionCutoffMs)) {
        throw new WorkspaceConflictError('retention_window_not_elapsed')
      }
      const directory = ticket.execution?.directory
      if (!directory) throw new WorkspaceBadRequestError('Ticket has no execution directory')
      if (!await pathExistsStrict(directory)) throw new WorkspaceBadRequestError('Workspace directory does not exist on disk')

      const preRecord = this.host.store.workspaces.get(ticketId)
      const preOwnership = await verifyWorktreeOwnership(directory, this.workRoot())
      const preIdentityBlocker = await verifyKnownWorktreeIdentity(preRecord, preOwnership)
      if (preIdentityBlocker) {
        throw new WorkspaceConflictError("Worktree identity mismatch: directory at ticket path no longer matches this ticket's recorded worktree")
      }

      const operationId = `reclaim-${randomUUID().slice(0, 12)}`
      const startedAt = now()
      let claimedGen = 0
      this.host.store.atomic(() => {
        const existing = this.host.store.workspaces.get(ticketId)
        const currentGen = existing?.generation ?? 0
        if (currentGen !== expectedGeneration) {
          throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${currentGen}`)
        }
        if (existing && existing.state !== 'present' && existing.state !== 'absent') {
          throw new WorkspaceConflictError(`Workspace is in state '${existing.state}', not 'present'`)
        }
        claimedGen = currentGen + 1
        this.saveRecord({
          ...(existing ?? { ticketId, directory, generation: 0 }),
          state: 'reclaiming',
          generation: claimedGen,
          operationId,
          operationPhase: 'preparing',
          paseoBarrierOpId: operationId,
          brokenReason: undefined,
          lastError: undefined,
          endedObservedAt: existing?.endedObservedAt ?? startedAt,
          updatedAt: startedAt,
        })
      })

      const op: WorkspaceTicketOperation = { operationId, kind: 'reclaim', status: 'running', startedAt }
      this.ticketOps.set(ticketId, op)
      try {
        const outcome = await this.executeReclaimBodyLocked(ticketId, directory, operationId, claimedGen, options)
        op.status = outcome.state === 'reclaimed' ? 'completed' : 'failed'
        if (outcome.state !== 'reclaimed') op.error = `Reclaim reverted to state '${outcome.state}'`
        op.finishedAt = now()
        return outcome
      } catch (error) {
        op.status = 'failed'
        op.error = error instanceof Error ? error.message : String(error)
        op.finishedAt = now()
        throw error
      }
    })
  }

  /** Shared Step 1-4 reclaim execution inside an already-held per-ticket lock after `state: 'reclaiming'` is committed. */
  private async executeReclaimBodyLocked(
    ticketId: string,
    directory: string,
    operationId: string,
    claimedGen: number,
    options?: { autoPolicy?: boolean; retentionCutoffMs?: number },
  ): Promise<{ operationId: string; state: WorkspaceState; generation: number }> {
    let deleteApproved = false
    let barrierAttempted = false
    try {
      // Step 1: Quiesce all DSH writers + set Paseo barrier & archive BEFORE snapshotting.
      await this.host.quiesceTicket(ticketId, 'workspace reclaim')
      barrierAttempted = true
      try {
        await this.archivePaseo(ticketId, operationId, options?.autoPolicy ? { refuseRunning: true } : undefined)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (options?.autoPolicy && /Refusing auto-reclaim archive/i.test(message)) {
          throw new WorkspaceConflictError(message)
        }
        throw error
      }
      await this.host.quiesceTicket(ticketId, 'workspace reclaim recheck')

      // Step 2: Re-check Ticket still ended (and live auto-policy / retention cutoff / claimed generation), verify ownership + known worktree identity, and capture immutable frozen dual-tree snapshot.
      const freshTicket = this.host.store.tickets.get(ticketId)
      const step2Record = this.host.store.workspaces.get(ticketId)
      if (
        !freshTicket
        || !step2Record
        || step2Record.operationId !== operationId
        || step2Record.generation !== claimedGen
        || liveTicket(freshTicket)
        || (options?.autoPolicy && !this.autoPolicyAllowsWorktree(freshTicket))
        || (options?.retentionCutoffMs !== undefined && !isAtOrBeforeCutoff(ticketLastActivityAt(freshTicket), options.retentionCutoffMs))
      ) {
        await this.releasePaseoBarrier(ticketId, operationId)
        barrierAttempted = false
        await this.revertPreApproval(ticketId, undefined, false, { operationId })
        const latest = this.host.store.workspaces.get(ticketId)
        return { operationId, state: latest?.state ?? 'present', generation: latest?.generation ?? claimedGen }
      }
      const preCheck = await verifyWorktreeOwnership(directory, this.workRoot())
      if (!preCheck.ok || !preCheck.commonGitDir) {
        throw new WorkspaceBadRequestError(`Worktree failed ownership verification: ${preCheck.blockers.join(', ') || 'unknown'}`)
      }
      const step2IdentityBlocker = await verifyKnownWorktreeIdentity(this.host.store.workspaces.get(ticketId), preCheck)
      if (step2IdentityBlocker) {
        throw new WorkspaceConflictError("Worktree identity mismatch: directory at ticket path no longer matches this ticket's recorded worktree")
      }
      const { plan, inspected } = await this.withRepoLock(preCheck.commonGitDir, async () => {
        const lockedOwnership = await verifyWorktreeOwnership(directory, this.workRoot())
        if (!lockedOwnership.ok || lockedOwnership.commonGitDir !== preCheck.commonGitDir) {
          throw new WorkspaceBadRequestError(`Worktree failed ownership verification under repo lock: ${lockedOwnership.blockers.join(', ') || 'repository_changed'}`)
        }
        const latestRec = this.host.store.workspaces.get(ticketId)
        const lockedIdentityBlocker = await verifyKnownWorktreeIdentity(latestRec, lockedOwnership)
        if (lockedIdentityBlocker) {
          throw new WorkspaceConflictError("Worktree identity mismatch: directory at ticket path no longer matches this ticket's recorded worktree")
        }
        return createWorktreeSnapshot({
          ticketId,
          generation: claimedGen,
          operationId,
          directory,
          workRoot: this.workRoot(),
          snapshotsRoot: this.snapshotsRoot(),
          endedOutcome: freshTicket.ended?.outcome,
          endedAssignmentId: latestAssignment(freshTicket)?.id,
          maxSnapshotBytes: this.maxSnapshotBytes(),
          preservedUntrackedPaths: latestRec?.preservedUntrackedPaths,
        })
      })

      // Step 3: Point-of-no-return transaction — re-read Ticket & verify quiescence before committing `delete_approved`.
      await this.host.quiesceTicket(ticketId, 'workspace reclaim approval')
      let approvedRecord: WorkspaceRecord | undefined
      const approved = this.host.store.atomic(() => {
        const latestTicket = this.host.store.tickets.get(ticketId)
        const latestRecord = this.host.store.workspaces.get(ticketId)
        if (
          !latestTicket
          || !latestRecord
          || latestRecord.operationId !== operationId
          || latestRecord.generation !== claimedGen
          || liveTicket(latestTicket)
        ) {
          return false
        }
        if (options?.autoPolicy && !this.autoPolicyAllowsWorktree(latestTicket)) {
          return false
        }
        if (options?.retentionCutoffMs !== undefined && !isAtOrBeforeCutoff(ticketLastActivityAt(latestTicket), options.retentionCutoffMs)) {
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
        this.saveRecord(approvedRecord)
        return true
      })

      if (!approved || !approvedRecord) {
        // Ticket woke, updated, or generation changed before approval: NEVER auto-delete a published candidate bundle
        // and NEVER overwrite a newer generation record; clean staging, release barrier, and revert only our own claim.
        await cleanupStagingSnapshot(this.snapshotsRoot(), ticketId, operationId)
        await this.releasePaseoBarrier(ticketId, operationId)
        barrierAttempted = false
        await this.revertPreApproval(ticketId, undefined, false, { operationId })
        const latest = this.host.store.workspaces.get(ticketId)
        return { operationId, state: latest?.state ?? 'present', generation: latest?.generation ?? claimedGen }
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
        const revertError = !barrierNote && options?.autoPolicy && error instanceof WorkspaceConflictError ? undefined : msg
        await this.revertPreApproval(ticketId, revertError, Boolean(barrierNote), { operationId })
      }
      throw error
    }
  }

  private async revertPreApproval(
    ticketId: string,
    error: string | undefined,
    forceBroken = false,
    expected?: { operationId: string },
  ): Promise<void> {
    const existing = this.host.store.workspaces.get(ticketId)
    if (!existing) return
    if (expected && existing.operationId !== expected.operationId) return
    const ownership = await verifyWorktreeOwnership(existing.directory, this.workRoot()).catch(() => ({ ok: false, exists: false }))
    this.host.store.atomic(() => {
      const latest = this.host.store.workspaces.get(ticketId)
      if (!latest) return
      if (expected && latest.operationId !== expected.operationId) return
      const validPresent = ownership.ok && !forceBroken
      this.saveRecord({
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

  /**
   * Starts a non-blocking single-ticket restore: synchronously validates preconditions and claims `state: 'restoring'`
   * under the per-ticket lock, returning `<1s` while rehydration and verification run in the background.
   */
  startRestore(ticketId: string, expectedGeneration: number): { operationId: string; state: WorkspaceState; generation: number } {
    if (this.stopping) throw new WorkspaceConflictError('Workspace manager is stopping')
    if (this.ticketLocks.has(ticketId)) {
      throw new WorkspaceConflictError('Another workspace operation is already in progress for this ticket')
    }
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
    const isBarrierRetry = existing.state === 'broken'
      && existing.brokenReason === 'barrier_release_failed'
      && Boolean(existing.paseoBarrierOpId && existing.restoredFingerprint && existing.recoveryPlan)

    if (!isBarrierRetry) {
      const presence = probePathPresenceSync(directory)
      if (presence === 'exists') {
        throw new WorkspaceConflictError(`Target worktree directory already exists on disk: ${directory}`)
      }
      if (presence === 'unreadable') {
        throw new WorkspaceBadRequestError(`Target worktree path is unreadable: ${directory}`)
      }
    }

    const opId = `${isBarrierRetry ? 'release' : 'restore'}-${randomUUID().slice(0, 12)}`
    const startedAt = now()
    let claimedRecord!: WorkspaceRecord
    this.host.store.atomic(() => {
      const latest = this.host.store.workspaces.get(ticketId)
      if (!latest || latest.generation !== expectedGeneration || !canRestoreRecord(latest)) {
        throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${latest?.generation ?? 0}`)
      }
      claimedRecord = {
        ...latest,
        state: 'restoring',
        generation: latest.generation + 1,
        operationId: opId,
        operationPhase: 'restoring',
        brokenReason: undefined,
        lastError: undefined,
        updatedAt: startedAt,
      }
      this.saveRecord(claimedRecord)
    })

    const op: WorkspaceTicketOperation = { operationId: opId, kind: 'restore', status: 'running', startedAt }
    this.ticketOps.set(ticketId, op)

    const work = this.withTicketLock(ticketId, async () => {
      try {
        if (isBarrierRetry) {
          try {
            await this.verifyAndFinalizeRestoreLocked({
              ticket,
              record: claimedRecord,
              plan: claimedRecord.recoveryPlan!,
              directory,
              expectedFp: claimedRecord.restoredFingerprint!,
              opId,
              isRetry: true,
            })
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            this.host.store.atomic(() => {
              const latest = this.host.store.workspaces.get(ticketId) ?? claimedRecord
              this.saveRecord({
                ...latest,
                state: 'broken',
                generation: latest.generation + 1,
                operationId: undefined,
                operationPhase: undefined,
                brokenReason: 'barrier_release_failed',
                lastError: msg,
                updatedAt: now(),
              })
            })
            throw error
          }
        } else {
          await this.performRestoreBodyLocked(ticket, claimedRecord, opId)
        }
        op.status = 'completed'
        op.finishedAt = now()
      } catch (error) {
        op.status = 'failed'
        op.error = error instanceof Error ? error.message : String(error)
        op.finishedAt = now()
      }
    })
    void work.catch(() => {})
    return { operationId: opId, state: 'restoring', generation: claimedRecord.generation }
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
      // Reuse the exact same verified finalization sequence as normal restore (verifies fingerprint, marker, and manifest
      // BOTH before and after `verifyDirectory` + `probeRestored`, BEFORE releasing barrier and committing `present`).
      if (existing.state === 'broken' && existing.brokenReason === 'barrier_release_failed' && existing.paseoBarrierOpId && existing.restoredFingerprint && existing.recoveryPlan) {
        const opId = `release-${randomUUID().slice(0, 12)}`
        const op: WorkspaceTicketOperation = { operationId: opId, kind: 'restore', status: 'running', startedAt: now() }
        this.ticketOps.set(ticketId, op)
        try {
          const res = await this.verifyAndFinalizeRestoreLocked({
            ticket,
            record: existing,
            plan: existing.recoveryPlan,
            directory,
            expectedFp: existing.restoredFingerprint,
            opId,
            isRetry: true,
          })
          op.status = 'completed'
          op.finishedAt = now()
          return res
        } catch (error) {
          op.status = 'failed'
          op.error = error instanceof Error ? error.message : String(error)
          op.finishedAt = now()
          throw error
        }
      }
      if (await pathExistsStrict(directory)) {
        throw new WorkspaceConflictError(`Target worktree directory already exists on disk: ${directory}`)
      }
      const startedAt = now()
      try {
        const res = await this.performRestoreLocked(ticket, existing)
        this.ticketOps.set(ticketId, { operationId: res.operationId, kind: 'restore', status: 'completed', startedAt, finishedAt: now() })
        return res
      } catch (error) {
        this.ticketOps.set(ticketId, {
          operationId: this.host.store.workspaces.get(ticketId)?.operationId ?? `restore-${randomUUID().slice(0, 12)}`,
          kind: 'restore',
          status: 'failed',
          startedAt,
          finishedAt: now(),
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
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
        this.saveRecord({
          ...latest,
          generation: nextGen,
          snapshots: latest.snapshots?.map(s => s.generation === snapshotGeneration ? { ...s, deletedAt: at, bundleBytes: 0 } : s),
          updatedAt: at,
        })
      })
      return { deleted: true, generation: nextGen }
    })
  }

  /**
   * Starts a non-blocking server-managed batch reclaim:
   * - Captures server clock and computes cutoff from `retentionDays` (`null` = all eligible).
   * - Freezes target `(ticketId, expectedGeneration)` queue synchronously (never expands after start).
   * - Re-verifies both generation CAS and server-side retention cutoff inside each ticket's per-ticket lock.
   * - Rejects concurrent batches or auto-sweeps with HTTP 409 (`WorkspaceConflictError`).
   */
  startReclaimBatch(options: {
    retentionDays?: number | null
    targets?: BatchReclaimTarget[]
    ticketIds?: string[]
    preSkipped?: { ticketId: string; reason: string }[]
  } = {}): WorkspaceBatchOperation {
    return this.startReclaimBatchInternal(options).operation
  }

  private startReclaimBatchInternal(options: {
    retentionDays?: number | null
    targets?: BatchReclaimTarget[]
    ticketIds?: string[]
    preSkipped?: { ticketId: string; reason: string }[]
  } = {}): { operation: WorkspaceBatchOperation; promise: Promise<BatchReclaimResult> } {
    if (this.stopping) throw new WorkspaceConflictError('Workspace manager is stopping')
    if (this.batching || this.sweeping) throw new WorkspaceConflictError('A batch reclaim or auto-sweep is already in progress')

    const retentionDays = options.retentionDays ?? null
    const startedAtMs = this.currentMs()
    const startedAt = new Date(startedAtMs).toISOString()
    const cutoffMs = typeof retentionDays === 'number' ? startedAtMs - retentionDays * DAY_MS : undefined
    const initialSkipped: { ticketId: string; reason: string }[] = (options.preSkipped ?? []).map(s => ({ ...s }))

    interface FrozenTarget {
      ticketId: string
      ticketTitle: string
      expectedGeneration: number
      sortAtMs: number
    }
    const queue: FrozenTarget[] = []

    if (options.targets !== undefined) {
      const seen = new Set<string>()
      for (const entry of options.targets) {
        if (seen.has(entry.ticketId)) {
          throw new WorkspaceBadRequestError(`Duplicate ticketId in batch reclaim targets: ${entry.ticketId}`)
        }
        seen.add(entry.ticketId)
        const ticket = this.host.store.tickets.get(entry.ticketId)
        if (!ticket) {
          initialSkipped.push({ ticketId: entry.ticketId, reason: 'ticket_not_found' })
          continue
        }
        const sortAtMs = Date.parse(ticketLastActivityAt(ticket) ?? ticket.createdAt) || 0
        queue.push({
          ticketId: ticket.id,
          ticketTitle: ticket.title,
          expectedGeneration: entry.expectedGeneration,
          sortAtMs,
        })
      }
    } else if (options.ticketIds !== undefined) {
      const seen = new Set<string>()
      for (const rawId of options.ticketIds) {
        if (seen.has(rawId)) continue
        seen.add(rawId)
        const ticket = this.host.store.tickets.get(rawId)
        if (!ticket) {
          initialSkipped.push({ ticketId: rawId, reason: 'ticket_not_found' })
          continue
        }
        const currentGen = this.host.store.workspaces.get(ticket.id)?.generation ?? 0
        const sortAtMs = Date.parse(ticketLastActivityAt(ticket) ?? ticket.createdAt) || 0
        queue.push({
          ticketId: ticket.id,
          ticketTitle: ticket.title,
          expectedGeneration: currentGen,
          sortAtMs,
        })
      }
    } else {
      // Freeze all ended non-terminal tickets matching the server retention cutoff whose path is not cleanly absent,
      // WITHOUT trusting stale cached probe blockers or letting one unreadable path (e.g. ENOTDIR) fail batch startup.
      const snapshot = this.list().items
      for (const item of snapshot) {
        if (item.ticketOpen) continue
        if (item.state === 'reclaimed' || item.state === 'broken' || item.state === 'reclaiming' || item.state === 'restoring') continue
        if (cutoffMs !== undefined && !isAtOrBeforeCutoff(item.updatedAt ?? item.endedAt, cutoffMs)) continue
        const presence = probePathPresenceSync(item.directory)
        if (presence === 'missing') continue
        const sortAtMs = Date.parse(item.updatedAt ?? item.endedAt ?? item.createdAt) || 0
        queue.push({
          ticketId: item.ticketId,
          ticketTitle: item.ticketTitle,
          expectedGeneration: item.generation,
          sortAtMs,
        })
      }
    }

    queue.sort((a, b) => a.sortAtMs - b.sortAtMs)

    const operationId = `batch-${randomUUID().slice(0, 12)}`
    const total = queue.length + initialSkipped.length
    this.batchStopRequested = false

    if (queue.length === 0) {
      this.batchOp = {
        operationId,
        status: 'completed',
        retentionDays,
        done: initialSkipped.length,
        total,
        reclaimed: [],
        skipped: initialSkipped,
        failed: [],
        freedBytes: 0,
        startedAt,
        finishedAt: startedAt,
      }
      return {
        operation: cloneBatchOp(this.batchOp),
        promise: Promise.resolve({
          attempted: 0,
          reclaimed: [],
          skipped: initialSkipped.map(s => ({ ...s })),
          failed: [],
          freedBytes: 0,
        }),
      }
    }

    const op: WorkspaceBatchOperation = {
      operationId,
      status: 'running',
      retentionDays,
      done: initialSkipped.length,
      total,
      currentTicketId: queue[0]!.ticketId,
      currentTitle: queue[0]!.ticketTitle,
      reclaimed: [],
      skipped: initialSkipped,
      failed: [],
      freedBytes: 0,
      startedAt,
    }
    this.batchOp = op

    let settled = false
    let work!: Promise<BatchReclaimResult>
    work = (async (): Promise<BatchReclaimResult> => {
      let stopped = false
      let attempted = 0
      try {
        for (const target of queue) {
          if (this.batchStopRequested || this.stopping) {
            stopped = true
            break
          }
          op.currentTicketId = target.ticketId
          op.currentTitle = target.ticketTitle

          // Fast pre-check before spawning read-only Git/Paseo probe subprocesses.
          const preTicket = this.host.store.tickets.get(target.ticketId)
          if (!preTicket) {
            op.skipped.push({ ticketId: target.ticketId, reason: 'ticket_not_found' })
            op.done += 1
            continue
          }
          if (liveTicket(preTicket)) {
            op.skipped.push({ ticketId: target.ticketId, reason: 'ticket_open' })
            op.done += 1
            continue
          }
          if (cutoffMs !== undefined && !isAtOrBeforeCutoff(ticketLastActivityAt(preTicket), cutoffMs)) {
            op.skipped.push({ ticketId: target.ticketId, reason: 'retention_window_not_elapsed' })
            op.done += 1
            continue
          }
          const preGen = this.host.store.workspaces.get(target.ticketId)?.generation ?? 0
          if (preGen !== target.expectedGeneration) {
            op.skipped.push({
              ticketId: target.ticketId,
              reason: `Workspace generation mismatch: expected ${target.expectedGeneration}, current is ${preGen}`,
            })
            op.done += 1
            continue
          }

          await this.probeTicketSafe(preTicket)

          // Re-check stop request after read-only probe so stopping before entering reclaim is still atomic and immediate.
          if (this.batchStopRequested || this.stopping) {
            stopped = true
            break
          }

          const freshItem = this.item(target.ticketId)
          if (!freshItem) {
            op.skipped.push({ ticketId: target.ticketId, reason: 'ticket_not_found' })
            op.done += 1
            continue
          }
          if (!freshItem.actions.reclaim) {
            op.skipped.push({ ticketId: target.ticketId, reason: freshItem.blockers[0] ?? `state:${freshItem.state}` })
            op.done += 1
            continue
          }

          attempted += 1
          try {
            const outcome = await this.reclaim(target.ticketId, target.expectedGeneration, { retentionCutoffMs: cutoffMs })
            if (outcome.state === 'reclaimed') {
              op.reclaimed.push(target.ticketId)
              const afterRec = this.host.store.workspaces.get(target.ticketId)
              const bundleBytes = afterRec?.recoveryPlan?.bundleBytes ?? 0
              op.freedBytes += Math.max(0, freshItem.directoryBytes - bundleBytes)
            } else {
              const latestTicket = this.host.store.tickets.get(target.ticketId)
              const reason = cutoffMs !== undefined && latestTicket && !isAtOrBeforeCutoff(ticketLastActivityAt(latestTicket), cutoffMs)
                ? 'retention_window_not_elapsed'
                : `state:${outcome.state}`
              op.skipped.push({ ticketId: target.ticketId, reason })
            }
          } catch (error) {
            if (error instanceof WorkspaceConflictError || error instanceof WorkspaceBadRequestError) {
              op.skipped.push({ ticketId: target.ticketId, reason: error.message })
            } else {
              op.failed.push({ ticketId: target.ticketId, error: error instanceof Error ? error.message : String(error) })
            }
          }
          op.done += 1
        }

        delete op.currentTicketId
        delete op.currentTitle
        op.status = stopped ? 'stopped' : 'completed'
        op.finishedAt = now()
        return {
          attempted,
          reclaimed: [...op.reclaimed],
          skipped: op.skipped.map(s => ({ ...s })),
          failed: op.failed.map(f => ({ ...f })),
          freedBytes: op.freedBytes,
        }
      } catch (error) {
        delete op.currentTicketId
        delete op.currentTitle
        op.status = 'failed'
        op.error = error instanceof Error ? error.message : String(error)
        op.finishedAt = now()
        throw error
      } finally {
        settled = true
        this.batchStopRequested = false
        if (this.batching === work) this.batching = undefined
      }
    })()
    if (!settled) this.batching = work
    void work.catch(() => {})
    return { operation: cloneBatchOp(op), promise: work }
  }

  /**
   * Requests stopping the active batch reclaim after the current in-flight ticket finishes atomically.
   * Never aborts an active per-ticket reclaim mid-flight.
   */
  stopReclaimBatch(operationId?: string): { stopping: boolean; batch?: WorkspaceBatchOperation } {
    if (!this.batchOp || !this.batching || (this.batchOp.status !== 'running' && this.batchOp.status !== 'stopping')) {
      return { stopping: false, ...(this.batchOp ? { batch: cloneBatchOp(this.batchOp) } : {}) }
    }
    if (operationId !== undefined && this.batchOp.operationId !== operationId) {
      return { stopping: false, batch: cloneBatchOp(this.batchOp) }
    }
    this.batchStopRequested = true
    this.batchOp.status = 'stopping'
    return { stopping: true, batch: cloneBatchOp(this.batchOp) }
  }

  /**
   * Synchronous wrapper over `startReclaimBatch`: starts the batch and awaits completion, returning `BatchReclaimResult`.
   */
  async reclaimBatch(
    ticketIds?: string[],
    preSkipped: { ticketId: string; reason: string }[] = [],
    options?: { retentionDays?: number | null; targets?: BatchReclaimTarget[] },
  ): Promise<BatchReclaimResult> {
    return this.startReclaimBatchInternal({
      retentionDays: options?.retentionDays,
      targets: options?.targets,
      ticketIds,
      preSkipped,
    }).promise
  }

  /** Read-only dry-run probe that caches observations in memory for panel views without writing any SQLite rows. */
  private async probeCandidatesReadOnly(executor: ReturnType<Store['settings']>['executor']): Promise<WorkspaceItemView[]> {
    const tickets = this.host.store.tickets.list().filter(t => !!t.execution?.directory && !liveTicket(t))
    const views: WorkspaceItemView[] = []
    const nextProbes = new Map<string, WorkspaceProbe>()
    const queue = [...tickets]
    const worker = async () => {
      while (queue.length && !this.stopping) {
        const ticket = queue.shift()!
        const directory = ticket.execution?.directory
        if (!directory) continue
        try {
          const record = this.host.store.workspaces.get(ticket.id)
          if (record?.state === 'reclaiming' || record?.state === 'restoring') continue
          const inspected = await inspectWorktree(directory, this.workRoot(), this.maxSnapshotBytes(), record?.preservedUntrackedPaths)
          const identityBlocker = await verifyKnownWorktreeIdentity(record, inspected.ownership)
          const paseo = await this.observePaseo(ticket.id)
          const blockers = [...inspected.probe.blockers]
          if (identityBlocker) blockers.push(identityBlocker)
          const state = deriveObservedState(record?.state, inspected.probe.exists)
          if (state === 'reclaimed' && inspected.probe.exists) blockers.push('unexpected_directory_at_reclaimed_path')
          const probe: WorkspaceProbe = { ...inspected.probe, blockers: [...new Set(blockers)], paseo }
          nextProbes.set(ticket.id, probe)
          views.push(this.viewOf(ticket, record, executor, probe))
        } catch {
          // Isolate per-ticket read-only probe errors during dry-run.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length || 1) }, worker))
    if (!this.stopping) {
      this.dryRunProbes.clear()
      for (const [id, probe] of nextProbes) this.dryRunProbes.set(id, probe)
    }
    return views
  }

  /**
   * Low-frequency background sweep:
   * - `off`, paused, or active batch: no-op (zero subprocesses).
   * - `dry-run`: strictly read-only in-memory probe reporting elapsed retention candidates (zero disk or SQLite writes).
   * - `auto`: refreshes live inventory and serially reclaims eligible ended worktrees past `worktreeRetentionDays`
   *   (oldest `ended.at` first) with lock-held policy re-checks. Historical snapshot bundles are NEVER deleted automatically
   *   (only cleaned up explicitly by an operator via manual panel delete).
   */
  async runAutoSweep(): Promise<AutoSweepResult> {
    if (this.stopping || this.batching) return { mode: 'off', candidates: [], reclaimed: [], skipped: [], failed: [] }
    if (this.sweeping) return this.sweeping
    const settings = this.host.store.settings()
    const mode = settings.executor.worktreeAutoReclaim ?? 'off'
    if (mode === 'off') this.dryRunProbes.clear()
    if (mode === 'off' || settings.paused) {
      return { mode: 'off', candidates: [], reclaimed: [], skipped: [], failed: [] }
    }
    let settled = false
    let work!: Promise<AutoSweepResult>
    work = (async (): Promise<AutoSweepResult> => {
      try {
        const nowMs = this.currentMs()
        if (mode === 'dry-run') {
          const views = await this.probeCandidatesReadOnly(settings.executor)
          const liveSettings = this.host.store.settings()
          const retentionDays = liveSettings.executor.worktreeRetentionDays ?? 7
          const eligible = views
            .filter(item => item.actions.reclaim && isRetentionElapsed(item.updatedAt ?? item.endedAt, retentionDays, this.currentMs()))
            .sort((a, b) => (Date.parse(a.updatedAt ?? a.endedAt ?? '') || 0) - (Date.parse(b.updatedAt ?? b.endedAt ?? '') || 0))
          this.lastAutoSweepAt = new Date(nowMs).toISOString()
          return {
            mode: 'dry-run',
            candidates: eligible.map(item => item.ticketId),
            reclaimed: [],
            skipped: [],
            failed: [],
          }
        }

        const refreshed = await this.refresh()
        const liveSettings = this.host.store.settings()
        const retentionDays = liveSettings.executor.worktreeRetentionDays ?? 7
        const eligible = refreshed.items
          .filter(item => item.actions.reclaim && isRetentionElapsed(item.updatedAt ?? item.endedAt, retentionDays, this.currentMs()))
          .sort((a, b) => (Date.parse(a.updatedAt ?? a.endedAt ?? '') || 0) - (Date.parse(b.updatedAt ?? b.endedAt ?? '') || 0))

        const result: AutoSweepResult = {
          mode: 'auto',
          candidates: eligible.map(item => item.ticketId),
          reclaimed: [],
          skipped: [],
          failed: [],
        }

        for (const item of eligible) {
          if (this.stopping || this.host.store.settings().paused || this.host.store.settings().executor.worktreeAutoReclaim !== 'auto') {
            result.skipped.push({ ticketId: item.ticketId, reason: 'paused_or_stopping' })
            break
          }
          try {
            const outcome = await this.reclaim(item.ticketId, item.generation, { autoPolicy: true })
            if (outcome.state === 'reclaimed') result.reclaimed.push(item.ticketId)
            else result.skipped.push({ ticketId: item.ticketId, reason: `state:${outcome.state}` })
          } catch (error) {
            if (error instanceof WorkspaceConflictError || error instanceof WorkspaceBadRequestError) {
              result.skipped.push({ ticketId: item.ticketId, reason: error.message })
            } else {
              result.failed.push({ ticketId: item.ticketId, error: error instanceof Error ? error.message : String(error) })
            }
          }
        }

        this.lastAutoSweepAt = new Date(this.currentMs()).toISOString()
        return result
      } finally {
        settled = true
        if (this.sweeping === work) this.sweeping = undefined
      }
    })()
    if (!settled) this.sweeping = work
    return work
  }

  /**
   * Explicit operator-triggered successor Paseo binding reset when the prior Paseo agent is permanently missing or unrecoverable.
   * Performs side-effect-free read-only eligibility verification BEFORE quiescing DSH writers so rejected/stale requests never disrupt live work.
   */
  async resetPaseoBinding(ticketId: string, expectedGeneration: number): Promise<ResetPaseoBindingResult> {
    return this.withTicketLock(ticketId, async () => {
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket) throw new WorkspaceNotFoundError('Ticket not found')
      const existing = this.host.store.workspaces.get(ticketId)
      const currentGen = existing?.generation ?? 0
      if (currentGen !== expectedGeneration) {
        throw new WorkspaceConflictError(`Workspace generation mismatch: expected ${expectedGeneration}, current is ${currentGen}`)
      }
      if (existing && (existing.state === 'reclaiming' || existing.state === 'restoring')) {
        throw new WorkspaceConflictError(`Cannot reset Paseo binding while workspace is in state '${existing.state}'`)
      }
      if (existing?.paseoBarrierOpId) {
        throw new WorkspaceConflictError('Cannot reset Paseo binding while a workspace reclaim write barrier is active')
      }

      // Side-effect-free read-only precheck BEFORE quiescing DSH so rejected/stale resets never interrupt live worker turns!
      const preObs = await this.observePaseo(ticketId)
      if (!preObs.bound) {
        throw new WorkspaceNotFoundError('No Paseo binding exists for this ticket')
      }
      if (preObs.writeBarrier) {
        throw new WorkspaceConflictError('Cannot reset Paseo binding while a workspace reclaim write barrier is active')
      }
      if (preObs.agentStatus === 'running' || preObs.agentStatus === 'initializing') {
        throw new WorkspaceConflictError(`Refusing to reset Paseo binding while bound agent is ${preObs.agentStatus}`)
      }
      if (!preObs.agentMissing && !preObs.launchUncertain) {
        throw new WorkspaceConflictError('Bound Paseo agent is still healthy, present, or daemon is unreachable; successor reset refused')
      }

      await this.host.quiesceTicket(ticketId, 'paseo successor reset')
      let reset: { creationGeneration: number; label: string; uncertainRequests: string[] }
      try {
        reset = await this.resetPaseo(ticketId)
      } catch (error) {
        if (error instanceof WorkspaceConflictError || error instanceof WorkspaceBadRequestError || error instanceof WorkspaceNotFoundError) throw error
        const message = error instanceof Error ? error.message : String(error)
        if (/No Paseo binding/i.test(message)) throw new WorkspaceNotFoundError(message)
        throw new WorkspaceConflictError(message)
      }
      const paseo = await this.observePaseo(ticketId)
      const at = now()
      let nextGen = currentGen + 1
      this.host.store.atomic(() => {
        const latest = this.host.store.workspaces.get(ticketId) ?? existing
        const directory = ticket.execution?.directory ?? latest?.directory ?? ''
        nextGen = (latest?.generation ?? 0) + 1
        this.saveRecord({
          ...(latest ?? { ticketId, directory, state: existsSync(directory) ? 'present' : 'absent', generation: 0 }),
          generation: nextGen,
          ...(latest?.lastProbe ? { lastProbe: { ...latest.lastProbe, paseo, probedAt: at } } : {}),
          updatedAt: at,
        })
      })
      return {
        ticketId,
        generation: nextGen,
        creationGeneration: reset.creationGeneration,
        label: reset.label,
        uncertainRequests: reset.uncertainRequests,
      }
    })
  }
}
