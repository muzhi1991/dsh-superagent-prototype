/**
 * Pure localized display labels and executor retention field metadata shared by host API views and the web panel.
 * Contains no Node I/O, React, or DOM dependencies.
 */
import { LIMITS } from '../limits.ts'
import type { FieldSpec, Localized } from '../sources/kind.ts'
import type {
  PaseoObservation,
  RecoveryMode,
  WorkspaceCapabilities,
  WorkspaceItemDisplay,
  WorkspaceState,
} from './workspace-model.ts'

export const WORKSPACE_CAPABILITIES: WorkspaceCapabilities = {
  batchReclaim: true,
  asyncOperations: true,
  displayText: true,
}

export const WORKSPACE_STATE_LABELS = {
  absent: { zh: '未创建', en: 'Absent' },
  present: { zh: '磁盘就绪', en: 'Present' },
  reclaiming: { zh: '工作区回收中', en: 'Reclaiming' },
  reclaimed: { zh: '已回收', en: 'Reclaimed' },
  restoring: { zh: '恢复工作区中', en: 'Restoring' },
  broken: { zh: '状态异常', en: 'Broken' },
} as const satisfies Record<WorkspaceState, Localized>

export const WORKSPACE_MODE_LABELS = {
  fresh_main: { zh: '从最新主干重建', en: 'Fresh main' },
  from_snapshot_head: { zh: '从快照原 HEAD 还原', en: 'From snapshot HEAD' },
  fresh_main_plus_untracked: { zh: '新主干叠加未跟踪文件', en: 'Latest main + untracked' },
} as const satisfies Record<RecoveryMode, Localized>

export const WORKSPACE_AUTO_MODE_LABELS = {
  off: { zh: '关闭', en: 'Off' },
  'dry-run': { zh: '仅预览候选（dry-run）', en: 'Dry-run' },
  auto: { zh: '自动回收', en: 'Automatic' },
} as const satisfies Record<'off' | 'dry-run' | 'auto', Localized>

export const WORKSPACE_PASEO_LABELS = {
  missing: { zh: 'Paseo 绑定失效', en: 'Paseo binding broken' },
  adopted: { zh: 'Paseo 共享/收养（不自动归档）', en: 'Paseo adopted (not archived)' },
  archived: { zh: 'Paseo 已归档', en: 'Paseo archived' },
  running: { zh: 'Paseo 运行中', en: 'Paseo running' },
  idle: { zh: 'Paseo 未归档（空闲）', en: 'Paseo unarchived (idle)' },
  closed: { zh: 'Paseo 未归档（已关闭）', en: 'Paseo unarchived (closed)' },
  bound: { zh: 'Paseo 未归档', en: 'Paseo unarchived' },
} as const satisfies Record<string, Localized>

