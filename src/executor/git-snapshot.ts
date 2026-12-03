/**
 * Deterministic Git worktree ownership verification, admission checks, frozen dual-tree snapshot bundling (dehydrate),
 * atomic pre-delete verify-and-remove, and lossless restoration (rehydrate).
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { RecoveryMode, RecoveryPlan, UntrackedEntry, WorkspaceProbe } from '../app/workspace-model.ts'
import { GIT_LOCATION } from '../infra/environment.ts'

const execFileAsync = promisify(execFile)

/** Default cap (50 MiB) on untracked files / snapshot bundle size before blocking dehydration. */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024
const GIT_TIMEOUT_MS = 60_000
const GIT_FETCH_TIMEOUT_MS = 120_000
const ZERO_OID = '0'.repeat(40)
// Match Git's `wt_status_get_state()` markers: do NOT include `REBASE_HEAD`, which Git leaves behind after `rebase (finish)`.
const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']
const ALLOWED_DIR_FSYNC_ERRNOS = new Set(['EINVAL', 'EBADF', 'EROFS', 'EPERM', 'EISDIR', 'ENOTSUP', 'EOPNOTSUPP'])

/** Raised when a required snapshot artifact is missing, corrupted, or fails SHA-256/git-bundle verification. */
export class SnapshotIntegrityError extends Error {
  constructor(message: string) { super(message); this.name = 'SnapshotIntegrityError' }
}
/** Raised when worktree restoration encounters an existing branch ref whose OID conflicts with the snapshot. */
export class BranchConflictError extends Error {
  constructor(message: string) { super(message); this.name = 'BranchConflictError' }
}
/** Raised when overlaying preserved untracked files onto main would overwrite tracked files in the new base. */
export class RestoreConflictError extends Error {
  constructor(message: string, readonly paths: string[]) { super(message); this.name = 'RestoreConflictError' }
}
/** Raised when pre-delete verification detects bundle damage, ownership change, or live worktree drift after approval. */
export class PreDeleteVerificationError extends Error {
  constructor(message: string, readonly reason: 'snapshot_missing' | 'snapshot_corrupted' | 'pre_delete_drift') {
    super(message)
    this.name = 'PreDeleteVerificationError'
  }
}
/** Raised when publishing a snapshot generation collides with a different already-published snapshot or keep-ref. */
export class SnapshotConflictError extends Error {
  constructor(message: string) { super(message); this.name = 'SnapshotConflictError' }
}

interface SnapshotFsHooks {
  fsyncFile?: (filePath: string) => Promise<void>
}
let fsHooks: SnapshotFsHooks = {}
/** Test-only hook to inject deterministic filesystem sync failures during snapshot publication. */
export function setSnapshotFsHooks(hooks?: SnapshotFsHooks): void {
  fsHooks = hooks ?? {}
}

interface GitResult { ok: boolean; code: number; stdout: string; stderr: string }

function gitEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const base: Record<string, string | undefined> = { ...process.env }
  for (const key of GIT_LOCATION) delete base[key]
  const merged: Record<string, string | undefined> = {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: undefined,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'dsh-superagent',
    GIT_AUTHOR_EMAIL: 'dsh-superagent@localhost',
    GIT_COMMITTER_NAME: 'dsh-superagent',
    GIT_COMMITTER_EMAIL: 'dsh-superagent@localhost',
    ...extra,
  }
  return Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

async function runGit(cwd: string, args: string[], options: { env?: Record<string, string | undefined>; timeoutMs?: number; input?: string } = {}): Promise<GitResult> {
  try {
    const child = execFileAsync('git', args, {
      cwd,
      env: gitEnv(options.env),
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
    })
    if (options.input !== undefined) child.child.stdin?.end(options.input)
    const { stdout, stderr } = await child
    return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string }
    return {
      ok: false,
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? String(error)),
    }
  }
}

async function runGitBuffer(cwd: string, args: string[], env: Record<string, string | undefined> = {}): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: gitEnv(env),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'buffer',
  })
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
}

function failMessage(result: GitResult, fallback: string): string {
  return result.stderr.trim() || result.stdout.trim() || fallback
}

