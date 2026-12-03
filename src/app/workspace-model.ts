/** Shared workspace lifecycle, snapshot, probe, and API view types (no Node I/O; safe for both host and web panel). */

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

export interface WorkspaceItemView {
  ticketId: string
  ticketTitle: string
  ticketOpen: boolean
  createdAt: string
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
  actions: {
    reclaim: boolean
    restore: boolean
  }
}

export interface WorkspacesView {
  summary: {
    totalTickets: number
    presentWorktrees: number
    reclaimedWorktrees: number
    totalWorktreeBytes: number
    totalSnapshots: number
    totalSnapshotBytes: number
    lastProbedAt?: string
  }
  items: WorkspaceItemView[]
}