export const WORKSPACE_BLOCKER_LABELS = {
  ticket_open: { zh: '工单尚未结束', en: 'Ticket is still open' },
  paseo_ownership_unknown: { zh: '旧版 Paseo 绑定缺少归属标记', en: 'Legacy Paseo binding has unknown ownership' },
  paseo_adopted_workspace: { zh: 'Paseo 工作区为共享/收养，不自动归档', en: 'Adopted Paseo workspace is not archived automatically' },
  paseo_agent_running: { zh: 'Paseo Agent 正在运行中', en: 'Paseo agent is currently running' },
  unexpected_directory_at_reclaimed_path: { zh: '已回收路径下存在意外目录，需人工检查', en: 'Unexpected directory exists at reclaimed path' },
  worktree_identity_mismatch: { zh: '目录中的工作树身份与该工单记录不一致（疑似被其他工作树替换）', en: "Directory worktree identity does not match this ticket's recorded worktree" },
  probe_failed: { zh: '盘点检查失败', en: 'Workspace probe failed' },
  invalid_directory: { zh: '工作区路径无效', en: 'Invalid workspace directory path' },
  work_root_missing: { zh: '托管工作区根目录不存在', en: 'Managed work root is missing' },
  directory_missing: { zh: '工作区目录不存在', en: 'Workspace directory is missing' },
  directory_unreadable: { zh: '工作区目录无法读取', en: 'Workspace directory is unreadable' },
  directory_is_symlink: { zh: '工作区路径是符号链接', en: 'Workspace path is a symlink' },
  not_a_directory: { zh: '目标路径不是目录', en: 'Target path is not a directory' },
  outside_work_root: { zh: '目录不在托管工作区根目录下', en: 'Directory is outside managed work root' },
  equals_work_root: { zh: '路径指向托管根目录本身', en: 'Path points to managed work root itself' },
  parent_tracked_entry: { zh: '目录受父 Git 仓库跟踪', en: 'Directory is tracked by parent Git repo' },
  not_a_linked_worktree: { zh: '不是受管理的 Git worktree（如基础仓）', en: 'Not a managed Git linked worktree' },
  malformed_gitfile: { zh: '.git worktree 文件格式异常', en: 'Malformed .git worktree file' },
  missing_worktree_gitdir: { zh: '缺少 worktree 对应的 gitdir', en: 'Missing worktree gitdir' },
  worktree_gitdir_mismatch: { zh: 'worktree 与 gitdir 双向指向不一致', en: 'Worktree and gitdir references mismatch' },
  missing_commondir: { zh: '缺少共享仓库 commondir', en: 'Missing shared repository commondir' },
  worktree_list_failed: { zh: '读取 git worktree 列表失败', en: 'Failed to read git worktree list' },
  unregistered_worktree: { zh: '未在主仓库登记的 worktree', en: 'Worktree is not registered in managed repo' },
  worktree_locked: { zh: 'worktree 已被 git 锁定', en: 'Worktree is locked by Git' },
  git_operation_in_progress: { zh: '存在未完成的 Git 操作（merge / rebase / cherry-pick 等）', en: 'Git operation in progress (merge / rebase / cherry-pick)' },
  git_index_error: { zh: '读取 Git 暂存区失败', en: 'Failed to inspect Git index' },
  unmerged_index: { zh: '暂存区存在未解决的合并冲突', en: 'Unmerged conflicts in Git index' },
  git_index_flags_failed: { zh: '读取 Git 索引标记失败', en: 'Failed to inspect Git index flags' },
  special_index_flags: { zh: '存在特殊 Git 索引标记（skip-worktree / assume-unchanged）', en: 'Special Git index flags present' },
  git_stage_check_failed: { zh: '检查 Git 暂存条目失败', en: 'Failed to inspect staged Git entries' },
  contains_submodules: { zh: '工作区包含 Git 子模块', en: 'Worktree contains Git submodules' },
  submodule_check_failed: { zh: '检查 Git 子模块状态失败', en: 'Failed to inspect Git submodules' },
  unresolvable_head: { zh: '无法解析当前 HEAD 提交', en: 'Unable to resolve current HEAD commit' },
  git_ls_files_failed: { zh: '枚举工作区文件失败', en: 'Failed to list worktree files' },
  nested_git_repo: { zh: '工作区内包含嵌套 Git 仓库', en: 'Nested Git repository inside worktree' },
  untracked_scan_failed: { zh: '扫描未跟踪目录失败', en: 'Failed to scan untracked directories' },
  git_diff_failed: { zh: '检查工作区 Git 变更失败', en: 'Failed to inspect Git diff' },
  untracked_stat_failed: { zh: '读取未跟踪文件信息失败', en: 'Failed to stat untracked files' },
  untracked_directory_entry: { zh: '存在未展开的未跟踪目录', en: 'Unexpanded untracked directory entry' },
  git_attr_check_failed: { zh: '检查 Git 属性（LFS）失败', en: 'Failed to check Git LFS attributes' },
  lfs_dirty_files: { zh: '存在未提交的 Git LFS 脏文件', en: 'Dirty Git LFS files present' },
  intent_to_add_files: { zh: '暂存区存在未写入内容的 intent-to-add 文件（git add -N）', en: 'Index contains intent-to-add entries (git add -N)' },
  untracked_gitattributes: { zh: '工作区存在未跟踪的 .gitattributes 文件', en: 'Worktree contains an untracked .gitattributes file' },
  unsupported_untracked_attributes: { zh: '未跟踪文件命中了自定义 Git filter 或 working-tree-encoding 属性', en: 'Untracked files match custom Git filter or working-tree-encoding attributes' },
  non_utf8_filename: { zh: '工作区包含非 UTF-8 文件名，无法安全快照', en: 'Worktree contains a non-UTF-8 filename that cannot be safely snapshotted' },
  snapshot_too_large: { zh: '未跟踪文件体积超过快照上限', en: 'Untracked files exceed snapshot limit' },
  git_reachability_failed: { zh: '检查提交相对主干可达性失败', en: 'Failed to verify commit reachability' },
} as const satisfies Record<string, Localized>

