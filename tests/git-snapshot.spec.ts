import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BranchConflictError,
  PreDeleteVerificationError,
  RestoreConflictError,
  SnapshotConflictError,
  SnapshotIntegrityError,
  createWorktreeSnapshot,
  inspectWorktree,
  removeSnapshotFiles,
  removeWorktreeAndBranch,
  restoreWorktree,
  setSnapshotFsHooks,
  verifyAndRemoveWorktree,
  verifySnapshotAndWorktreeBeforeDelete,
  verifyWorktreeOwnership,
} from '../src/executor/git-snapshot.ts'

const roots: string[] = []
afterEach(() => {
  setSnapshotFsHooks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const git = (cwd: string, args: string[], env: Record<string, string> = {}) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'bot',
    GIT_AUTHOR_EMAIL: 'bot@test',
    GIT_COMMITTER_NAME: 'bot',
    GIT_COMMITTER_EMAIL: 'bot@test',
    ...env,
  },
}).trim()

function setupRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-git-snap-')))
  roots.push(root)
  const remote = join(root, 'remote.git')
  const base = join(root, 'base')
  const workRoot = join(root, 'work')
  const snapshots = join(root, 'snapshots')
  mkdirSync(workRoot, { recursive: true })
  mkdirSync(snapshots, { recursive: true })
  git(root, ['init', '--bare', remote])
  git(root, ['clone', remote, base])
  writeFileSync(join(base, '.gitignore'), '.venv/\n*.pyc\n')
  writeFileSync(join(base, 'three-way.txt'), 'HEAD version\n')
  writeFileSync(join(base, 'delete-me.txt'), 'will be deleted\n')
  git(base, ['add', '-A'])
  git(base, ['commit', '-m', 'init'])
  const defaultBranch = git(base, ['branch', '--show-current'])
  git(base, ['push', '-u', 'origin', defaultBranch])
  git(remote, ['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`])
  git(base, ['remote', 'set-head', 'origin', '-a'])
  return { root, remote, base, workRoot, snapshots, defaultBranch }
}

describe('git-snapshot ownership & admission', () => {
  it('blocks parent-tracked submodules (ai520 + risk-agents layout) and non-linked dirs', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-parent-layout-')))
    roots.push(root)
    const subRemote = join(root, 'sub.git')
    git(root, ['init', '--bare', subRemote])
    const subSeed = join(root, 'sub-seed')
    git(root, ['clone', subRemote, subSeed])
    writeFileSync(join(subSeed, 'README.md'), 'sub\n')
    git(subSeed, ['add', '.'])
    git(subSeed, ['commit', '-m', 'sub init'])
    git(subSeed, ['push', '-u', 'origin', git(subSeed, ['branch', '--show-current'])])

    const workRoot = join(root, 'work')
    git(root, ['init', workRoot])
    writeFileSync(join(workRoot, '.gitignore'), '/*\n!/risk-agents\n')
    git(workRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subRemote, 'risk-agents'])
    git(workRoot, ['commit', '-m', 'add submodule'])

    // Attempting to verify the submodule itself MUST fail with parent_tracked_entry.
    const subCheck = await verifyWorktreeOwnership(join(workRoot, 'risk-agents'), workRoot)
    expect(subCheck.ok).toBe(false)
    expect(subCheck.blockers).toContain('parent_tracked_entry')

    // A linked worktree of the submodule created at the same first-level depth MUST pass!
    const wt = join(workRoot, 'fix-demo-111111111111')
    git(join(workRoot, 'risk-agents'), ['worktree', 'add', '-b', 'agent/fix-demo-111111111111', wt])
    const wtCheck = await verifyWorktreeOwnership(wt, workRoot)
    expect(wtCheck.ok).toBe(true)
    expect(wtCheck.managedRepo).toBe(realpathSync(join(workRoot, 'risk-agents')))
  })

  it('rejects in-progress git ops, nested git repos, and oversized untracked files', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'dirty-ops-111111111111')
    git(f.base, ['worktree', 'add', '-b', 'agent/dirty-ops-111111111111', wt, 'origin/HEAD'])
    // Nested untracked repo
    const nested = join(wt, 'nested')
    git(wt, ['init', nested])
    writeFileSync(join(nested, 'x.txt'), 'x')
    let inspected = await inspectWorktree(wt, f.workRoot)
    expect(inspected.probe.blockers).toContain('nested_git_repo')
    rmSync(nested, { recursive: true, force: true })

    // In-progress merge & rebase markers
    const wtGitDir = git(wt, ['rev-parse', '--git-dir'])
    const headSha = git(wt, ['rev-parse', 'HEAD'])
    writeFileSync(join(wtGitDir, 'MERGE_HEAD'), headSha + '\n')
    inspected = await inspectWorktree(wt, f.workRoot)
    expect(inspected.probe.blockers).toContain('git_operation_in_progress')
    unlinkSync(join(wtGitDir, 'MERGE_HEAD'))

    // Stale REBASE_HEAD left behind after `rebase (finish)` must NOT false-positive,
    // while an actual `rebase-merge` directory MUST still block.
    writeFileSync(join(wtGitDir, 'REBASE_HEAD'), headSha + '\n')
    inspected = await inspectWorktree(wt, f.workRoot)
    expect(inspected.probe.blockers).not.toContain('git_operation_in_progress')
    mkdirSync(join(wtGitDir, 'rebase-merge'))
    inspected = await inspectWorktree(wt, f.workRoot)
    expect(inspected.probe.blockers).toContain('git_operation_in_progress')
    rmSync(join(wtGitDir, 'rebase-merge'), { recursive: true, force: true })
    unlinkSync(join(wtGitDir, 'REBASE_HEAD'))

    // Size limit blocker
    writeFileSync(join(wt, 'big.bin'), Buffer.alloc(4096, 1))
    inspected = await inspectWorktree(wt, f.workRoot, 1024)
    expect(inspected.probe.blockers).toContain('snapshot_too_large')
  })
})

