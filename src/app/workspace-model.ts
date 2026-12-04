/** Shared workspace lifecycle, snapshot, probe, and API view types (no Node I/O; safe for both host and web panel). */
import type { Localized } from '../sources/kind.ts'

export type WorkspaceState = 'absent' | 'present' | 'reclaiming' | 'reclaimed' | 'restoring' | 'broken'

export type RecoveryMode = 'fresh_main' | 'from_snapshot_head' | 'fresh_main_plus_untracked'

export type WorkspaceOperationPhase = 'preparing' | 'delete_approved' | 'restoring'

export type WorkspaceBrokenReason =
  | 'snapshot_missing'
  | 'snapshot_corrupted'
  | 'unexpected_path'
  | 'pre_delete_drift'
  | 'restore_failed'
  | 'barrier_release_failed'
  | 'directory_lost_before_approval'
  | 'reconcile_error'

export interface RestoredWorktreeFingerprint {
  managedRepo: string
  commonGitDir: string
  wtGitDir: string
  headSha: string
  indexTree: string
  wipTree: string
  restoredMarker?: string
  /** Effective verified overlay manifest captured at restore time (including compat plans rebuilt from frozen Git trees). */
  restoredManifest?: UntrackedEntry[]
  /** Untracked paths restored from `from_snapshot_head` (`indexTree` -> `wipTree` added entries) to preserve across future reclaims. */
  restoredPreservedPaths?: string[]
}

export interface UntrackedEntry {
  path: string
  mode: string
  oid: string
  size: number
  kind: 'file' | 'symlink'
}

export interface RecoveryPlan {
  mode: RecoveryMode
  generation: number
  createdAt: string
  endedOutcome?: string
  endedAssignmentId?: string
  managedRepo: string
  commonGitDir: string
  branch: string | null
  headSha: string | null
  baseSha: string | null
  baseKeepRef?: string
  indexTree?: string
  wipTree?: string
  snapshotDir?: string
  bundlePath?: string
  bundleSha256?: string
  bundleBytes?: number
  hasUnmergedCommits: boolean
  hasIndexChanges: boolean
  hasWorktreeChanges: boolean
  untrackedCount: number
  untrackedManifest?: UntrackedEntry[]
  /** Untracked snapshot encoding: `'raw'` for unfiltered raw-byte snapshots; omitted on legacy `b7ae5f1` plans captured with `git add -A`. */
  untrackedEncoding?: 'raw'
  /** Explicit paths preserved across reclaims even if a newer `main` adds `.gitignore` rules matching them. */
  preservedPaths?: string[]
  /** True when this snapshot is the sole retained copy of unmerged commits, tracked edits, or untracked files. */
  isUniqueCopy: boolean
  restoredAt?: string
}

export interface SnapshotHistoryEntry {
  generation: number
  createdAt: string
  snapshotDir: string
  bundlePath?: string
  bundleBytes: number
  baseKeepRef?: string
  managedRepo: string
  commonGitDir: string
  mode: RecoveryMode
  isUniqueCopy: boolean
  /** Exact per-worktree admin gitdir and unique marker written during restore; required before auto-GC can prove the restored copy still exists. */
  restoredWtGitDir?: string
  restoredMarker?: string
  deletedAt?: string
}

export interface PaseoObservation {
  bound: boolean
  workspaceId?: string
  agentId?: string
  ownership?: 'created' | 'adopted' | 'unknown'
  archived?: boolean
  workspaceArchived?: boolean
  agentArchived?: boolean
  writeBarrier?: boolean
  agentStatus?: string
  creationGeneration?: number
  agentMissing?: boolean
  launchUncertain?: boolean
  uncertainRequests?: string[]
  checkedAt: string
  error?: string
}

export interface WorkspaceProbe {
  probedAt: string
  exists: boolean
  directoryBytes: number
  managedRepo?: string
  commonGitDir?: string
  ownershipOk: boolean
  blockers: string[]
  branch?: string | null
  detached?: boolean
  headSha?: string | null
  aheadMain?: number
  behindMain?: number
  headReachableFromMain?: boolean
  stagedCount?: number
  unstagedCount?: number
  untrackedCount?: number
  untrackedBytes?: number
  paseo?: PaseoObservation
}

export interface WorkspaceRecord {
  ticketId: string
  directory: string
  managedRepo?: string
  commonGitDir?: string
  /** Branch explicitly verified as owned by this Ticket's worktree. */
  ownedBranch?: string
  state: WorkspaceState
  generation: number
  operationId?: string
  operationPhase?: WorkspaceOperationPhase
  /** Active Paseo write-barrier operation ID held across reclaim -> reclaimed -> restore verification. */
  paseoBarrierOpId?: string
  /** Exact verified worktree fingerprint recorded when restore succeeded on disk and only Paseo barrier release awaits retry. */
  restoredFingerprint?: RestoredWorktreeFingerprint
  /** Per-worktree admin gitdir verified for the active `present` worktree (guards against path takeover by another worktree). */
  activeWtGitDir?: string
  /** Unique marker written inside `activeWtGitDir` when this worktree was created or restored by DSH. */
  activeRestoredMarker?: string
  /** Committed untracked relative paths restored into the active worktree (force-staged on subsequent reclaims even if ignored by a newer `main`). */
  preservedUntrackedPaths?: string[]
  /** Local timestamp when the host observed the ticket ended and writers settled. */
  endedObservedAt?: string
  /** Current committed, unconsumed recovery plan for a reclaimed (or restore-failed broken) workspace. Cleared once restored to present. */
  recoveryPlan?: RecoveryPlan
  /** Historical snapshots retained for audit or manual cleanup. */
  snapshots?: SnapshotHistoryEntry[]
  lastProbe?: WorkspaceProbe
  brokenReason?: WorkspaceBrokenReason
  lastError?: string
  updatedAt: string
}