export type WorkspaceBlockerCode = keyof typeof WORKSPACE_BLOCKER_LABELS

export const EXECUTOR_RETENTION_SECTION: Localized = {
  zh: '工作区自动回收策略',
  en: 'Worktree retention policy',
}

export const EXECUTOR_AUTO_RECLAIM_LABEL: Localized = {
  zh: '工作区自动回收',
  en: 'Automatic worktree reclaim',
}

export const EXECUTOR_AUTO_RECLAIM_HINT: Localized = {
  zh: '仅针对已结束工单（自动归档目录，历史快照包仅在面板手动清理）。建议先开“仅预览候选”观察，再切“自动回收”。仅面板可改。',
  en: 'Applies only to ended Tickets (archives worktrees; historical snapshots are cleaned manually from the panel). Try Dry-run first. Panel-only setting.',
}

export const EXECUTOR_RETENTION_DAYS_LABEL: Localized = {
  zh: '已结束工作区保留天数',
  en: 'Ended worktree retention (days)',
}

export const EXECUTOR_RETENTION_DAYS_HINT: Localized = {
  zh: '按工单最后更新时间起算，超过该天数后成为自动回收候选（1–30 天）。',
  en: 'Days since a Ticket was last updated before its ended worktree becomes eligible for automatic reclaim (1–30).',
}

export const EXECUTOR_EXTRA_FIELDS: FieldSpec[] = [
  {
    key: 'worktreeAutoReclaim',
    type: 'select',
    section: EXECUTOR_RETENTION_SECTION,
    label: EXECUTOR_AUTO_RECLAIM_LABEL,
    hint: EXECUTOR_AUTO_RECLAIM_HINT,
    options: [
      { value: 'off', label: WORKSPACE_AUTO_MODE_LABELS.off },
      { value: 'dry-run', label: WORKSPACE_AUTO_MODE_LABELS['dry-run'] },
      { value: 'auto', label: WORKSPACE_AUTO_MODE_LABELS.auto },
    ],
  },
  {
    key: 'worktreeRetentionDays',
    type: 'number',
    section: EXECUTOR_RETENTION_SECTION,
    label: EXECUTOR_RETENTION_DAYS_LABEL,
    hint: EXECUTOR_RETENTION_DAYS_HINT,
    min: LIMITS.worktreeRetentionDays.min,
    max: LIMITS.worktreeRetentionDays.max,
  },
]

export function workspacePaseoDisplay(paseo: PaseoObservation | undefined): Localized | undefined {
  if (!paseo?.bound) return undefined
  if (paseo.agentMissing || paseo.launchUncertain) return WORKSPACE_PASEO_LABELS.missing
  if (paseo.ownership === 'adopted') return WORKSPACE_PASEO_LABELS.adopted
  if (paseo.archived) return WORKSPACE_PASEO_LABELS.archived
  if (paseo.agentStatus === 'running' || paseo.agentStatus === 'initializing') return WORKSPACE_PASEO_LABELS.running
  if (paseo.agentStatus === 'idle') return WORKSPACE_PASEO_LABELS.idle
  if (paseo.agentStatus === 'closed') return WORKSPACE_PASEO_LABELS.closed
  return WORKSPACE_PASEO_LABELS.bound
}

export function workspaceBlockerDisplay(code: string): Localized {
  const known = (WORKSPACE_BLOCKER_LABELS as Record<string, Localized>)[code]
  return known ?? { zh: code, en: code }
}

export function buildWorkspaceItemDisplay(
  state: WorkspaceState,
  recoveryMode: RecoveryMode | undefined,
  paseo: PaseoObservation | undefined,
  blockers: readonly string[],
): WorkspaceItemDisplay {
  const paseoLabel = workspacePaseoDisplay(paseo)
  return {
    state: WORKSPACE_STATE_LABELS[state],
    ...(recoveryMode ? { recoveryMode: WORKSPACE_MODE_LABELS[recoveryMode] } : {}),
    ...(paseoLabel ? { paseo: paseoLabel } : {}),
    blockers: blockers.map(workspaceBlockerDisplay),
  }
}