/** Strictly fsyncs a regular file; NEVER swallows I/O errors so snapshot publication aborts on writeback failure. */
async function fsyncFile(filePath: string): Promise<void> {
  if (fsHooks.fsyncFile) return fsHooks.fsyncFile(filePath)
  const handle = await open(filePath, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

/** Fsyncs a directory, ignoring only explicit platform-unsupported directory fsync errnos (never EIO/ENOSPC). */
async function fsyncDir(dirPath: string): Promise<void> {
  let handle
  try {
    handle = await open(dirPath, 'r')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && ALLOWED_DIR_FSYNC_ERRNOS.has(code)) return
    throw error
  }
  try {
    await handle.sync()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && ALLOWED_DIR_FSYNC_ERRNOS.has(code)) return
    throw error
  } finally {
    await handle.close()
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  hash.update(await readFile(filePath))
  return hash.digest('hex')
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

function findGitlinkInStageOutput(stdout: string): string | undefined {
  for (const entry of stdout.split('\0').filter(Boolean)) {
    if (entry.startsWith('160000 ')) {
      const tab = entry.indexOf('\t')
      return tab >= 0 ? entry.slice(tab + 1) : entry
    }
  }
  return undefined
}

/** Recursively inspects untracked directories (without traversing symlinks) for nested `.git` entries. */
async function scanUntrackedDirsForNestedGit(root: string, topRelDirs: string[]): Promise<{ nestedPath?: string; scanError?: string }> {
  const queue = topRelDirs.map(raw => raw.replace(/\/+$/, '')).filter(Boolean)
  while (queue.length > 0) {
    const rel = queue.pop()!
    const abs = join(root, rel)
    let st
    try { st = await lstat(abs) } catch (error) {
      return { scanError: `lstat failed on ${rel}: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    let entries
    try { entries = await readdir(abs, { withFileTypes: true }) } catch (error) {
      return { scanError: `readdir failed on ${rel}: ${error instanceof Error ? error.message : String(error)}` }
    }
    for (const entry of entries) {
      if (entry.name === '.git') return { nestedPath: rel }
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) queue.push(`${rel}/${entry.name}`)
    }
  }
  return {}
}

/**
 * Derives added file entries directly from frozen Git trees (`headTree` vs `wipTree`).
 * Single source of truth for `fresh_main_plus_untracked` so overlay manifest can NEVER drift from the bundled WIP tree.
 */
async function deriveAddedEntriesFromFrozenTrees(
  commonGitDir: string,
  headTree: string,
  wipTree: string,
): Promise<{ allAdded: boolean; entries: UntrackedEntry[] }> {
  const diffRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'diff-tree', '-r', '--no-renames', '-z', headTree, wipTree])
  if (!diffRes.ok) throw new Error(`git diff-tree failed: ${failMessage(diffRes, 'diff-tree')}`)
  const tokens = diffRes.stdout.split('\0')
  const entries: UntrackedEntry[] = []
  let allAdded = true
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]!
    const relPath = tokens[i + 1]!
    if (!meta || !relPath) continue
    // Format: ":<oldMode> <newMode> <oldOid> <newOid> <status>"
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])/.exec(meta)
    if (!match) { allAdded = false; break }
    const [, , newMode, , newOid, status] = match
    if (status !== 'A' || (newMode !== '100644' && newMode !== '100755' && newMode !== '120000')) {
      allAdded = false
      break
    }
    entries.push({
      path: relPath,
      mode: newMode,
      oid: newOid!,
      size: 0,
      kind: newMode === '120000' ? 'symlink' : 'file',
    })
  }
  return { allAdded, entries }
}

export async function directorySizeBytes(root: string): Promise<number> {
  let total = 0
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()!
    let entries
    try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) { stack.push(full); continue }
      try { total += (await lstat(full)).size } catch { /* Ignore vanishing temp files during scan. */ }
    }
  }
  return total
}

export interface WorktreeStanza {
  worktree: string
  head?: string
  branch?: string
  detached?: boolean
  bare?: boolean
  locked?: boolean
  prunable?: boolean
}

export function parseWorktreeList(porcelain: string): WorktreeStanza[] {
  const result: WorktreeStanza[] = []
  let current: WorktreeStanza | undefined
  for (const rawLine of porcelain.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line) {
      if (current) { result.push(current); current = undefined }
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current) result.push(current)
      current = { worktree: line.slice('worktree '.length) }
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice(5)
      else if (line.startsWith('branch ')) current.branch = line.slice(7)
      else if (line === 'detached') current.detached = true
      else if (line === 'bare') current.bare = true
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = true
      else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true
    }
  }
  if (current) result.push(current)
  return result
}

export interface OwnershipCheck {
  ok: boolean
  exists: boolean
  blockers: string[]
  realDir?: string
  wtGitDir?: string
  commonGitDir?: string
  managedRepo?: string
}

/**
 * Strictly verifies bidirectional ownership of a linked Git worktree under `workRoot`:
 * - Direct non-symlink child of canonical `workRoot`
 * - Not tracked by a parent Git checkout at `workRoot` (protects submodules such as `work/risk-agents`)
 * - `.git` is a regular file pointing into `.../worktrees/<name>`, whose `gitdir` points back to `<dir>/.git`
 * - Registered as a non-main, unlocked linked worktree in `commonGitDir`'s `worktree list --porcelain`
 */
export async function verifyWorktreeOwnership(directory: string, workRoot: string): Promise<OwnershipCheck> {
  const blockers: string[] = []
  if (!directory || !isAbsolute(directory)) return { ok: false, exists: false, blockers: ['invalid_directory'] }
  let realRoot: string
  try { realRoot = await realpath(workRoot) } catch { return { ok: false, exists: false, blockers: ['work_root_missing'] } }

  let dirStat
  try { dirStat = await lstat(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, exists: false, blockers: ['directory_missing'] }
    return { ok: false, exists: false, blockers: ['directory_unreadable'] }
  }
  if (dirStat.isSymbolicLink()) return { ok: false, exists: true, blockers: ['directory_is_symlink'] }
  if (!dirStat.isDirectory()) return { ok: false, exists: true, blockers: ['not_a_directory'] }

  const parentReal = await realpath(dirname(directory)).catch(() => '')
  if (parentReal !== realRoot) return { ok: false, exists: true, blockers: ['outside_work_root'] }
  const realDir = await realpath(directory)
  if (realDir === realRoot) return { ok: false, exists: true, blockers: ['equals_work_root'] }

  // Guard against parent checkout entries (such as ai520 submodules `risk-agents`, `ai520-risk`, `docs`).
  const parentGitPath = join(realRoot, '.git')
  if (await lstat(parentGitPath).then(() => true, () => false)) {
    const tracked = await runGit(realRoot, ['ls-files', '--error-unmatch', '--', basename(realDir)], {
      env: { GIT_CEILING_DIRECTORIES: dirname(realRoot) },
    })
    if (tracked.ok) return { ok: false, exists: true, blockers: ['parent_tracked_entry'], realDir }
  }

  const dotGitPath = join(realDir, '.git')
  let dotGitStat
  try { dotGitStat = await lstat(dotGitPath) } catch {
    return { ok: false, exists: true, blockers: ['not_a_linked_worktree'], realDir }
  }
  if (!dotGitStat.isFile() || dotGitStat.isSymbolicLink()) {
    return { ok: false, exists: true, blockers: ['not_a_linked_worktree'], realDir }
  }

  const dotGitText = (await readFile(dotGitPath, 'utf8')).trim()
  const match = /^gitdir:\s*(.+)$/.exec(dotGitText)
  if (!match) return { ok: false, exists: true, blockers: ['malformed_gitfile'], realDir }
  const wtGitDirRaw = resolve(realDir, match[1]!.trim())
  let wtGitDir: string
  try { wtGitDir = await realpath(wtGitDirRaw) } catch {
    return { ok: false, exists: true, blockers: ['missing_worktree_gitdir'], realDir }
  }
  if (basename(dirname(wtGitDir)) !== 'worktrees') {
    return { ok: false, exists: true, blockers: ['not_a_linked_worktree'], realDir }
  }

  const backPointerRaw = await readFile(join(wtGitDir, 'gitdir'), 'utf8').then(s => s.trim(), () => '')
  const backPointer = backPointerRaw ? await realpath(resolve(wtGitDir, backPointerRaw)).catch(() => '') : ''
  const expectedDotGit = await realpath(dotGitPath).catch(() => '')
  if (!backPointer || backPointer !== expectedDotGit) {
    return { ok: false, exists: true, blockers: ['worktree_gitdir_mismatch'], realDir, wtGitDir }
  }

  const commonRel = await readFile(join(wtGitDir, 'commondir'), 'utf8').then(s => s.trim(), () => '')
  if (!commonRel) return { ok: false, exists: true, blockers: ['missing_commondir'], realDir, wtGitDir }
  const commonGitDir = await realpath(resolve(wtGitDir, commonRel)).catch(() => '')
  if (!commonGitDir) return { ok: false, exists: true, blockers: ['missing_commondir'], realDir, wtGitDir }

  const listRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'worktree', 'list', '--porcelain'])
  if (!listRes.ok) return { ok: false, exists: true, blockers: ['worktree_list_failed'], realDir, wtGitDir, commonGitDir }
  const stanzas = parseWorktreeList(listRes.stdout)
  let matchedIndex = -1
  let matchedStanza: WorktreeStanza | undefined
  for (let i = 0; i < stanzas.length; i++) {
    const candidate = await realpath(stanzas[i]!.worktree).catch(() => '')
    if (candidate === realDir) { matchedIndex = i; matchedStanza = stanzas[i]; break }
  }
  if (matchedIndex <= 0 || !matchedStanza) {
    return { ok: false, exists: true, blockers: ['unregistered_worktree'], realDir, wtGitDir, commonGitDir }
  }
  if (matchedStanza.locked) blockers.push('worktree_locked')

  let managedRepo = stanzas[0]!.bare ? commonGitDir : await realpath(stanzas[0]!.worktree).catch(() => commonGitDir)
  if (managedRepo === commonGitDir) {
    const coreWt = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'config', '--get', 'core.worktree'])
    if (coreWt.ok && coreWt.stdout.trim()) {
      managedRepo = await realpath(resolve(commonGitDir, coreWt.stdout.trim())).catch(() => commonGitDir)
    }
  }
  return { ok: blockers.length === 0, exists: true, blockers, realDir, wtGitDir, commonGitDir, managedRepo }
}

/** Lightweight branch query for normal worker startup paths (avoids full directory sizing & untracked scan). */
export async function readWorktreeBranch(directory: string): Promise<string | null> {
  const res = await runGit(directory, ['symbolic-ref', '--short', '-q', 'HEAD'], { env: { GIT_CEILING_DIRECTORIES: dirname(directory) } })
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null
}

/** Captures the exact linked-worktree identity + HEAD/index/WIP fingerprint of a verified restored worktree. */
export async function fingerprintWorktree(directory: string, workRoot: string): Promise<{
  managedRepo: string
  commonGitDir: string
  wtGitDir: string
  headSha: string
  indexTree: string
  wipTree: string
}> {
  const ownership = await verifyWorktreeOwnership(directory, workRoot)
  if (!ownership.ok || !ownership.realDir || !ownership.wtGitDir || !ownership.commonGitDir || !ownership.managedRepo) {
    throw new Error(`Worktree failed ownership verification: ${ownership.blockers.join(', ') || 'unknown'}`)
  }
  const headRes = await runGit(ownership.realDir, ['rev-parse', '--verify', 'HEAD^{commit}'], { env: { GIT_CEILING_DIRECTORIES: dirname(ownership.realDir) } })
  if (!headRes.ok || !headRes.stdout.trim()) throw new Error('Worktree HEAD is unresolvable')
  const tmpIndex = join(tmpdir(), `dsh-fp-${randomUUID().slice(0, 12)}.index`)
  const { indexTree, wipTree, gitlinkPath } = await captureDualTrees(ownership.realDir, ownership.wtGitDir, tmpIndex)
  if (gitlinkPath) throw new Error(`Worktree contains unsupported gitlink at ${gitlinkPath}`)
  return {
    managedRepo: ownership.managedRepo,
    commonGitDir: ownership.commonGitDir,
    wtGitDir: ownership.wtGitDir,
    headSha: headRes.stdout.trim(),
    indexTree,
    wipTree,
  }
}

async function resolveMainRef(commonGitDir: string): Promise<{ ref: string; sha: string } | undefined> {
  for (const ref of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/master', 'refs/remotes/origin/main', 'HEAD']) {
    const res = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'rev-parse', '--verify', `${ref}^{commit}`])
    if (res.ok && res.stdout.trim()) return { ref, sha: res.stdout.trim() }
  }
  return undefined
}

/** Computes exact live `indexTree` and `wipTree` without mutating the worktree's real Git index. */
async function captureDualTrees(cwd: string, wtGitDir: string, tmpIndexPath: string): Promise<{ indexTree: string; wipTree: string; gitlinkPath?: string }> {
  const ceiling = { GIT_CEILING_DIRECTORIES: dirname(cwd) }
  const indexTreeRes = await runGit(cwd, ['write-tree'], { env: ceiling })
  if (!indexTreeRes.ok) throw new Error(`git write-tree failed: ${failMessage(indexTreeRes, 'index write-tree')}`)
  const indexTree = indexTreeRes.stdout.trim()

  await copyFile(join(wtGitDir, 'index'), tmpIndexPath)
  try {
    const addRes = await runGit(cwd, ['add', '-A'], { env: { ...ceiling, GIT_INDEX_FILE: tmpIndexPath } })
    if (!addRes.ok) throw new Error(`git add -A on temp index failed: ${failMessage(addRes, 'temp add')}`)
    const stageRes = await runGit(cwd, ['ls-files', '--stage', '-z'], { env: { ...ceiling, GIT_INDEX_FILE: tmpIndexPath } })
    if (!stageRes.ok) throw new Error(`git ls-files --stage on temp index failed: ${failMessage(stageRes, 'temp stage')}`)
    const gitlinkPath = findGitlinkInStageOutput(stageRes.stdout)
    const wipTreeRes = await runGit(cwd, ['write-tree'], { env: { ...ceiling, GIT_INDEX_FILE: tmpIndexPath } })
    if (!wipTreeRes.ok) throw new Error(`git write-tree on temp index failed: ${failMessage(wipTreeRes, 'temp write-tree')}`)
    return { indexTree, wipTree: wipTreeRes.stdout.trim(), ...(gitlinkPath ? { gitlinkPath } : {}) }
  } finally {
    await unlink(tmpIndexPath).catch(() => {})
  }
}

export interface InspectedWorktree {
  probe: WorkspaceProbe
  ownership: OwnershipCheck
  headTree?: string
  mainRef?: { ref: string; sha: string }
}

/**
 * Performs read-only Git admission checks, recursive nested-repo detection, and disk sizing for one Ticket worktree.
 * Every failing Git inspection produces an explicit blocker.
 */
export async function inspectWorktree(directory: string, workRoot: string, maxSnapshotBytes = DEFAULT_MAX_SNAPSHOT_BYTES): Promise<InspectedWorktree> {
  const probedAt = new Date().toISOString()
  const ownership = await verifyWorktreeOwnership(directory, workRoot)
  if (!ownership.exists) {
    return {
      ownership,
      probe: { probedAt, exists: false, directoryBytes: 0, ownershipOk: false, blockers: ownership.blockers },
    }
  }
  const directoryBytes = await directorySizeBytes(ownership.realDir ?? directory)
  const blockers = [...ownership.blockers]
  if (!ownership.ok || !ownership.realDir || !ownership.wtGitDir || !ownership.commonGitDir) {
    return {
      ownership,
      probe: {
        probedAt, exists: true, directoryBytes, ownershipOk: false, blockers,
        ...(ownership.managedRepo ? { managedRepo: ownership.managedRepo } : {}),
        ...(ownership.commonGitDir ? { commonGitDir: ownership.commonGitDir } : {}),
      },
    }
  }

  const cwd = ownership.realDir
  const ceiling = { GIT_CEILING_DIRECTORIES: dirname(cwd) }

  for (const marker of IN_PROGRESS_MARKERS) {
    if (await lstat(join(ownership.wtGitDir, marker)).then(() => true, () => false)) {
      blockers.push('git_operation_in_progress')
      break
    }
  }

  const unmerged = await runGit(cwd, ['ls-files', '-u', '-z'], { env: ceiling })
  if (!unmerged.ok) blockers.push('git_index_error')
  else if (unmerged.stdout.length > 0) blockers.push('unmerged_index')

  const flags = await runGit(cwd, ['ls-files', '-v', '-z'], { env: ceiling })
  if (!flags.ok) {
    blockers.push('git_index_flags_failed')
  } else {
    const entries = flags.stdout.split('\0').filter(Boolean)
    if (entries.some(entry => entry.length >= 2 && (entry[0] === 'S' || (entry[0]! >= 'a' && entry[0]! <= 'z')))) {
      blockers.push('special_index_flags')
    }
  }

  const stagedEntries = await runGit(cwd, ['ls-files', '--stage', '-z'], { env: ceiling })
  if (!stagedEntries.ok) blockers.push('git_stage_check_failed')
  else if (findGitlinkInStageOutput(stagedEntries.stdout)) blockers.push('contains_submodules')

  const headRes = await runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], { env: ceiling })
  const headSha = headRes.ok ? headRes.stdout.trim() : null
  const headTreeRes = headSha ? await runGit(cwd, ['rev-parse', '--verify', 'HEAD^{tree}'], { env: ceiling }) : undefined
  const headTree = headTreeRes?.ok ? headTreeRes.stdout.trim() : undefined
  if (!headSha || !headTree) blockers.push('unresolvable_head')

  const branch = await readWorktreeBranch(cwd)
  const detached = headSha !== null && branch === null

  const submodRes = await runGit(cwd, ['submodule', 'status'], { env: ceiling })
  if (!submodRes.ok) blockers.push('submodule_check_failed')
  else if (submodRes.stdout.trim().length > 0) blockers.push('contains_submodules')

  const dirsRes = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '--directory', '-z'], { env: ceiling })
  if (!dirsRes.ok) {
    blockers.push('git_ls_files_failed')
  } else {
    const dirCandidates = dirsRes.stdout.split('\0').filter(item => item.endsWith('/'))
    const nested = await scanUntrackedDirsForNestedGit(cwd, dirCandidates)
    if (nested.nestedPath) blockers.push('nested_git_repo')
    if (nested.scanError) blockers.push('untracked_scan_failed')
  }

  const stagedRes = headSha ? await runGit(cwd, ['diff', '--cached', '--name-only', '-z', 'HEAD'], { env: ceiling }) : undefined
  if (headSha && !stagedRes?.ok) blockers.push('git_diff_failed')
  const stagedPaths = stagedRes?.ok ? stagedRes.stdout.split('\0').filter(Boolean) : []

  const unstagedRes = await runGit(cwd, ['diff', '--name-only', '-z'], { env: ceiling })
  if (!unstagedRes.ok) blockers.push('git_diff_failed')
  const unstagedPaths = unstagedRes.ok ? unstagedRes.stdout.split('\0').filter(Boolean) : []

  const untrackedRes = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], { env: ceiling })
  if (!untrackedRes.ok) blockers.push('git_ls_files_failed')
  const untrackedPaths = untrackedRes.ok ? untrackedRes.stdout.split('\0').filter(Boolean) : []

  let untrackedCount = 0
  let untrackedBytes = 0
  for (const relPath of untrackedPaths) {
    let st
    try { st = await lstat(join(cwd, relPath)) } catch { blockers.push('untracked_stat_failed'); continue }
    if (st.isDirectory()) {
      const nested = await scanUntrackedDirsForNestedGit(cwd, [relPath])
      blockers.push(nested.nestedPath ? 'nested_git_repo' : 'untracked_directory_entry')
      continue
    }
    untrackedCount++
    untrackedBytes += st.size
  }

  const touchedPaths = [...new Set([...stagedPaths, ...unstagedPaths, ...untrackedPaths])]
  if (touchedPaths.length > 0) {
    const attrRes = await runGit(cwd, ['check-attr', '-z', '--stdin', 'filter'], {
      env: ceiling,
      input: `${touchedPaths.join('\0')}\0`,
    })
    if (!attrRes.ok) {
      blockers.push('git_attr_check_failed')
    } else {
      const parts = attrRes.stdout.split('\0')
      for (let i = 0; i + 2 < parts.length; i += 3) {
        if (parts[i + 2] === 'lfs') { blockers.push('lfs_dirty_files'); break }
      }
    }
  }

  if (untrackedBytes > maxSnapshotBytes) blockers.push('snapshot_too_large')

  const mainRef = await resolveMainRef(ownership.commonGitDir)
  let aheadMain: number | undefined
  let behindMain: number | undefined
  let headReachableFromMain: boolean | undefined
  if (headSha && mainRef) {
    const anc = await runGit(ownership.commonGitDir, ['--git-dir', ownership.commonGitDir, 'merge-base', '--is-ancestor', headSha, mainRef.sha])
    if (anc.ok) headReachableFromMain = true
    else if (anc.code === 1) headReachableFromMain = false
    else blockers.push('git_reachability_failed')

    const counts = await runGit(ownership.commonGitDir, ['--git-dir', ownership.commonGitDir, 'rev-list', '--left-right', '--count', `${mainRef.sha}...${headSha}`])
    if (counts.ok) {
      const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number)
      if (Number.isFinite(behind) && Number.isFinite(ahead)) { behindMain = behind; aheadMain = ahead }
    }
  }

  return {
    ownership,
    headTree,
    mainRef,
    probe: {
      probedAt,
      exists: true,
      directoryBytes,
      managedRepo: ownership.managedRepo,
      commonGitDir: ownership.commonGitDir,
      ownershipOk: ownership.ok,
      blockers: [...new Set(blockers)],
      branch,
      detached,
      headSha,
      ...(aheadMain !== undefined ? { aheadMain } : {}),
      ...(behindMain !== undefined ? { behindMain } : {}),
      ...(headReachableFromMain !== undefined ? { headReachableFromMain } : {}),
      stagedCount: stagedPaths.length,
      unstagedCount: unstagedPaths.length,
      untrackedCount,
      untrackedBytes,
    },
  }
}

export interface CreateSnapshotOptions {
  ticketId: string
  generation: number
  operationId: string
  directory: string
  workRoot: string
  snapshotsRoot: string
  endedOutcome?: string
  endedAssignmentId?: string
  maxSnapshotBytes?: number
}

/**
 * Captures an immutable generation snapshot (dual-tree `indexTree` + `wipTree` + CAS prerequisite keep-ref + verified bundle)
 * without mutating the live worktree. Recovery mode and overlay manifest are derived strictly from the frozen Git trees.
 */
export async function createWorktreeSnapshot(options: CreateSnapshotOptions): Promise<{ plan: RecoveryPlan; inspected: InspectedWorktree }> {
  const maxBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES
  const inspected = await inspectWorktree(options.directory, options.workRoot, maxBytes)
  const { probe, ownership, headTree, mainRef } = inspected
  if (!probe.exists || !ownership.ok || !ownership.realDir || !ownership.wtGitDir || !ownership.commonGitDir || !ownership.managedRepo) {
    throw new Error(`Worktree failed ownership verification: ${probe.blockers.join(', ') || 'unknown'}`)
  }
  if (probe.blockers.length > 0) {
    throw new Error(`Worktree cannot be safely dehydrated: ${probe.blockers.join(', ')}`)
  }
  const headSha = probe.headSha!
  const cwd = ownership.realDir
  const commonGitDir = ownership.commonGitDir
  const createdAt = new Date().toISOString()

  const ticketSnapRoot = join(options.snapshotsRoot, options.ticketId)
  await mkdir(ticketSnapRoot, { recursive: true, mode: 0o700 })
  const stagingDir = join(ticketSnapRoot, `.tmp-${options.operationId}`)
  const finalDir = join(ticketSnapRoot, `gen-${options.generation}`)
  await rm(stagingDir, { recursive: true, force: true })
  await mkdir(stagingDir, { recursive: true, mode: 0o700 })

  const tmpIndex = join(stagingDir, 'tmp.index')
  const tempRefs: string[] = []
  let keepRefCreatedByUs: string | undefined

  try {
    // Freeze exact indexTree & wipTree FIRST; derive mode & overlay manifest strictly from these frozen trees!
    const { indexTree, wipTree, gitlinkPath } = await captureDualTrees(cwd, ownership.wtGitDir, tmpIndex)
    if (gitlinkPath) {
      throw new Error(`Worktree contains unsupported gitlink / nested git repository at ${gitlinkPath}`)
    }

    const hasIndexChanges = indexTree !== headTree
    const hasWorktreeChanges = wipTree !== indexTree
    const headReachableFromMain = probe.headReachableFromMain === true
    const hasUnmergedCommits = !headReachableFromMain

    const treeDiff = headTree && wipTree !== headTree
      ? await deriveAddedEntriesFromFrozenTrees(commonGitDir, headTree, wipTree)
      : { allAdded: true, entries: [] as UntrackedEntry[] }

    let mode: RecoveryMode
    let overlayManifest: UntrackedEntry[] | undefined
    if (headReachableFromMain && !hasIndexChanges && !hasWorktreeChanges) {
      mode = 'fresh_main'
    } else if (options.endedOutcome === 'merged' && headReachableFromMain && !hasIndexChanges && treeDiff.allAdded && treeDiff.entries.length > 0) {
      mode = 'fresh_main_plus_untracked'
      overlayManifest = treeDiff.entries
    } else {
      mode = 'from_snapshot_head'
    }

    if (mode === 'fresh_main') {
      await rm(stagingDir, { recursive: true, force: true })
      const plan: RecoveryPlan = {
        mode,
        generation: options.generation,
        createdAt,
        ...(options.endedOutcome ? { endedOutcome: options.endedOutcome } : {}),
        ...(options.endedAssignmentId ? { endedAssignmentId: options.endedAssignmentId } : {}),
        managedRepo: ownership.managedRepo,
        commonGitDir,
        branch: probe.branch ?? null,
        headSha,
        baseSha: mainRef?.sha ?? headSha,
        indexTree,
        wipTree,
        hasUnmergedCommits: false,
        hasIndexChanges: false,
        hasWorktreeChanges: false,
        untrackedCount: 0,
        isUniqueCopy: false,
      }
      return { plan, inspected }
    }

    const indexCommitRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'commit-tree', indexTree, '-p', headSha, '-m', 'dsh-snapshot-index'])
    if (!indexCommitRes.ok) throw new Error(`commit-tree index failed: ${failMessage(indexCommitRes, 'commit-tree index')}`)
    const indexCommit = indexCommitRes.stdout.trim()

    const wipCommitRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'commit-tree', wipTree, '-p', headSha, '-m', 'dsh-snapshot-wip'])
    if (!wipCommitRes.ok) throw new Error(`commit-tree wip failed: ${failMessage(wipCommitRes, 'commit-tree wip')}`)
    const wipCommit = wipCommitRes.stdout.trim()

    let baseSha: string | null = null
    if (headReachableFromMain) {
      baseSha = headSha
    } else if (mainRef) {
      const mb = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'merge-base', headSha, mainRef.sha])
      if (mb.ok && mb.stdout.trim()) baseSha = mb.stdout.trim()
    }

    // CAS keep-ref creation: never overwrite or delete a pre-existing pin owned by another plan.
    const baseKeepRef = baseSha ? `refs/dsh-keep/${options.ticketId}/gen-${options.generation}` : undefined
    if (baseSha && baseKeepRef) {
      const pinRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', baseKeepRef, baseSha, ZERO_OID])
      if (pinRes.ok) {
        keepRefCreatedByUs = baseKeepRef
      } else {
        const existingPin = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'rev-parse', '--verify', baseKeepRef])
        if (!existingPin.ok || existingPin.stdout.trim() !== baseSha) {
          throw new SnapshotConflictError(`Keep-ref ${baseKeepRef} already exists with a different OID`)
        }
      }
    }

    const refPrefix = `refs/dsh-snap/${options.operationId}`
    const refsToPin: [string, string][] = mode === 'fresh_main_plus_untracked'
      ? [[`${refPrefix}/wip`, wipCommit]]
      : [
          ...(baseSha !== headSha ? [[`${refPrefix}/head`, headSha] as [string, string]] : []),
          [`${refPrefix}/index`, indexCommit],
          [`${refPrefix}/wip`, wipCommit],
        ]

    for (const [refName, oid] of refsToPin) {
      const upd = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', refName, oid])
      if (!upd.ok) throw new Error(`Failed to create temp snapshot ref ${refName}: ${failMessage(upd, 'update-ref')}`)
      tempRefs.push(refName)
    }

    const stagingBundle = join(stagingDir, 'snapshot.bundle')
    const bundleArgs = ['--git-dir', commonGitDir, 'bundle', 'create', stagingBundle, ...(baseSha ? [`^${baseSha}`] : []), ...refsToPin.map(([name]) => name)]
    const bundleRes = await runGit(commonGitDir, bundleArgs)
    if (!bundleRes.ok) throw new Error(`git bundle create failed: ${failMessage(bundleRes, 'bundle create')}`)

    const bundleBytes = (await stat(stagingBundle)).size
    if (bundleBytes > maxBytes) {
      throw new Error(`Snapshot bundle size (${bundleBytes} bytes) exceeds limit (${maxBytes} bytes)`)
    }

    const verifyRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'bundle', 'verify', stagingBundle])
    if (!verifyRes.ok) throw new Error(`git bundle verify failed: ${failMessage(verifyRes, 'bundle verify')}`)

    const bundleSha256 = await sha256File(stagingBundle)
    const finalBundlePath = join(finalDir, 'snapshot.bundle')

    const plan: RecoveryPlan = {
      mode,
      generation: options.generation,
      createdAt,
      ...(options.endedOutcome ? { endedOutcome: options.endedOutcome } : {}),
      ...(options.endedAssignmentId ? { endedAssignmentId: options.endedAssignmentId } : {}),
      managedRepo: ownership.managedRepo,
      commonGitDir,
      branch: probe.branch ?? null,
      headSha,
      baseSha,
      ...(baseKeepRef ? { baseKeepRef } : {}),
      indexTree,
      wipTree,
      snapshotDir: finalDir,
      bundlePath: finalBundlePath,
      bundleSha256,
      bundleBytes,
      hasUnmergedCommits,
      hasIndexChanges,
      hasWorktreeChanges,
      untrackedCount: overlayManifest ? overlayManifest.length : (probe.untrackedCount ?? 0),
      ...(overlayManifest ? { untrackedManifest: overlayManifest } : {}),
      isUniqueCopy: true,
    }

    const stagingMeta = join(stagingDir, 'meta.json')
    await writeFile(stagingMeta, JSON.stringify({ ...plan, operationId: options.operationId, refPrefix }, null, 2) + '\n', { mode: 0o600 })
    await fsyncFile(stagingBundle)
    await fsyncFile(stagingMeta)
    await fsyncDir(stagingDir)

    if (await pathExistsStrict(finalDir)) {
      const existingMeta = await readFile(join(finalDir, 'meta.json'), 'utf8').then(s => JSON.parse(s) as { operationId?: string; bundleSha256?: string }, () => undefined)
      if (existingMeta?.operationId === options.operationId && existingMeta.bundleSha256 === bundleSha256) {
        await verifySnapshotBundleIntegrity(plan)
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
        keepRefCreatedByUs = undefined
        return { plan, inspected }
      }
      throw new SnapshotConflictError(`Snapshot directory ${finalDir} already exists for a different or unverified operation`)
    }

    await rename(stagingDir, finalDir)
    await fsyncDir(ticketSnapRoot)

    keepRefCreatedByUs = undefined
    return { plan, inspected }
  } catch (error) {
    if (keepRefCreatedByUs && options.generation >= 0) {
      await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', keepRefCreatedByUs]).catch(() => {})
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    throw error
  } finally {
    for (const refName of tempRefs) {
      await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', refName]).catch(() => {})
    }
  }
}

/** Verifies that a committed `RecoveryPlan`'s snapshot bundle, SHA-256 checksum, prerequisites, and common Git repo objects are intact. */
export async function verifySnapshotBundleIntegrity(plan: RecoveryPlan): Promise<void> {
  if (!await pathExistsStrict(plan.commonGitDir)) {
    throw new PreDeleteVerificationError(`Managed repository gitdir is missing: ${plan.commonGitDir}`, 'snapshot_missing')
  }
  if (plan.mode === 'fresh_main') {
    const checkSha = plan.headSha ?? plan.baseSha
    if (!checkSha) throw new PreDeleteVerificationError('fresh_main plan has no headSha/baseSha', 'snapshot_corrupted')
    const obj = await runGit(plan.commonGitDir, ['--git-dir', plan.commonGitDir, 'cat-file', '-e', `${checkSha}^{commit}`])
    if (!obj.ok) throw new PreDeleteVerificationError(`Base commit ${checkSha} is missing from commonGitDir`, 'snapshot_corrupted')
    return
  }
  if (!plan.bundlePath || !plan.bundleSha256) {
    throw new PreDeleteVerificationError('Recovery plan requires a bundle, but bundle metadata is missing', 'snapshot_missing')
  }
  if (!await pathExistsStrict(plan.bundlePath)) {
    throw new PreDeleteVerificationError(`Required snapshot bundle is missing: ${plan.bundlePath}`, 'snapshot_missing')
  }
  const actualSha = await sha256File(plan.bundlePath)
  if (actualSha !== plan.bundleSha256) {
    throw new PreDeleteVerificationError(`Snapshot checksum mismatch for ${plan.bundlePath}`, 'snapshot_corrupted')
  }
  const verifyRes = await runGit(plan.commonGitDir, ['--git-dir', plan.commonGitDir, 'bundle', 'verify', plan.bundlePath])
  if (!verifyRes.ok) {
    throw new PreDeleteVerificationError(`Snapshot bundle verify failed: ${failMessage(verifyRes, 'bundle verify')}`, 'snapshot_corrupted')
  }
  if (plan.baseSha) {
    const baseObj = await runGit(plan.commonGitDir, ['--git-dir', plan.commonGitDir, 'cat-file', '-e', `${plan.baseSha}^{commit}`])
    if (!baseObj.ok) throw new PreDeleteVerificationError(`Bundle prerequisite ${plan.baseSha} is missing from commonGitDir`, 'snapshot_corrupted')
    if (plan.baseKeepRef) {
      const pinCheck = await runGit(plan.commonGitDir, ['--git-dir', plan.commonGitDir, 'rev-parse', '--verify', plan.baseKeepRef])
      if (!pinCheck.ok || pinCheck.stdout.trim() !== plan.baseSha) {
        throw new PreDeleteVerificationError(`Bundle keep-ref ${plan.baseKeepRef} is missing or does not point to ${plan.baseSha}`, 'snapshot_corrupted')
      }
    }
  }
  if (plan.mode === 'from_snapshot_head' && plan.headSha && plan.baseSha === plan.headSha) {
    const headObj = await runGit(plan.commonGitDir, ['--git-dir', plan.commonGitDir, 'cat-file', '-e', `${plan.headSha}^{commit}`])
    if (!headObj.ok) throw new PreDeleteVerificationError(`Pinned head commit ${plan.headSha} is missing from commonGitDir`, 'snapshot_corrupted')
  }
}

/** Verifies bundle integrity and live worktree identity/HEAD/index/WIP before deletion. */
export async function verifySnapshotAndWorktreeBeforeDelete(options: {
  plan: RecoveryPlan
  directory: string
  workRoot: string
}): Promise<{ dirPresent: boolean }> {
  const { plan, directory, workRoot } = options
  await verifySnapshotBundleIntegrity(plan)

  let dirPresent: boolean
  try {
    dirPresent = await pathExistsStrict(directory)
  } catch (error) {
    throw new PreDeleteVerificationError(`Cannot inspect target directory before deletion: ${error instanceof Error ? error.message : String(error)}`, 'pre_delete_drift')
  }
  if (!dirPresent) return { dirPresent: false }

  const ownership = await verifyWorktreeOwnership(directory, workRoot)
  if (!ownership.ok || !ownership.realDir || !ownership.wtGitDir || !ownership.commonGitDir) {
    throw new PreDeleteVerificationError(`Worktree ownership changed before deletion: ${ownership.blockers.join(', ')}`, 'pre_delete_drift')
  }
  if (ownership.commonGitDir !== plan.commonGitDir || ownership.managedRepo !== plan.managedRepo) {
    throw new PreDeleteVerificationError('Worktree repository identity changed before deletion', 'pre_delete_drift')
  }

  const ceiling = { GIT_CEILING_DIRECTORIES: dirname(ownership.realDir) }
  const headRes = await runGit(ownership.realDir, ['rev-parse', '--verify', 'HEAD^{commit}'], { env: ceiling })
  const currentHead = headRes.ok ? headRes.stdout.trim() : null
  if (!currentHead || currentHead !== plan.headSha) {
    throw new PreDeleteVerificationError(`Worktree HEAD drifted (${currentHead ?? 'unresolvable'} != ${plan.headSha})`, 'pre_delete_drift')
  }
  const currentBranch = await readWorktreeBranch(ownership.realDir)
  if (currentBranch !== plan.branch) {
    throw new PreDeleteVerificationError(`Worktree branch drifted (${currentBranch ?? 'detached'} != ${plan.branch ?? 'detached'})`, 'pre_delete_drift')
  }

  const tmpIndex = join(tmpdir(), `dsh-verify-${randomUUID().slice(0, 12)}.index`)
  const { indexTree, wipTree, gitlinkPath } = await captureDualTrees(ownership.realDir, ownership.wtGitDir, tmpIndex)
  if (gitlinkPath) {
    throw new PreDeleteVerificationError(`Unsupported nested git repo appeared before deletion: ${gitlinkPath}`, 'pre_delete_drift')
  }
  if (plan.indexTree && indexTree !== plan.indexTree) {
    throw new PreDeleteVerificationError('Worktree staged index drifted after snapshot approval', 'pre_delete_drift')
  }
  if (plan.wipTree && wipTree !== plan.wipTree) {
    throw new PreDeleteVerificationError('Worktree files or untracked content drifted after snapshot approval', 'pre_delete_drift')
  }
  return { dirPresent: true }
}

async function deleteOwnedBranchCas(options: {
  directory: string
  commonGitDir: string
  branch: string | null
  expectedHeadSha: string | null
  ticketShortName?: string
  ownedBranch?: string
}): Promise<{ branchDeleted: boolean; branchNote?: string }> {
  const { directory, commonGitDir, branch, expectedHeadSha, ticketShortName, ownedBranch } = options
  if (!branch || !expectedHeadSha) return { branchDeleted: false }
  const dirName = basename(directory)
  const ownsBranch = (!!ownedBranch && branch === ownedBranch)
    || (!!ticketShortName && (branch === `agent/${ticketShortName}` || branch === ticketShortName))
    || branch === `agent/${dirName}`
  if (!ownsBranch) return { branchDeleted: false, branchNote: `kept non-ticket branch ${branch}` }

  const listRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'worktree', 'list', '--porcelain'])
  if (!listRes.ok) return { branchDeleted: false, branchNote: `worktree list failed; kept branch ${branch}` }
  if (parseWorktreeList(listRes.stdout).some(stanza => stanza.branch === `refs/heads/${branch}`)) {
    return { branchDeleted: false, branchNote: `branch ${branch} is checked out elsewhere` }
  }
  if (/^0+$/.test(expectedHeadSha)) {
    return { branchDeleted: false, branchNote: `refused CAS branch delete with zero OID for ${branch}` }
  }
  const cas = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', `refs/heads/${branch}`, expectedHeadSha])
  return cas.ok
    ? { branchDeleted: true }
    : { branchDeleted: false, branchNote: `branch ${branch} tip changed or absent (${failMessage(cas, 'cas delete skipped')})` }
}

/**
 * Single atomic verify-and-remove operation (run under ONE repo lock).
 * When `dirPresent === false` (strict `ENOENT`), skips directory deletion entirely and only performs branch CAS cleanup.
 */
export async function verifyAndRemoveWorktree(options: {
  plan: RecoveryPlan
  directory: string
  workRoot: string
  ticketShortName?: string
  ownedBranch?: string
}): Promise<{ dirRemoved: boolean; branchDeleted: boolean; branchNote?: string }> {
  const { plan, directory, workRoot, ticketShortName, ownedBranch } = options
  const { dirPresent } = await verifySnapshotAndWorktreeBeforeDelete({ plan, directory, workRoot })
  if (dirPresent) {
    const rmRes = await runGit(plan.commonGitDir, ['--git-dir', plan.commonGitDir, 'worktree', 'remove', '--force', directory])
    if (!rmRes.ok) throw new Error(`git worktree remove failed: ${failMessage(rmRes, 'worktree remove')}`)
  }
  const branchRes = await deleteOwnedBranchCas({
    directory,
    commonGitDir: plan.commonGitDir,
    branch: plan.branch,
    expectedHeadSha: plan.headSha,
    ticketShortName,
    ownedBranch,
  })
  return { dirRemoved: dirPresent, ...branchRes }
}

/** Direct low-level removal helper (strict ENOENT check + owned branch CAS). */
export async function removeWorktreeAndBranch(options: {
  directory: string
  commonGitDir: string
  branch: string | null
  expectedHeadSha: string | null
  ticketShortName?: string
  ownedBranch?: string
}): Promise<{ branchDeleted: boolean; branchNote?: string }> {
  if (await pathExistsStrict(options.directory)) {
    const rmRes = await runGit(options.commonGitDir, ['--git-dir', options.commonGitDir, 'worktree', 'remove', '--force', options.directory])
    if (!rmRes.ok) throw new Error(`git worktree remove failed: ${failMessage(rmRes, 'worktree remove')}`)
  }
  return deleteOwnedBranchCas(options)
}

async function deleteBaseKeepRef(commonGitDir: string, baseKeepRef?: string): Promise<void> {
  if (!baseKeepRef || !baseKeepRef.startsWith('refs/dsh-keep/')) return
  await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', baseKeepRef]).catch(() => {})
}

export async function removeSnapshotFiles(entry: { snapshotDir: string; commonGitDir: string; baseKeepRef?: string }): Promise<void> {
  await rm(entry.snapshotDir, { recursive: true, force: true })
  await deleteBaseKeepRef(entry.commonGitDir, entry.baseKeepRef)
}

/** Cleans up ONLY the unpublished `.tmp-<operationId>` staging directory (never removes a published `gen-<n>` snapshot). */
export async function cleanupStagingSnapshot(snapshotsRoot: string, ticketId: string, operationId: string): Promise<void> {
  const stagingDir = join(snapshotsRoot, ticketId, `.tmp-${operationId}`)
  await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
}

export interface RestoreOptions {
  plan: RecoveryPlan
  directory: string
  operationId: string
  ticketShortName?: string
  fetchOrigin?: boolean
}

function validateSafeRelativePath(relPath: string): void {
  if (!relPath || isAbsolute(relPath)) throw new RestoreConflictError(`Unsafe untracked path: ${relPath}`, [relPath])
  const parts = relPath.split(/[\\/]/)
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) {
    throw new RestoreConflictError(`Unsafe untracked path: ${relPath}`, [relPath])
  }
}

async function assertNoSymlinkAncestors(root: string, relPath: string): Promise<void> {
  const parts = relPath.split('/').slice(0, -1)
  let cursor = root
  for (const part of parts) {
    cursor = join(cursor, part)
    const st = await lstat(cursor).catch(() => undefined)
    if (!st) break
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new RestoreConflictError(`Ancestor path collision while restoring ${relPath}`, [relPath])
    }
  }
}

/**
 * Deterministically rehydrates a reclaimed worktree directory according to its committed `RecoveryPlan`.
 * Throws `SnapshotIntegrityError` if a required snapshot is missing or corrupted (never silently creates an empty dir).
 * Rolls back a half-created worktree created during THIS call on error while preserving the snapshot bundle intact.
 */
export async function restoreWorktree(options: RestoreOptions): Promise<void> {
  const { plan, directory, operationId, ticketShortName, fetchOrigin = true } = options
  if (await pathExistsStrict(directory)) {
    throw new Error(`Target worktree directory already exists: ${directory}`)
  }
  await mkdir(dirname(directory), { recursive: true })
  const commonGitDir = plan.commonGitDir
  if (!await pathExistsStrict(commonGitDir)) {
    throw new SnapshotIntegrityError(`Managed repository gitdir is missing: ${commonGitDir}`)
  }

  const branchName = plan.branch ?? (ticketShortName ? `agent/${ticketShortName}` : null)

  if (plan.mode === 'fresh_main') {
    await createFreshMainWorktree(commonGitDir, directory, branchName, fetchOrigin)
    return
  }

  if (!plan.bundlePath || !plan.bundleSha256) {
    throw new SnapshotIntegrityError('Recovery plan requires a snapshot bundle, but bundle metadata is missing')
  }
  if (!await pathExistsStrict(plan.bundlePath)) {
    throw new SnapshotIntegrityError(`Required snapshot bundle is missing: ${plan.bundlePath}`)
  }
  const actualSha = await sha256File(plan.bundlePath)
  if (actualSha !== plan.bundleSha256) {
    throw new SnapshotIntegrityError(`Snapshot checksum mismatch for ${plan.bundlePath}`)
  }

  const headsRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'bundle', 'list-heads', plan.bundlePath])
  if (!headsRes.ok) throw new SnapshotIntegrityError(`Cannot inspect snapshot bundle: ${failMessage(headsRes, 'bundle list-heads')}`)
  const bundleHeads = new Map<string, string>()
  for (const line of headsRes.stdout.split(/\r?\n/).filter(Boolean)) {
    const [oid, ref] = line.trim().split(/\s+/)
    if (oid && ref) bundleHeads.set(ref, oid)
  }
  const findBundleRef = (suffix: string): string | undefined => [...bundleHeads.keys()].find(ref => ref.endsWith(`/${suffix}`))

  const restorePrefix = `refs/dsh-restore/${operationId}`
  const cleanupRefs: string[] = []
  let createdInThisCall: { branch: string | null; branchCreated: boolean; expectedBranchSha: string | null } | undefined

  try {
    if (plan.mode === 'from_snapshot_head') {
      const headRef = findBundleRef('head'), indexRef = findBundleRef('index'), wipRef = findBundleRef('wip')
      const needsBundledHead = plan.baseSha !== plan.headSha
      if ((needsBundledHead && !headRef) || !indexRef || !wipRef || !plan.headSha) {
        throw new SnapshotIntegrityError('Snapshot bundle is missing required head/index/wip refs')
      }

      let branchOldOid = ZERO_OID
      let branchCreated = false
      if (plan.branch) {
        const listRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'worktree', 'list', '--porcelain'])
        if (!listRes.ok) throw new Error(`git worktree list failed: ${failMessage(listRes, 'worktree list')}`)
        if (parseWorktreeList(listRes.stdout).some(s => s.branch === `refs/heads/${plan.branch}`)) {
          throw new BranchConflictError(`Branch ${plan.branch} is already checked out in another worktree`)
        }
        const existingBranch = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'rev-parse', '--verify', `refs/heads/${plan.branch}`])
        if (existingBranch.ok) {
          const tip = existingBranch.stdout.trim()
          if (tip !== plan.headSha) {
            throw new BranchConflictError(`Branch ${plan.branch} already exists at ${tip}, expected ${plan.headSha}`)
          }
          branchOldOid = tip
        }
      }

      const fetchSpecs = [
        ...(headRef ? [`${headRef}:${restorePrefix}/head`] : []),
        `${indexRef}:${restorePrefix}/index`,
        `${wipRef}:${restorePrefix}/wip`,
      ]
      const fetchRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'fetch', '--no-tags', plan.bundlePath, ...fetchSpecs])
      if (!fetchRes.ok) throw new SnapshotIntegrityError(`Failed to fetch snapshot bundle: ${failMessage(fetchRes, 'bundle fetch')}`)
      cleanupRefs.push(...(headRef ? [`${restorePrefix}/head`] : []), `${restorePrefix}/index`, `${restorePrefix}/wip`)

      const headCheck = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'rev-parse', '--verify', headRef ? `${restorePrefix}/head` : `${plan.headSha}^{commit}`])
      if (!headCheck.ok || headCheck.stdout.trim() !== plan.headSha) {
        throw new SnapshotIntegrityError(`Restored HEAD ${headCheck.stdout.trim() || 'missing'} does not match expected ${plan.headSha}`)
      }

      if (plan.branch) {
        const upd = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', `refs/heads/${plan.branch}`, plan.headSha, branchOldOid])
        if (!upd.ok) throw new BranchConflictError(`Concurrent branch change detected for ${plan.branch}: ${failMessage(upd, 'update-ref cas')}`)
        branchCreated = branchOldOid === ZERO_OID
        const add = await runGit(commonGitDir, ['--git-dir', commonGitDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', directory, plan.branch])
        if (!add.ok) {
          if (branchCreated) await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', `refs/heads/${plan.branch}`, plan.headSha]).catch(() => {})
          throw new Error(`git worktree add failed: ${failMessage(add, 'worktree add')}`)
        }
      } else {
        const add = await runGit(commonGitDir, ['--git-dir', commonGitDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', directory, plan.headSha])
        if (!add.ok) throw new Error(`git worktree add --detach failed: ${failMessage(add, 'worktree add')}`)
      }
      createdInThisCall = { branch: plan.branch, branchCreated, expectedBranchSha: plan.headSha }

      const ceiling = { GIT_CEILING_DIRECTORIES: dirname(directory) }
      const rtWork = await runGit(directory, ['-c', 'core.hooksPath=/dev/null', 'read-tree', '-m', '-u', 'HEAD', `${restorePrefix}/wip`], { env: ceiling })
      if (!rtWork.ok) throw new Error(`git read-tree wip failed: ${failMessage(rtWork, 'read-tree wip')}`)
      const rtIdx = await runGit(directory, ['-c', 'core.hooksPath=/dev/null', 'read-tree', '--reset', `${restorePrefix}/index`], { env: ceiling })
      if (!rtIdx.ok) throw new Error(`git read-tree index failed: ${failMessage(rtIdx, 'read-tree index')}`)

      const verifiedHead = await runGit(directory, ['rev-parse', 'HEAD'], { env: ceiling })
      const verifiedIdx = await runGit(directory, ['write-tree'], { env: ceiling })
      if (!verifiedHead.ok || verifiedHead.stdout.trim() !== plan.headSha) {
        throw new SnapshotIntegrityError('Post-restore HEAD verification failed')
      }
      if (plan.indexTree && (!verifiedIdx.ok || verifiedIdx.stdout.trim() !== plan.indexTree)) {
        throw new SnapshotIntegrityError('Post-restore index verification failed')
      }
      createdInThisCall = undefined
      return
    }

    if (plan.mode === 'fresh_main_plus_untracked') {
      const wipRef = findBundleRef('wip')
      if (!wipRef) throw new SnapshotIntegrityError('Snapshot bundle is missing required wip ref')
      const fetchRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'fetch', '--no-tags', plan.bundlePath, `${wipRef}:${restorePrefix}/wip`])
      if (!fetchRes.ok) throw new SnapshotIntegrityError(`Failed to fetch untracked snapshot bundle: ${failMessage(fetchRes, 'bundle fetch')}`)
      cleanupRefs.push(`${restorePrefix}/wip`)

      const created = await createFreshMainWorktree(commonGitDir, directory, branchName, fetchOrigin)
      createdInThisCall = { branch: created.branch, branchCreated: created.branchCreated, expectedBranchSha: created.headSha }

      // Prefer frozen tree diff if plan was saved with headSha/wipTree; fall back to stored manifest for compatibility.
      let manifest = plan.untrackedManifest
      if (!manifest && plan.headSha && plan.wipTree) {
        const headTreeRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'rev-parse', '--verify', `${plan.headSha}^{tree}`])
        if (headTreeRes.ok) {
          const derived = await deriveAddedEntriesFromFrozenTrees(commonGitDir, headTreeRes.stdout.trim(), plan.wipTree)
          if (!derived.allAdded) throw new SnapshotIntegrityError('Frozen snapshot tree contains non-added tracked changes incompatible with overlay restore')
          manifest = derived.entries
        }
      }
      manifest ??= []

      const conflicts: string[] = []
      const toWrite: UntrackedEntry[] = []
      const ceiling = { GIT_CEILING_DIRECTORIES: dirname(directory) }

      for (const entry of manifest) {
        validateSafeRelativePath(entry.path)
        await assertNoSymlinkAncestors(directory, entry.path)
        const target = join(directory, entry.path)
        const existing = await lstat(target).catch(() => undefined)
        if (existing) {
          if (existing.isDirectory() || existing.isSymbolicLink() !== (entry.kind === 'symlink')) {
            conflicts.push(entry.path); continue
          }
          let existingOid = ''
          if (existing.isSymbolicLink()) {
            const hashed = await runGit(directory, ['hash-object', '--stdin'], { env: ceiling, input: await readlink(target) })
            existingOid = hashed.ok ? hashed.stdout.trim() : ''
          } else {
            const hashed = await runGit(directory, ['hash-object', '--', entry.path], { env: ceiling })
            existingOid = hashed.ok ? hashed.stdout.trim() : ''
          }
          const existingMode = existing.isSymbolicLink() ? '120000' : (existing.mode & 0o111) ? '100755' : '100644'
          if (existingOid !== entry.oid || existingMode !== entry.mode) conflicts.push(entry.path)
          continue
        }
        toWrite.push(entry)
      }

      if (conflicts.length > 0) {
        throw new RestoreConflictError(`Untracked file path conflict against latest main: ${conflicts.join(', ')}`, conflicts)
      }

      for (const entry of toWrite) {
        const target = join(directory, entry.path)
        await mkdir(dirname(target), { recursive: true })
        const blob = await runGitBuffer(commonGitDir, ['--git-dir', commonGitDir, 'cat-file', 'blob', entry.oid])
        if (entry.kind === 'symlink') {
          await symlink(blob.toString('utf8'), target)
        } else {
          await writeFile(target, blob)
          if (entry.mode === '100755') await chmod(target, 0o755)
        }
      }
      createdInThisCall = undefined
      return
    }
  } catch (error) {
    if (createdInThisCall) {
      await runGit(commonGitDir, ['--git-dir', commonGitDir, 'worktree', 'remove', '--force', directory]).catch(() => {})
      if (createdInThisCall.branchCreated && createdInThisCall.branch && createdInThisCall.expectedBranchSha) {
        await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', `refs/heads/${createdInThisCall.branch}`, createdInThisCall.expectedBranchSha]).catch(() => {})
      }
    }
    throw error
  } finally {
    for (const refName of cleanupRefs) {
      await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', refName]).catch(() => {})
    }
  }
}

async function createFreshMainWorktree(
  commonGitDir: string,
  directory: string,
  branchName: string | null,
  fetchOrigin: boolean,
): Promise<{ branch: string | null; branchCreated: boolean; headSha: string }> {
  if (fetchOrigin) {
    const hasOrigin = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'remote', 'get-url', 'origin'])
    if (hasOrigin.ok) {
      await runGit(commonGitDir, ['--git-dir', commonGitDir, 'fetch', '--no-tags', 'origin'], { timeoutMs: GIT_FETCH_TIMEOUT_MS })
    }
  }
  const main = await resolveMainRef(commonGitDir)
  if (!main) throw new Error(`Cannot resolve main ref in ${commonGitDir}`)

  if (!branchName) {
    const add = await runGit(commonGitDir, ['--git-dir', commonGitDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', directory, main.sha])
    if (!add.ok) throw new Error(`git worktree add --detach failed: ${failMessage(add, 'worktree add')}`)
    return { branch: null, branchCreated: false, headSha: main.sha }
  }

  const listRes = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'worktree', 'list', '--porcelain'])
  if (!listRes.ok) throw new Error(`git worktree list failed: ${failMessage(listRes, 'worktree list')}`)
  if (parseWorktreeList(listRes.stdout).some(s => s.branch === `refs/heads/${branchName}`)) {
    throw new BranchConflictError(`Branch ${branchName} is already checked out in another worktree`)
  }
  const existingBranch = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'rev-parse', '--verify', `refs/heads/${branchName}`])
  if (existingBranch.ok) {
    const oldTip = existingBranch.stdout.trim()
    if (oldTip !== main.sha) {
      const anc = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'merge-base', '--is-ancestor', oldTip, main.sha])
      if (!anc.ok) throw new BranchConflictError(`Local branch ${branchName} has unmerged commits at ${oldTip}; refusing to overwrite`)
      const upd = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', `refs/heads/${branchName}`, main.sha, oldTip])
      if (!upd.ok) throw new BranchConflictError(`Concurrent branch change detected for ${branchName}: ${failMessage(upd, 'update-ref')}`)
    }
    const add = await runGit(commonGitDir, ['--git-dir', commonGitDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', directory, branchName])
    if (!add.ok) throw new Error(`git worktree add failed: ${failMessage(add, 'worktree add')}`)
    return { branch: branchName, branchCreated: false, headSha: main.sha }
  }

  const createRef = await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', `refs/heads/${branchName}`, main.sha, ZERO_OID])
  if (!createRef.ok) throw new BranchConflictError(`Concurrent branch creation detected for ${branchName}: ${failMessage(createRef, 'update-ref')}`)
  const add = await runGit(commonGitDir, ['--git-dir', commonGitDir, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', directory, branchName])
  if (!add.ok) {
    await runGit(commonGitDir, ['--git-dir', commonGitDir, 'update-ref', '-d', `refs/heads/${branchName}`, main.sha]).catch(() => {})
    throw new Error(`git worktree add failed: ${failMessage(add, 'worktree add')}`)
  }
  return { branch: branchName, branchCreated: true, headSha: main.sha }
}

export function relativeIfInside(root: string, target: string): string {
  const rel = relative(root, target)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : target
}