export interface WorkspaceCapabilities {
  batchReclaim: true
  asyncOperations: true
  displayText: true
}

export interface WorkspaceBatchOperation {
  operationId: string
  status: 'running' | 'stopping' | 'completed' | 'stopped' | 'failed'
  retentionDays: number | null
  done: number
  total: number
  currentTicketId?: string
  currentTitle?: string
  reclaimed: string[]
  skipped: { ticketId: string; reason: string }[]
  failed: { ticketId: string; error: string }[]
  freedBytes: number
  startedAt: string
  finishedAt?: string
  error?: string
}

export interface WorkspaceRefreshOperation {
  operationId: string
  status: 'running' | 'completed' | 'failed'
  ticketId?: string
  startedAt: string
  finishedAt?: string
  error?: string
}

export interface WorkspaceTicketOperation {
  operationId: string
  kind: 'reclaim' | 'restore'
  status: 'running' | 'completed' | 'failed'
  startedAt: string
  finishedAt?: string
  error?: string
}

export interface WorkspaceItemDisplay {
  state: Localized
  recoveryMode?: Localized
  paseo?: Localized
  /** Localized messages matching `item.blockers` in the exact same order. */
  blockers: Localized[]
}

export interface WorkspacesSummaryDisplay {
  autoReclaimMode?: Localized
}

export interface BatchReclaimTarget {
  ticketId: string
  expectedGeneration: number
}

export interface BatchReclaimRequest {
  retentionDays?: number | null
  targets?: BatchReclaimTarget[]
  ticketIds?: string[]
  all?: boolean
}

export interface WorkspaceItemView {
  ticketId: string
  ticketTitle: string
  ticketOpen: boolean
  createdAt: string
  updatedAt: string
  endedOutcome?: string
  endedAt?: string
  endedObservedAt?: string
  directory: string
  managedRepo?: string
  state: WorkspaceState
  generation: number
  operationId?: string
  operationPhase?: WorkspaceOperationPhase
  directoryExists: boolean
  directoryBytes: number
  ownershipOk: boolean
  blockers: string[]
  branch?: string | null
  detached?: boolean
  aheadMain?: number
  behindMain?: number
  headReachableFromMain?: boolean
  stagedCount?: number
  unstagedCount?: number
  untrackedCount?: number
  untrackedBytes?: number
  recoveryMode?: RecoveryMode
  snapshotBytes: number
  snapshotUniqueCopy: boolean
  redundantSnapshots: { generation: number; createdAt: string; bundleBytes: number; mode: RecoveryMode }[]
  paseo?: PaseoObservation
  probedAt?: string
  brokenReason?: WorkspaceBrokenReason
  lastError?: string
  autoReclaimCandidate?: boolean
  /** Populated on single-ticket detail (`GET tickets/:id`) so clients can detect server capabilities without loading the list. */
  capabilities?: WorkspaceCapabilities
  /** Active or most recent single-ticket reclaim/restore operation tracked in host memory. */
  lastOperation?: WorkspaceTicketOperation
  /** Active or most recent refresh operation affecting this ticket. */
  refresh?: WorkspaceRefreshOperation
  /** Optional server-localized display labels for state, recovery mode, Paseo status, and blockers. */
  display?: WorkspaceItemDisplay
  actions: {
    reclaim: boolean
    restore: boolean
    resetPaseoBinding?: boolean
  }
}

export interface BatchReclaimResult {
  attempted: number
  reclaimed: string[]
  skipped: { ticketId: string; reason: string }[]
  failed: { ticketId: string; error: string }[]
  freedBytes: number
}

export interface AutoSweepResult {
  mode: 'off' | 'dry-run' | 'auto'
  candidates: string[]
  reclaimed: string[]
  skipped: { ticketId: string; reason: string }[]
  failed: { ticketId: string; error: string }[]
}

export interface ResetPaseoBindingResult {
  ticketId: string
  generation: number
  creationGeneration: number
  label: string
  uncertainRequests: string[]
}

export interface WorkspacesView {
  capabilities?: WorkspaceCapabilities
  summary: {
    totalTickets: number
    presentWorktrees: number
    reclaimedWorktrees: number
    totalWorktreeBytes: number
    totalSnapshots: number
    totalSnapshotBytes: number
    autoReclaimMode?: 'off' | 'dry-run' | 'auto'
    autoReclaimCandidates?: number
    lastAutoSweepAt?: string
    lastProbedAt?: string
    display?: WorkspacesSummaryDisplay
  }
  operations?: {
    batch?: WorkspaceBatchOperation
    refresh?: WorkspaceRefreshOperation
    globalRefresh?: WorkspaceRefreshOperation
  }
  items: WorkspaceItemView[]
}