describe('git-snapshot dual-tree dehydrate & rehydrate', () => {
  it('preserves three-way file state (HEAD != index != worktree), deletions, Chinese/binary/exec/symlink untracked, and unmerged commits', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'complex-111111111111')
    const branch = 'agent/complex-111111111111'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])

    // Unmerged local commit
    writeFileSync(join(wt, 'committed.txt'), 'unmerged commit\n')
    git(wt, ['add', 'committed.txt'])
    git(wt, ['commit', '-m', 'local unmerged commit'])
    const headSha = git(wt, ['rev-parse', 'HEAD'])

    // Stage version B, then modify working tree to version C!
    writeFileSync(join(wt, 'three-way.txt'), 'INDEX version B\n')
    git(wt, ['add', 'three-way.txt'])
    writeFileSync(join(wt, 'three-way.txt'), 'WORKTREE version C\n')

    // Tracked deletion (unstaged)
    unlinkSync(join(wt, 'delete-me.txt'))

    // Untracked: Chinese markdown, binary PNG, executable script, symlink, plus ignored .venv
    writeFileSync(join(wt, '调研报告.md'), '# 中文结论\n内容\n')
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x99])
    writeFileSync(join(wt, 'shot.png'), png)
    writeFileSync(join(wt, 'run.sh'), '#!/bin/sh\necho hi\n')
    chmodSync(join(wt, 'run.sh'), 0o755)
    symlinkSync('调研报告.md', join(wt, 'latest-report.md'))
    mkdirSync(join(wt, '.venv'), { recursive: true })
    writeFileSync(join(wt, '.venv/cache.bin'), 'ignored')

    const { plan } = await createWorktreeSnapshot({
      ticketId: 't-complex',
      generation: 1,
      operationId: 'op-1',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'closed',
    })
    expect(plan.mode).toBe('from_snapshot_head')
    expect(plan.isUniqueCopy).toBe(true)
    expect(plan.hasUnmergedCommits).toBe(true)
    expect(plan.hasIndexChanges).toBe(true)
    expect(plan.hasWorktreeChanges).toBe(true)
    expect(plan.baseKeepRef).toBe('refs/dsh-keep/t-complex/gen-1')

    const removed = await removeWorktreeAndBranch({
      directory: wt,
      commonGitDir: plan.commonGitDir,
      branch: plan.branch,
      expectedHeadSha: plan.headSha,
      ticketShortName: 'complex-111111111111',
    })
    expect(removed.branchDeleted).toBe(true)
    expect(existsSync(wt)).toBe(false)

    // Rehydrate cleanly!
    await restoreWorktree({ plan, directory: wt, operationId: 'op-restore-1', ticketShortName: 'complex-111111111111', fetchOrigin: false })
    expect(git(wt, ['rev-parse', 'HEAD'])).toBe(headSha)
    expect(git(wt, ['branch', '--show-current'])).toBe(branch)
    expect(readFileSync(join(wt, 'committed.txt'), 'utf8')).toBe('unmerged commit\n')
    // Staged diff must show HEAD -> INDEX version B
    expect(git(wt, ['diff', '--cached', '--', 'three-way.txt'])).toContain('+INDEX version B')
    // Unstaged diff must show INDEX version B -> WORKTREE version C
    expect(git(wt, ['diff', '--', 'three-way.txt'])).toContain('-INDEX version B')
    expect(git(wt, ['diff', '--', 'three-way.txt'])).toContain('+WORKTREE version C')
    expect(existsSync(join(wt, 'delete-me.txt'))).toBe(false)
    expect(readFileSync(join(wt, '调研报告.md'), 'utf8')).toBe('# 中文结论\n内容\n')
    expect(readFileSync(join(wt, 'shot.png')).equals(png)).toBe(true)
    expect(readlinkSync(join(wt, 'latest-report.md'))).toBe('调研报告.md')
    expect(existsSync(join(wt, '.venv/cache.bin'))).toBe(false)

    await removeSnapshotFiles({ snapshotDir: plan.snapshotDir!, commonGitDir: plan.commonGitDir, baseKeepRef: plan.baseKeepRef })
    expect(existsSync(plan.snapshotDir!)).toBe(false)
  })

  it('uses fresh_main_plus_untracked for merged tickets and reports path conflicts instead of silently dropping files', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'merged-report-222222222222')
    const branch = 'agent/merged-report-222222222222'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'report.md'), 'my research\n')

    const { plan } = await createWorktreeSnapshot({
      ticketId: 't-merged',
      generation: 1,
      operationId: 'op-2',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'merged',
    })
    expect(plan.mode).toBe('fresh_main_plus_untracked')
    expect(plan.isUniqueCopy).toBe(true)
    expect(plan.untrackedManifest?.map(e => e.path)).toEqual(['report.md'])

    await removeWorktreeAndBranch({ directory: wt, commonGitDir: plan.commonGitDir, branch: plan.branch, expectedHeadSha: plan.headSha })

    // Advance upstream with a non-conflicting file -> succeeds onto latest main + overlays report.md!
    writeFileSync(join(f.base, 'upstream.txt'), 'new upstream\n')
    git(f.base, ['add', 'upstream.txt'])
    git(f.base, ['commit', '-m', 'upstream advance'])
    git(f.base, ['push', 'origin', f.defaultBranch])

    await restoreWorktree({ plan, directory: wt, operationId: 'op-restore-2', ticketShortName: 'merged-report-222222222222', fetchOrigin: true })
    expect(existsSync(join(wt, 'upstream.txt'))).toBe(true)
    expect(readFileSync(join(wt, 'report.md'), 'utf8')).toBe('my research\n')
    expect(git(wt, ['status', '--porcelain'])).toBe('?? report.md')

    // Now test conflict when upstream adds a DIFFERENT report.md!
    await removeWorktreeAndBranch({ directory: wt, commonGitDir: plan.commonGitDir, branch: plan.branch, expectedHeadSha: git(wt, ['rev-parse', 'HEAD']) })
    writeFileSync(join(f.base, 'report.md'), 'different upstream report\n')
    git(f.base, ['add', 'report.md'])
    git(f.base, ['commit', '-m', 'conflicting report'])
    git(f.base, ['push', 'origin', f.defaultBranch])

    await expect(restoreWorktree({ plan, directory: wt, operationId: 'op-restore-2b', fetchOrigin: true })).rejects.toThrow(RestoreConflictError)
    // Snapshot must remain intact and partial worktree cleaned up!
    expect(existsSync(plan.bundlePath!)).toBe(true)
    expect(existsSync(wt)).toBe(false)
  })

  it('blocks restoration when a required snapshot is missing or corrupted, and refuses CAS branch delete when branch tip moved', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'corrupt-333333333333')
    const branch = 'agent/corrupt-333333333333'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'note.txt'), 'unique note\n')

    const { plan } = await createWorktreeSnapshot({
      ticketId: 't-corrupt',
      generation: 1,
      operationId: 'op-3',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'completed',
    })
    // Simulate branch tip moved before CAS delete -> branch must NOT be deleted!
    const moved = await removeWorktreeAndBranch({
      directory: wt,
      commonGitDir: plan.commonGitDir,
      branch: plan.branch,
      expectedHeadSha: '1111111111111111111111111111111111111111',
    })
    expect(moved.branchDeleted).toBe(false)
    // Clean branch properly for restore test, then corrupt bundle -> must throw SnapshotIntegrityError
    git(f.base, ['branch', '-D', branch])
    writeFileSync(plan.bundlePath!, 'corrupted')
    await expect(restoreWorktree({ plan, directory: wt, operationId: 'op-restore-3', fetchOrigin: false })).rejects.toThrow(SnapshotIntegrityError)

    // Missing bundle also throws SnapshotIntegrityError
    unlinkSync(plan.bundlePath!)
    await expect(restoreWorktree({ plan, directory: wt, operationId: 'op-restore-3b', fetchOrigin: false })).rejects.toThrow(SnapshotIntegrityError)
  })

  it('detects branch conflict if local branch exists at a different OID during restore', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'conflict-444444444444')
    const branch = 'agent/conflict-444444444444'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'x.txt'), 'from snapshot\n')
    const { plan } = await createWorktreeSnapshot({
      ticketId: 't-br-conflict',
      generation: 1,
      operationId: 'op-4',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'completed',
    })
    await removeWorktreeAndBranch({ directory: wt, commonGitDir: plan.commonGitDir, branch: plan.branch, expectedHeadSha: plan.headSha })

    // Someone creates a new branch with the same name at a different commit!
    writeFileSync(join(f.base, 'other.txt'), 'other\n')
    git(f.base, ['add', 'other.txt'])
    git(f.base, ['commit', '-m', 'other commit'])
    git(f.base, ['branch', branch, 'HEAD'])

    await expect(restoreWorktree({ plan, directory: wt, operationId: 'op-restore-4', fetchOrigin: false })).rejects.toThrow(BranchConflictError)
  })

  it('creates zero-byte fresh_main plan when clean and reachable from main', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'clean-555555555555')
    const branch = 'agent/clean-555555555555'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    const { plan } = await createWorktreeSnapshot({
      ticketId: 't-clean',
      generation: 1,
      operationId: 'op-5',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'completed',
    })
    expect(plan.mode).toBe('fresh_main')
    expect(plan.isUniqueCopy).toBe(false)
    expect(plan.bundlePath).toBeUndefined()
    await removeWorktreeAndBranch({ directory: wt, commonGitDir: plan.commonGitDir, branch: plan.branch, expectedHeadSha: plan.headSha })
    await restoreWorktree({ plan, directory: wt, operationId: 'op-restore-5', fetchOrigin: false })
    expect(existsSync(wt)).toBe(true)
    expect(git(wt, ['branch', '--show-current'])).toBe(branch)
  })

  it('blocks deeply nested untracked git repos (reports/vendor/.git), rejects fsync EIO, and protects non-ticket agent/* branches', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'deep-nested-666666666666')
    git(f.base, ['worktree', 'add', '-b', 'agent/deep-nested-666666666666', wt, 'origin/HEAD'])

    // Deep nested git repo inside a brand-new untracked parent directory reports/vendor/
    const deepNested = join(wt, 'reports', 'vendor')
    mkdirSync(deepNested, { recursive: true })
    git(deepNested, ['init'])
    writeFileSync(join(deepNested, 'secret.txt'), 'nested commit\n')
    git(deepNested, ['add', '.'])
    git(deepNested, ['commit', '-m', 'nested init'])
    writeFileSync(join(deepNested, 'dirty.txt'), 'uncommitted inside nested repo\n')

    const inspected = await inspectWorktree(wt, f.workRoot)
    expect(inspected.probe.blockers).toContain('nested_git_repo')
    await expect(createWorktreeSnapshot({
      ticketId: 't-deep',
      generation: 1,
      operationId: 'op-deep',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
    })).rejects.toThrow('nested_git_repo')
    rmSync(join(wt, 'reports'), { recursive: true, force: true })

    // Inject EIO during bundle fsync -> snapshot creation must abort, leave no final snapshot dir or keep-ref, and preserve source!
    writeFileSync(join(wt, 'important.txt'), 'must survive fsync failure\n')
    setSnapshotFsHooks({
      fsyncFile: async () => {
        const err = new Error('simulated EIO on fsync') as NodeJS.ErrnoException
        err.code = 'EIO'
        throw err
      },
    })
    await expect(createWorktreeSnapshot({
      ticketId: 't-fsync',
      generation: 1,
      operationId: 'op-fsync',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
    })).rejects.toThrow('simulated EIO')
    setSnapshotFsHooks()
    expect(existsSync(join(f.snapshots, 't-fsync', 'gen-1'))).toBe(false)
    expect(existsSync(join(wt, 'important.txt'))).toBe(true)

    // Foreign agent/* branch checked out in this worktree must NOT be deleted when branch doesn't match this ticket!
    const otherBranch = 'agent/other-ticket-999999999999'
    git(wt, ['checkout', '-b', otherBranch])
    const headAtOther = git(wt, ['rev-parse', 'HEAD'])
    const removedOther = await removeWorktreeAndBranch({
      directory: wt,
      commonGitDir: realpathSync(join(f.base, '.git')),
      branch: otherBranch,
      expectedHeadSha: headAtOther,
      ticketShortName: 'deep-nested-666666666666',
    })
    expect(removedOther.branchDeleted).toBe(false)
    expect(git(f.base, ['rev-parse', '--verify', `refs/heads/${otherBranch}`])).toBe(headAtOther)
  })

  it('round-trips file <-> symlink <-> dir replacements, detects executable mode & ancestor collisions, and verifies pre-delete drift', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'types-777777777777')
    const branch = 'agent/types-777777777777'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])

    // Type replacement: replace tracked regular file `three-way.txt` with a symlink, and `delete-me.txt` with a directory containing a file!
    unlinkSync(join(wt, 'three-way.txt'))
    symlinkSync('README.md', join(wt, 'three-way.txt'))
    unlinkSync(join(wt, 'delete-me.txt'))
    mkdirSync(join(wt, 'delete-me.txt'))
    writeFileSync(join(wt, 'delete-me.txt', 'nested.txt'), 'inside replaced dir\n')

    const { plan } = await createWorktreeSnapshot({
      ticketId: 't-types',
      generation: 1,
      operationId: 'op-types',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'closed',
    })

    // Pre-delete check passes when untouched, fails on live worktree drift!
    expect(await verifySnapshotAndWorktreeBeforeDelete({ plan, directory: wt, workRoot: f.workRoot })).toEqual({ dirPresent: true })
    writeFileSync(join(wt, 'late-edit.txt'), 'written after approval!\n')
    await expect(verifySnapshotAndWorktreeBeforeDelete({ plan, directory: wt, workRoot: f.workRoot })).rejects.toThrow(PreDeleteVerificationError)
    unlinkSync(join(wt, 'late-edit.txt'))

    // Real branch advancement CAS test: advance branch to a brand-new commit in git before CAS delete -> branch preserved!
    const wt2 = join(f.workRoot, 'cas-888888888888')
    const casBranch = 'agent/cas-888888888888'
    git(f.base, ['worktree', 'add', '-b', casBranch, wt2, 'origin/HEAD'])
    const origSha = git(wt2, ['rev-parse', 'HEAD'])
    writeFileSync(join(wt2, 'new-commit.txt'), 'advanced\n')
    git(wt2, ['add', 'new-commit.txt'])
    git(wt2, ['commit', '-m', 'advance branch tip'])
    const newSha = git(wt2, ['rev-parse', 'HEAD'])
    const casRes = await removeWorktreeAndBranch({
      directory: wt2,
      commonGitDir: plan.commonGitDir,
      branch: casBranch,
      expectedHeadSha: origSha,
      ticketShortName: 'cas-888888888888',
    })
    expect(casRes.branchDeleted).toBe(false)
    expect(git(f.base, ['rev-parse', `refs/heads/${casBranch}`])).toBe(newSha)

    // Remove and restore the type-replacement worktree!
    await removeWorktreeAndBranch({ directory: wt, commonGitDir: plan.commonGitDir, branch, expectedHeadSha: plan.headSha, ticketShortName: 'types-777777777777' })
    await restoreWorktree({ plan, directory: wt, operationId: 'op-restore-types', ticketShortName: 'types-777777777777', fetchOrigin: false })
    expect(readlinkSync(join(wt, 'three-way.txt'))).toBe('README.md')
    expect(readFileSync(join(wt, 'delete-me.txt', 'nested.txt'), 'utf8')).toBe('inside replaced dir\n')

    // Test fresh_main_plus_untracked: executable mode conflict (0755 vs 0644 same bytes) + ancestor file-vs-dir collision (reports vs reports/note)
    const wt3 = join(f.workRoot, 'mode-999999999999')
    const branch3 = 'agent/mode-999999999999'
    git(f.base, ['worktree', 'add', '-b', branch3, wt3, 'origin/HEAD'])
    writeFileSync(join(wt3, 'tool.sh'), '#!/bin/sh\necho ok\n')
    chmodSync(join(wt3, 'tool.sh'), 0o755)
    mkdirSync(join(wt3, 'reports'), { recursive: true })
    writeFileSync(join(wt3, 'reports', 'note.md'), 'analysis\n')

    const { plan: planMode } = await createWorktreeSnapshot({
      ticketId: 't-mode',
      generation: 1,
      operationId: 'op-mode',
      directory: wt3,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'merged',
    })
    expect(planMode.mode).toBe('fresh_main_plus_untracked')
    await removeWorktreeAndBranch({ directory: wt3, commonGitDir: planMode.commonGitDir, branch: branch3, expectedHeadSha: planMode.headSha })

    // Upstream commits same-bytes tool.sh as 0644 (mode conflict!) AND commits a regular file named `reports` (ancestor collision!)
    writeFileSync(join(f.base, 'tool.sh'), '#!/bin/sh\necho ok\n')
    chmodSync(join(f.base, 'tool.sh'), 0o644)
    writeFileSync(join(f.base, 'reports'), 'i am now a regular file\n')
    git(f.base, ['add', 'tool.sh', 'reports'])
    git(f.base, ['commit', '-m', 'mode and ancestor conflict'])
    git(f.base, ['push', 'origin', f.defaultBranch])

    await expect(restoreWorktree({ plan: planMode, directory: wt3, operationId: 'op-restore-mode', fetchOrigin: true })).rejects.toThrow(RestoreConflictError)
    // Partial worktree MUST have been cleaned up automatically while bundle stays intact!
    expect(existsSync(wt3)).toBe(false)
    expect(existsSync(planMode.bundlePath!)).toBe(true)
  })

  it('Round2 P0#2 + P1#4 + Keep-ref CAS: frozen diff-tree selects mode truthfully, absent-dir verifyAndRemove skips rm, and keep-ref conflict preserves existing pin', async () => {
    const f = setupRepo()
    const wt = join(f.workRoot, 'frozen-123456789012')
    const branch = 'agent/frozen-123456789012'
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])

    // Merged ticket with BOTH an untracked file AND a tracked modification -> frozen diff-tree sees status 'M', MUST pick from_snapshot_head!
    writeFileSync(join(wt, 'untracked.md'), 'extra note\n')
    writeFileSync(join(wt, 'three-way.txt'), 'tracked edit\n')
    const { plan: mixedPlan } = await createWorktreeSnapshot({
      ticketId: 't-frozen',
      generation: 1,
      operationId: 'op-f1',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
      endedOutcome: 'merged',
    })
    expect(mixedPlan.mode).toBe('from_snapshot_head')

    // Pre-existing keep-ref at another OID -> SnapshotConflictError and existing pin is preserved!
    const existingPinRef = 'refs/dsh-keep/t-pin-conflict/gen-1'
    const otherOid = git(f.base, ['rev-parse', 'HEAD^{tree}'])
    git(f.base, ['update-ref', existingPinRef, otherOid])
    await expect(createWorktreeSnapshot({
      ticketId: 't-pin-conflict',
      generation: 1,
      operationId: 'op-pin',
      directory: wt,
      workRoot: f.workRoot,
      snapshotsRoot: f.snapshots,
    })).rejects.toThrow(SnapshotConflictError)
    expect(git(f.base, ['rev-parse', existingPinRef])).toBe(otherOid)

    // Round3 P1#4: if baseKeepRef is deleted/retargeted before deletion, pre-delete check MUST fail and keep source dir intact!
    git(f.base, ['update-ref', '-d', mixedPlan.baseKeepRef!])
    await expect(verifyAndRemoveWorktree({
      plan: mixedPlan,
      directory: wt,
      workRoot: f.workRoot,
      ticketShortName: 'frozen-123456789012',
    })).rejects.toThrow(PreDeleteVerificationError)
    expect(existsSync(wt)).toBe(true)
    // Restore keep-ref so absent-dir check can verify normal CAS branch delete path
    git(f.base, ['update-ref', mixedPlan.baseKeepRef!, mixedPlan.baseSha!])

    // Remove worktree directory first -> single-lock verifyAndRemoveWorktree sees ENOENT (dirRemoved: false) and safely CAS-deletes branch!
    git(f.base, ['worktree', 'remove', '--force', wt])
    const res = await verifyAndRemoveWorktree({
      plan: mixedPlan,
      directory: wt,
      workRoot: f.workRoot,
      ticketShortName: 'frozen-123456789012',
    })
    expect(res.dirRemoved).toBe(false)
    expect(res.branchDeleted).toBe(true)
  })
})
