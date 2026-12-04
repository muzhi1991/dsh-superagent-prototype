import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import {
  WorkspaceBadRequestError,
  WorkspaceBlockedError,
  WorkspaceConflictError,
  Workspaces,
} from '../src/app/workspaces.ts'
import type { Ticket } from '../src/core/index.ts'
import { verifyBackgroundStopped } from '../src/executor/background.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import {
  BranchConflictError,
  NonUtf8PathError,
  PreDeleteVerificationError,
  SnapshotIntegrityError,
  createWorktreeSnapshot,
  deriveAddedPathsBetweenTrees,
  fingerprintWorktree,
  inspectWorktree,
  strictDecodeGitPaths,
  verifyAndRemoveWorktree,
} from '../src/executor/git-snapshot.ts'

const roots: string[] = []
const stores: Store[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const git = (cwd: string, args: string[]) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'bot',
    GIT_AUTHOR_EMAIL: 'bot@test',
    GIT_COMMITTER_NAME: 'bot',
    GIT_COMMITTER_EMAIL: 'bot@test',
  },
}).trim()

function makeTicket(id: string, directory: string, ended?: Ticket['ended'], updatedAt?: string): Ticket {
  const at = ended?.at ?? '2026-11-30T00:00:00.000Z'
  return {
    id,
    title: `Ticket ${id}`,
    decisionId: `dec-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'wecom', id: 'u1' }, scope: 'do it' },
    channels: [],
    assignments: [{ id: `a-${id}-0`, state: ended ? 'ended' : 'running', createdAt: at }],
    inputs: [],
    undelivered: [],
    createdAt: at,
    updatedAt: updatedAt ?? at,
    origin: { triggerId: `tr-${id}`, triggerIds: [`tr-${id}`] },
    execution: { name: `demo-${id.slice(0, 12)}`, directory, assignment: 'work' },
    ...(ended ? { ended } : {}),
  }
}

function setupFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-mgr-')))
  roots.push(root)
  const stateDir = join(root, 'state')
  const workRoot = join(stateDir, 'work')
  const remote = join(root, 'remote.git')
  const base = join(root, 'base')
  mkdirSync(workRoot, { recursive: true })
  git(root, ['init', '--bare', remote])
  git(root, ['clone', remote, base])
  writeFileSync(join(base, 'README.md'), 'hello\n')
  git(base, ['add', '.'])
  git(base, ['commit', '-m', 'init'])
  const defaultBranch = git(base, ['branch', '--show-current'])
  git(base, ['push', '-u', 'origin', defaultBranch])
  git(remote, ['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`])
  git(base, ['remote', 'set-head', 'origin', '-a'])

  const store = new Store(join(stateDir, 'orchestrator.sqlite'))
  stores.push(store)
  const order: string[] = []
  const archived = new Set<string>()
  const restoredHooks: string[] = []
  let settled = true
  const quiesceTicket = vi.fn(async (ticketId: string, reason: string) => {
    if (!settled) throw new WorkspaceConflictError('Ticket still has active execution or background jobs')
    if (reason === 'workspace reclaim') order.push(`quiesce:${ticketId}`)
  })
  const archivePaseo = vi.fn(async (_stateDir: string, ticketId: string) => { order.push(`archivePaseo:${ticketId}`); archived.add(ticketId); return { archived: true, barrierSet: true } })
  const releasePaseoBarrier = vi.fn(async (_stateDir: string, ticketId: string) => { order.push(`releaseBarrier:${ticketId}`) })
  const observePaseo = vi.fn(async (_stateDir: string, ticketId: string) => ({
    bound: true,
    workspaceId: `wks_${ticketId}`,
    agentId: `ag_${ticketId}`,
    ownership: 'created' as const,
    archived: archived.has(ticketId),
    workspaceArchived: archived.has(ticketId),
    agentStatus: archived.has(ticketId) ? 'closed' : 'idle',
    checkedAt: new Date().toISOString(),
  }))
  const workspaces = new Workspaces({
    store,
    machine: { stateDir },
    quiesceTicket,
    verifyDirectory: async () => {},
    onWorkspaceRestored: ticketId => { restoredHooks.push(ticketId) },
    archivePaseo,
    releasePaseoBarrier,
    observePaseo,
    fetchOnRestore: false,
  })
  return { root, stateDir, workRoot, base, store, workspaces, order, restoredHooks, quiesceTicket, archivePaseo, releasePaseoBarrier, observePaseo, setSettled: (v: boolean) => { settled = v } }
}

describe('Workspaces lifecycle manager', () => {
  it('quiesces writers and archives Paseo before snapshotting, reclaims safely, and rehydrates via ensureReady even after wake() clears ticket.ended', async () => {
    const f = setupFixture()
    const id = '111111111111aaaa'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    const branch = `agent/demo-${id.slice(0, 12)}`
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'report.md'), 'research output\n')

    const ticket = makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'merged' })
    f.store.tickets.save(ticket)
    f.workspaces.noteTicketEnded(id, '2026-11-30T02:00:00.000Z')

    const probed = await f.workspaces.refresh()
    expect(probed.summary.presentWorktrees).toBe(1)
    expect(probed.items[0]!.actions.reclaim).toBe(true)
    expect(probed.items[0]!.untrackedCount).toBe(1)

    // Generation mismatch rejected with WorkspaceConflictError
    await expect(f.workspaces.reclaim(id, 99)).rejects.toThrow(WorkspaceConflictError)

    const op = await f.workspaces.reclaim(id, probed.items[0]!.generation)
    expect(op.state).toBe('reclaimed')

    // Order verified: DSH quiesce -> Paseo archive; barrier STAYS HELD while reclaimed (not released prematurely!)
    expect(f.order).toEqual([`quiesce:${id}`, `archivePaseo:${id}`])
    expect(existsSync(wt)).toBe(false)

    const rec = f.store.workspaces.get(id)!
    expect(rec.state).toBe('reclaimed')
    expect(rec.paseoBarrierOpId).toBe(op.operationId)
    expect(rec.recoveryPlan?.mode).toBe('fresh_main_plus_untracked')
    expect(rec.recoveryPlan?.endedOutcome).toBe('merged')
    expect(rec.recoveryPlan?.isUniqueCopy).toBe(true)

    // Refuses deleting active recoveryPlan snapshot while reclaimed (409 conflict)
    await expect(f.workspaces.deleteSnapshot(id, rec.recoveryPlan!.generation, rec.generation)).rejects.toThrow(WorkspaceConflictError)

    // Simulate Tickets.wake(): ticket.ended is DELETED before launch -> ensureReady still uses committed recoveryPlan!
    const woken: Ticket = { ...ticket, ended: undefined }
    f.store.tickets.save(woken)
    const fallbackPrepare = vi.fn(async () => { throw new Error('should not call fallbackPrepare') })
    await f.workspaces.ensureReady(woken, fallbackPrepare)

    // Barrier is released ONLY AFTER restore & verifyDirectory complete!
    expect(f.order).toEqual([`quiesce:${id}`, `archivePaseo:${id}`, `releaseBarrier:${id}`])
    expect(fallbackPrepare).not.toHaveBeenCalled()
    expect(existsSync(wt)).toBe(true)
    expect(readFileSync(join(wt, 'report.md'), 'utf8')).toBe('research output\n')
    const afterRestore = f.store.workspaces.get(id)!
    expect(afterRestore.state).toBe('present')
    expect(afterRestore.paseoBarrierOpId).toBeUndefined()
    expect(afterRestore.recoveryPlan).toBeUndefined()
    expect(afterRestore.snapshots?.some(s => s.generation === rec.recoveryPlan!.generation && !s.isUniqueCopy)).toBe(true)
    expect(f.restoredHooks).toEqual([id])

    // Historical redundant snapshot can now be manually deleted with matching expectedGeneration (wrong gen -> 409)
    await expect(f.workspaces.deleteSnapshot(id, rec.recoveryPlan!.generation, 999)).rejects.toThrow(WorkspaceConflictError)
    const delRes = await f.workspaces.deleteSnapshot(id, rec.recoveryPlan!.generation, afterRestore.generation)
    expect(delRes.deleted).toBe(true)
    expect(existsSync(rec.recoveryPlan!.snapshotDir!)).toBe(false)
  })

  it('rejects reclaiming open tickets and unsettled tickets', async () => {
    const f = setupFixture()
    const id = '222222222222bbbb'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(id, wt))
    await expect(f.workspaces.reclaim(id, 0)).rejects.toThrow(WorkspaceBadRequestError)

    f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.setSettled(false)
    await expect(f.workspaces.reclaim(id, 0)).rejects.toThrow(WorkspaceConflictError)
    expect(f.store.workspaces.get(id)?.state).toBe('present')
  })

  it('cancels physical deletion cleanly if ticket wakes up before delete_approved', async () => {
    const f = setupFixture()
    const id = '333333333333cccc'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'draft.md'), 'keep me\n')
    const ended = makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' })
    f.store.tickets.save(ended)

    f.archivePaseo.mockImplementationOnce(async () => {
      f.store.tickets.save({ ...ended, ended: undefined })
      return { archived: true, barrierSet: true }
    })

    const res = await f.workspaces.reclaim(id, 0)
    expect(res.state).toBe('present')
    expect(existsSync(wt)).toBe(true)
    expect(readFileSync(join(wt, 'draft.md'), 'utf8')).toBe('keep me\n')
    expect(f.releasePaseoBarrier).toHaveBeenCalled()
  })

  it('Round2 P0#1: crash after publishing bundle but before delete_approved PRESERVES published bundle if source directory vanished', async () => {
    const f = setupFixture()
    const id = '5555111166662222'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'only-copy.txt'), 'do not delete published bundle!\n')
    f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))

    // Simulate bundle already published to gen-1 while SQLite record is still in pre-approval `preparing` phase
    const { plan } = await createWorktreeSnapshot({
      ticketId: id, generation: 1, operationId: 'op-pre-approval', directory: wt, workRoot: f.workRoot,
      snapshotsRoot: join(f.stateDir, 'worktree-snapshots'),
    })
    // Also create a leftover staging dir to verify staging IS cleaned while published gen-1 is PRESERVED
    const stagingDir = join(f.stateDir, 'worktree-snapshots', id, '.tmp-op-pre-approval')
    mkdirSync(stagingDir, { recursive: true })
    // Source directory vanishes during downtime!
    rmSync(wt, { recursive: true, force: true })
    f.store.workspaces.save({
      ticketId: id, directory: wt, state: 'reclaiming', generation: 1,
      operationId: 'op-pre-approval', operationPhase: 'preparing', updatedAt: new Date().toISOString(),
    })

    await f.workspaces.reconcile()
    expect(existsSync(stagingDir)).toBe(false)
    // CRITICAL: published bundle MUST STILL EXIST and remain readable!
    expect(existsSync(plan.bundlePath!)).toBe(true)
    expect(readFileSync(plan.bundlePath!).length).toBeGreaterThan(0)
    expect(f.store.workspaces.get(id)).toMatchObject({ state: 'broken', brokenReason: 'directory_lost_before_approval' })
  })

  it('P0#1: delete_approved crash replay preserves intact source directory if bundle is corrupted OR live tree drifted', async () => {
    const f = setupFixture()

    const id1 = '777777777777aaaa'
    const wt1 = join(f.workRoot, `demo-${id1.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id1.slice(0, 12)}`, wt1, 'origin/HEAD'])
    writeFileSync(join(wt1, 'precious.txt'), 'last live copy\n')
    f.store.tickets.save(makeTicket(id1, wt1, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const { plan: plan1 } = await createWorktreeSnapshot({
      ticketId: id1, generation: 1, operationId: 'op-d1', directory: wt1, workRoot: f.workRoot, snapshotsRoot: join(f.stateDir, 'worktree-snapshots'),
    })
    writeFileSync(plan1.bundlePath!, 'CORRUPTED DURING DOWNTIME')
    f.store.workspaces.save({
      ticketId: id1, directory: wt1, managedRepo: plan1.managedRepo, commonGitDir: plan1.commonGitDir,
      state: 'reclaiming', generation: 1, operationId: 'op-d1', operationPhase: 'delete_approved',
      recoveryPlan: plan1, updatedAt: new Date().toISOString(),
    })

    const id2 = '888888888888bbbb'
    const wt2 = join(f.workRoot, `demo-${id2.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id2.slice(0, 12)}`, wt2, 'origin/HEAD'])
    writeFileSync(join(wt2, 'a.txt'), 'original\n')
    f.store.tickets.save(makeTicket(id2, wt2, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const { plan: plan2 } = await createWorktreeSnapshot({
      ticketId: id2, generation: 1, operationId: 'op-d2', directory: wt2, workRoot: f.workRoot, snapshotsRoot: join(f.stateDir, 'worktree-snapshots'),
    })
    writeFileSync(join(wt2, 'new-untracked-after-crash.txt'), 'do not lose this\n')
    f.store.workspaces.save({
      ticketId: id2, directory: wt2, managedRepo: plan2.managedRepo, commonGitDir: plan2.commonGitDir,
      state: 'reclaiming', generation: 1, operationId: 'op-d2', operationPhase: 'delete_approved',
      recoveryPlan: plan2, updatedAt: new Date().toISOString(),
    })

    await f.workspaces.reconcile()

    expect(existsSync(wt1)).toBe(true)
    expect(readFileSync(join(wt1, 'precious.txt'), 'utf8')).toBe('last live copy\n')
    expect(f.store.workspaces.get(id1)).toMatchObject({ state: 'broken', brokenReason: 'snapshot_corrupted' })

    expect(existsSync(wt2)).toBe(true)
    expect(readFileSync(join(wt2, 'new-untracked-after-crash.txt'), 'utf8')).toBe('do not lose this\n')
    expect(f.store.workspaces.get(id2)).toMatchObject({ state: 'broken', brokenReason: 'pre_delete_drift' })
  })

  it('P0#2: refresh NEVER upgrades reclaimed -> present when an empty directory appears, and wake/ensureReady blocks delivery', async () => {
    const f = setupFixture()
    const id = '999999999999cccc'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'work.txt'), 'must be restored\n')
    const ticket = makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' })
    f.store.tickets.save(ticket)

    await f.workspaces.reclaim(id, 0)
    expect(f.store.workspaces.get(id)?.state).toBe('reclaimed')

    mkdirSync(wt, { recursive: true })
    const refreshed = await f.workspaces.refresh([id])
    expect(refreshed.items[0]!.state).toBe('reclaimed')
    expect(refreshed.items[0]!.blockers).toContain('unexpected_directory_at_reclaimed_path')

    const woken = { ...ticket, ended: undefined }
    f.store.tickets.save(woken)
    await expect(f.workspaces.ensureReady(woken, async () => {})).rejects.toThrow(WorkspaceBlockedError)
    expect(f.store.workspaces.get(id)).toMatchObject({ state: 'broken', brokenReason: 'unexpected_path' })
  })

  it('P0#3 + P1#1: refuses deleting active snapshot while broken, and prevents broken pre-approval loss from reactivating a stale plan', async () => {
    const f = setupFixture()
    const id = 'aaaa1111bbbb2222'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    const branch = `agent/demo-${id.slice(0, 12)}`
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'v1.txt'), 'version 1\n')
    const ticket = makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' })
    f.store.tickets.save(ticket)

    await f.workspaces.reclaim(id, 0)
    const reclaimed = f.store.workspaces.get(id)!
    const planGen = reclaimed.recoveryPlan!.generation

    // Create colliding branch so restore fails and transitions to broken(restore_failed)
    writeFileSync(join(f.base, 'bump.txt'), 'bump\n')
    git(f.base, ['add', 'bump.txt'])
    git(f.base, ['commit', '-m', 'bump'])
    git(f.base, ['branch', branch, 'HEAD'])

    await expect(f.workspaces.restore(id, reclaimed.generation)).rejects.toThrow(BranchConflictError)
    const brokenAfterConflict = f.store.workspaces.get(id)!
    expect(brokenAfterConflict.state).toBe('broken')
    expect(brokenAfterConflict.brokenReason).toBe('restore_failed')

    // Deleting active recoveryPlan snapshot while broken MUST be rejected!
    await expect(f.workspaces.deleteSnapshot(id, planGen, brokenAfterConflict.generation)).rejects.toThrow(WorkspaceConflictError)
    expect(existsSync(reclaimed.recoveryPlan!.bundlePath!)).toBe(true)

    // Remove colliding branch -> retry restore succeeds cleanly!
    git(f.base, ['branch', '-D', branch])
    const restoredRes = await f.workspaces.restore(id, brokenAfterConflict.generation)
    expect(restoredRes.state).toBe('present')
    const restored = f.store.workspaces.get(id)!
    expect(restored.recoveryPlan).toBeUndefined()
    expect(readFileSync(join(wt, 'v1.txt'), 'utf8')).toBe('version 1\n')

    // Second reclaim crashes before delete_approved while dir vanishes -> stale previous plan CANNOT be reactivated!
    rmSync(wt, { recursive: true, force: true })
    f.store.workspaces.save({
      ...restored,
      state: 'reclaiming',
      generation: restored.generation + 1,
      operationId: 'op-lost-pre-approval',
      operationPhase: 'preparing',
      updatedAt: new Date().toISOString(),
    })
    await f.workspaces.reconcile()
    const lost = f.store.workspaces.get(id)!
    expect(lost.state).toBe('broken')
    expect(lost.brokenReason).toBe('directory_lost_before_approval')
    expect(lost.recoveryPlan).toBeUndefined()
    await expect(f.workspaces.restore(id, lost.generation)).rejects.toThrow(WorkspaceConflictError)
  })

  it('Round2 P1#5: crash during restoring preserves unexpected directory on disk, and returns cleanly to reclaimed if directory is absent', async () => {
    const f = setupFixture()
    const id = 'cccc3333dddd4444'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    const branch = `agent/demo-${id.slice(0, 12)}`
    git(f.base, ['worktree', 'add', '-b', branch, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'keep.txt'), 'must survive crash\n')
    const ticket = makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' })
    f.store.tickets.save(ticket)

    await f.workspaces.reclaim(id, 0)
    const rec = f.store.workspaces.get(id)!

    // Case A: Crash during restoring BEFORE directory created on disk -> returns cleanly to reclaimed and retry works!
    f.store.workspaces.save({
      ...rec, state: 'restoring', generation: rec.generation + 1,
      operationId: 'op-crash-before-dir', operationPhase: 'restoring', updatedAt: new Date().toISOString(),
    })
    await f.workspaces.reconcile()
    const afterAbsent = f.store.workspaces.get(id)!
    expect(afterAbsent.state).toBe('reclaimed')

    // Case B: Crash during restoring WITH a directory on disk containing user edits -> MUST preserve dir & mark broken!
    git(f.base, ['worktree', 'add', '--detach', wt, rec.recoveryPlan!.headSha!])
    writeFileSync(join(wt, 'user-manual-edit.txt'), 'do not auto-delete!\n')
    f.store.workspaces.save({
      ...afterAbsent, state: 'restoring', generation: afterAbsent.generation + 1,
      operationId: 'op-crash-with-dir', operationPhase: 'restoring', updatedAt: new Date().toISOString(),
    })
    await f.workspaces.reconcile()
    expect(existsSync(wt)).toBe(true)
    expect(readFileSync(join(wt, 'user-manual-edit.txt'), 'utf8')).toBe('do not auto-delete!\n')
    expect(f.store.workspaces.get(id)).toMatchObject({ state: 'broken', brokenReason: 'reconcile_error' })
  })

  it('blocks ensureReady with SnapshotIntegrityError when bundle is missing, and isolates single-ticket refresh errors', async () => {
    const f = setupFixture()
    const id = '666666666666ffff'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'unique.txt'), 'cannot lose\n')
    const ticket = makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' })
    f.store.tickets.save(ticket)

    await f.workspaces.reclaim(id, 0)
    const rec = f.store.workspaces.get(id)!
    expect(rec.state).toBe('reclaimed')

    unlinkSync(rec.recoveryPlan!.bundlePath!)
    const woken = { ...ticket, ended: undefined }
    f.store.tickets.save(woken)
    await expect(f.workspaces.ensureReady(woken, async () => {})).rejects.toThrow(SnapshotIntegrityError)
    expect(existsSync(wt)).toBe(false)
    expect(f.store.workspaces.get(id)?.state).toBe('broken')

    f.observePaseo.mockRejectedValueOnce(new Error('transient paseo socket error'))
    const view1 = await f.workspaces.refresh()
    expect(view1.items).toHaveLength(1)
    const view2 = await f.workspaces.refresh()
    expect(view2.items).toHaveLength(1)
  })

  it('Round2 P0#3 + P1#7: verifyBackgroundStopped rejects active/external/diagnostic subagents AND idle subagents with running shell jobs', async () => {
    const makeCtx = (
      descendants: { kind: 'child' | 'diagnostic'; id: string; mode?: string }[],
      loaded = new Map<string, { id: string; status: string }>(),
      jobsByOwner: Record<string, { id: string; owner: string; status: string }[]> = {},
    ) => ({
      agents: { get: (id: string) => loaded.get(id) },
      get: (name: string) => {
        if (name === 'subagents') return { listDescendants: async () => descendants }
        if (name === 'jobs') return { list: (owner: string) => jobsByOwner[owner] ?? [] }
        return undefined
      },
    })

    // Active local descendant blocks quiescence
    expect(await verifyBackgroundStopped(makeCtx([{ kind: 'child', id: 'sub-1' }], new Map([['sub-1', { id: 'sub-1', status: 'running' }]])) as never, 'worker-t1'))
      .toMatchObject({ quiet: false })
    // Idle descendant that STILL has a running shell job MUST block quiescence!
    expect(await verifyBackgroundStopped(
      makeCtx([{ kind: 'child', id: 'sub-1' }], new Map([['sub-1', { id: 'sub-1', status: 'idle' }]]), { 'sub-1': [{ id: 'j1', owner: 'sub-1', status: 'running' }] }) as never,
      'worker-t1',
    )).toMatchObject({ quiet: false })
    // External descendant blocks quiescence
    expect(await verifyBackgroundStopped(makeCtx([{ kind: 'child', id: 'ext-1', mode: 'external' }]) as never, 'worker-t1'))
      .toMatchObject({ quiet: false })
    // Unavailable diagnostic catalog fails closed
    expect(await verifyBackgroundStopped(makeCtx([{ kind: 'diagnostic', id: 'diag' }]) as never, 'worker-t1'))
      .toMatchObject({ quiet: false })
    // Idle descendant with zero running jobs passes cleanly
    expect(await verifyBackgroundStopped(makeCtx([{ kind: 'child', id: 'sub-1' }], new Map([['sub-1', { id: 'sub-1', status: 'idle' }]])) as never, 'worker-t1'))
      .toEqual({ quiet: true })
  })

  it('P1#8: delivery pauses cleanly on permanent workspace error without effect retries, preserves input, and resumes after restore', async () => {
    const f = setupFixture()
    const id = 'dddd5555eeee6666'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    const at = '2026-11-30T00:00:00.000Z'
    const ticket: Ticket = {
      ...makeTicket(id, wt),
      inputs: [{ id: 'in-1', kind: 'text', text: 'please continue', at }],
      undelivered: ['in-1'],
    }
    f.store.tickets.save(ticket)

    const deliveryFailures: string[] = []
    const deliveredInputs: string[] = []
    const prompted: string[] = []
    let blocked = true
    const effects = new Effects(f.store, { claim: () => ({ set: () => {}, clear: () => {} }) } as never)
    const executor = new DshExecutor({
      context: { agents: { get: () => ({ id: `worker-${id}`, status: 'idle' }) }, get: () => undefined, on: () => () => {} } as never,
      engine: {
        deliveryFailed: (_tid: string, _aid: string, err: string) => { deliveryFailures.push(err) },
        inputsDelivered: (tid: string, _aid: string, ids: string[]) => {
          deliveredInputs.push(...ids)
          const cur = f.store.tickets.get(tid)
          if (cur) f.store.tickets.save({ ...cur, undelivered: cur.undelivered.filter(x => !ids.includes(x)) })
        },
      } as never,
      store: f.store,
      effects,
      health: { set: () => {}, clear: () => {} } as never,
      machine: { stateDir: f.stateDir } as never,
      lifetime: new AbortController().signal,
      sessions: {
        ensure: async () => {},
        prompt: async (_sid: string, _rid: string, text: string) => { prompted.push(text) },
      } as never,
      workspaces: {
        ensureReady: async () => {
          if (blocked) throw new WorkspaceBlockedError('snapshot corrupted')
        },
        isPermanentError: error => f.workspaces.isPermanentError(error),
      },
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    executor.deliver(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(deliveryFailures).toHaveLength(1)
    expect(deliveryFailures[0]).toContain('snapshot corrupted')
    expect(deliveredInputs).toEqual([])
    expect(prompted).toEqual([])
    expect(effects.pending('delivery', id)).toBe(false)

    // Resume via existing executor.deliver() once workspace is restored
    blocked = false
    executor.deliver(f.store.tickets.get(id)!, ticket.assignments[0]!)
    await effects.idle()
    expect(prompted).toHaveLength(1)
    expect(deliveredInputs).toEqual(['in-1'])
    await effects.drain()
  })

  it('Round3 P0#1 + P1#2 + P1#3: preserves published bundle when source replaced by empty dir before approval, releases barrier on archive failure, and retries barrier release after restore', async () => {
    const f = setupFixture()

    // Case A (P0#1): snapshot published, then source worktree is replaced by an empty dir right before approval fails -> bundle MUST be preserved & state marked broken!
    const idA = 'eeee1111ffff2222'
    const wtA = join(f.workRoot, `demo-${idA.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idA.slice(0, 12)}`, wtA, 'origin/HEAD'])
    writeFileSync(join(wtA, 'unique-report.md'), 'only copy\n')
    const ticketA = makeTicket(idA, wtA, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' })
    f.store.tickets.save(ticketA)

    f.quiesceTicket.mockImplementation(async (_tid, reason) => {
      if (reason === 'workspace reclaim approval') {
        // Replace live worktree with an empty non-worktree dir AND wake the ticket!
        rmSync(wtA, { recursive: true, force: true })
        mkdirSync(wtA, { recursive: true })
        f.store.tickets.save({ ...ticketA, ended: undefined })
      }
    })
    const resA = await f.workspaces.reclaim(idA, 0)
    expect(resA.state).toBe('broken')
    expect(f.store.workspaces.get(idA)?.brokenReason).toBe('directory_lost_before_approval')
    // Published bundle MUST still exist on disk!
    expect(existsSync(join(f.stateDir, 'worktree-snapshots', idA, 'gen-1', 'snapshot.bundle'))).toBe(true)
    f.quiesceTicket.mockReset()

    // Case B (P1#3): archivePaseo throws midway (after writing barrier to disk) -> host MUST still call releasePaseoBarrier(opId)!
    const idB = 'ffff3333aaaa4444'
    const wtB = join(f.workRoot, `demo-${idB.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idB.slice(0, 12)}`, wtB, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idB, wtB, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.archivePaseo.mockRejectedValueOnce(new Error('SDK disconnected after barrier persisted'))
    f.releasePaseoBarrier.mockClear()
    await expect(f.workspaces.reclaim(idB, 0)).rejects.toThrow('SDK disconnected')
    expect(f.releasePaseoBarrier).toHaveBeenCalledWith(f.stateDir, idB, expect.stringMatching(/^reclaim-/), false)

    // Case C (P1#2): barrier stays held across reclaim -> restore; if barrier release fails after restore, retry restore completes release cleanly!
    const idC = '1212aaaa3434bbbb'
    const wtC = join(f.workRoot, `demo-${idC.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idC.slice(0, 12)}`, wtC, 'origin/HEAD'])
    writeFileSync(join(wtC, 'keep.txt'), 'restored content\n')
    f.store.tickets.save(makeTicket(idC, wtC, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const reclaimedC = await f.workspaces.reclaim(idC, 0)
    expect(f.store.workspaces.get(idC)?.paseoBarrierOpId).toBe(reclaimedC.operationId)

    // Fail releasePaseoBarrier once after restoreWorktree + verifyDirectory succeed
    f.releasePaseoBarrier.mockRejectedValueOnce(new Error('transient lock busy'))
    await expect(f.workspaces.restore(idC, reclaimedC.generation)).rejects.toThrow('transient lock busy')
    const afterBarrierFail = f.store.workspaces.get(idC)!
    expect(afterBarrierFail.state).toBe('broken')
    expect(afterBarrierFail.brokenReason).toBe('barrier_release_failed')
    expect(afterBarrierFail.paseoBarrierOpId).toBe(reclaimedC.operationId)
    expect(afterBarrierFail.recoveryPlan).toBeTruthy()
    expect(existsSync(wtC)).toBe(true)
    expect(readFileSync(join(wtC, 'keep.txt'), 'utf8')).toBe('restored content\n')
    expect(f.workspaces.item(idC)?.actions.restore).toBe(true)

    // Active bundle MUST remain protected from deletion while barrier release is still pending!
    await expect(f.workspaces.deleteSnapshot(idC, afterBarrierFail.recoveryPlan!.generation, afterBarrierFail.generation))
      .rejects.toThrow(WorkspaceConflictError)

    // Retrying restore on intact fingerprinted worktree releases the barrier cleanly and transitions to `present`!
    const retried = await f.workspaces.restore(idC, afterBarrierFail.generation)
    expect(retried.state).toBe('present')
    expect(f.workspaces.item(idC)?.directoryBytes).toBeGreaterThan(0)
    expect(f.store.workspaces.get(idC)?.paseoBarrierOpId).toBeUndefined()
    expect(f.store.workspaces.get(idC)?.recoveryPlan).toBeUndefined()

    // Case D: If directory is replaced with an empty dir after barrier_release_failed, retry MUST be refused,
    // active bundle remains protected from deleteSnapshot, and onWorkspaceRestored is NOT called!
    const idD = '5656cccc7878dddd'
    const wtD = join(f.workRoot, `demo-${idD.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idD.slice(0, 12)}`, wtD, 'origin/HEAD'])
    writeFileSync(join(wtD, 'keep.txt'), 'real content\n')
    f.store.tickets.save(makeTicket(idD, wtD, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const reclaimedD = await f.workspaces.reclaim(idD, 0)

    f.releasePaseoBarrier.mockRejectedValueOnce(new Error('transient lock busy'))
    await expect(f.workspaces.restore(idD, reclaimedD.generation)).rejects.toThrow('transient lock busy')
    const failedD = f.store.workspaces.get(idD)!

    // Replace restored worktree with an empty directory before retrying!
    rmSync(wtD, { recursive: true, force: true })
    mkdirSync(wtD, { recursive: true })
    f.restoredHooks.length = 0
    await expect(f.workspaces.restore(idD, failedD.generation)).rejects.toThrow(WorkspaceConflictError)
    expect(f.store.workspaces.get(idD)?.state).toBe('broken')
    expect(f.restoredHooks).toEqual([])
    await expect(f.workspaces.deleteSnapshot(idD, failedD.recoveryPlan!.generation, f.store.workspaces.get(idD)!.generation))
      .rejects.toThrow(WorkspaceConflictError)
    expect(existsSync(failedD.recoveryPlan!.bundlePath!)).toBe(true)
  })

  it('blocks reclaim action with paseo_agent_running while bound Paseo agent is actively running', async () => {
    const f = setupFixture()
    const id = '9999eeee0000ffff'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-30T01:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.observePaseo.mockResolvedValueOnce({
      bound: true,
      workspaceId: 'wks-active',
      agentId: 'ag-running',
      ownership: 'created',
      archived: false,
      workspaceArchived: false,
      agentStatus: 'running',
      checkedAt: new Date().toISOString(),
    })

    const refreshed = await f.workspaces.refresh([id])
    const item = refreshed.items.find(x => x.ticketId === id)!
    expect(item.blockers).toContain('paseo_agent_running')
    expect(item.actions.reclaim).toBe(false)
  })

  it('Phase 2: reclaimBatch serially reclaims eligible worktrees, skips blocked/open ones, and rejects concurrent batch', async () => {
    const f = setupFixture()
    const id1 = 'aa1100001111aaaa', id2 = 'aa2200002222bbbb', idOpen = 'aa3300003333cccc'
    for (const [id, ended] of [
      [id1, { at: '2026-11-10T00:00:00.000Z', by: 'executor' as const, outcome: 'merged' as const }],
      [id2, { at: '2026-11-12T00:00:00.000Z', by: 'executor' as const, outcome: 'completed' as const }],
      [idOpen, undefined],
    ] as const) {
      const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'note.txt'), `hello ${id}\n`.repeat(500))
      f.store.tickets.save(makeTicket(id, wt, ended))
    }

    const batch = await f.workspaces.reclaimBatch()
    expect(batch.attempted).toBe(2)
    expect(batch.reclaimed).toEqual([id1, id2])
    expect(batch.failed).toEqual([])
    expect(batch.freedBytes).toBeGreaterThan(0)
    expect(f.workspaces.item(id1)?.state).toBe('reclaimed')
    expect(f.workspaces.item(id2)?.state).toBe('reclaimed')
    expect(f.workspaces.item(idOpen)?.state).toBe('present')
  })

  it('Phase 2: auto-sweep respects off/dry-run/auto/paused, retention days by ended.at, and cleans only expired non-unique snapshots', async () => {
    const f = setupFixture()
    let clockMs = Date.parse('2026-12-01T00:00:00.000Z')
    const oldId = 'bb1100001111aaaa', recentId = 'bb2200002222bbbb', snapId = 'bb3300003333cccc'
    const wtOld = join(f.workRoot, `demo-${oldId.slice(0, 12)}`)
    const wtRecent = join(f.workRoot, `demo-${recentId.slice(0, 12)}`)
    const wtSnap = join(f.workRoot, `demo-${snapId.slice(0, 12)}`)
    for (const [id, wt, endedAt] of [
      [oldId, wtOld, '2026-11-20T00:00:00.000Z'], // 11 days old -> eligible
      [recentId, wtRecent, '2026-11-29T00:00:00.000Z'], // 2 days old -> protected
      [snapId, wtSnap, '2026-11-30T00:00:00.000Z'], // 1 day old -> kept present for redundant snapshot GC test
    ] as const) {
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'work.txt'), `data ${id}\n`)
      f.store.tickets.save(makeTicket(id, wt, { at: endedAt, by: 'executor', outcome: 'completed' }))
    }

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })

    // Create a redundant snapshot on snapId (reclaim dirty -> restore -> backdate redundant snapshot to 40 days ago)
    const rSnap = await ws.reclaim(snapId, 0)
    await ws.restore(snapId, rSnap.generation)
    const snapRec = f.store.workspaces.get(snapId)!
    const redundantBundle = snapRec.snapshots![0]!.bundlePath!
    expect(existsSync(redundantBundle)).toBe(true)
    f.store.workspaces.save({
      ...snapRec,
      snapshots: snapRec.snapshots!.map(s => ({ ...s, createdAt: '2026-10-15T00:00:00.000Z' })),
    })

    // Ticket whose `ended.at` is old (10d ago) but `updatedAt` was refreshed 2d ago MUST NOT be auto-reclaimed yet!
    const postUpdateId = 'bb3500003535eeee'
    const wtPostUpdate = join(f.workRoot, `demo-${postUpdateId.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${postUpdateId.slice(0, 12)}`, wtPostUpdate, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(
      postUpdateId,
      wtPostUpdate,
      { at: '2026-11-20T00:00:00.000Z', by: 'executor', outcome: 'completed' },
      '2026-11-29T00:00:00.000Z',
    ))

    // 1. Mode `off` -> zero work
    expect((await ws.runAutoSweep()).mode).toBe('off')
    expect(existsSync(wtOld)).toBe(true)

    // 2. Mode `dry-run` -> returns candidates without touching disk OR writing SQLite records for unprobed tickets,
    //    AND immediately surfaces candidates in `list()` / `item()` via in-memory dry-run probes (no manual `refresh()` needed)!
    const settings = f.store.settings()
    f.store.saveSettings({
      ...settings,
      executor: { ...settings.executor, worktreeAutoReclaim: 'dry-run', worktreeRetentionDays: 7 },
    })
    expect(f.store.workspaces.get(oldId)).toBeUndefined()
    const dry = await ws.runAutoSweep()
    expect(dry.mode).toBe('dry-run')
    expect(dry.candidates).toEqual([oldId])
    expect(dry.reclaimed).toEqual([])
    expect(existsSync(wtOld)).toBe(true)
    expect(existsSync(redundantBundle)).toBe(true)
    // Strictly zero SQLite writes during dry-run!
    expect(f.store.workspaces.get(oldId)).toBeUndefined()
    // Panel views (`list()` and `item()`) MUST immediately reflect dry-run candidates WITHOUT manual `refresh()`!
    expect(ws.item(oldId)?.autoReclaimCandidate).toBe(true)
    expect(ws.item(recentId)?.autoReclaimCandidate).toBeUndefined()
    expect(ws.list().summary.autoReclaimCandidates).toBe(1)

    // Dry-run ALSO agrees with `auto` state derivation when an old persisted record was `absent` and the directory later reappeared.
    const reappearedId = 'bb4400004444dddd'
    const wtReappeared = join(f.workRoot, `demo-${reappearedId.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${reappearedId.slice(0, 12)}`, wtReappeared, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(reappearedId, wtReappeared, { at: '2026-11-18T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.store.workspaces.save({
      ticketId: reappearedId,
      directory: wtReappeared,
      state: 'absent',
      generation: 1,
      updatedAt: '2026-11-19T00:00:00.000Z',
    })
    const dryReappeared = await ws.runAutoSweep()
    expect(dryReappeared.candidates).toContain(reappearedId)
    expect(ws.item(reappearedId)?.state).toBe('present')
    expect(ws.item(reappearedId)?.autoReclaimCandidate).toBe(true)
    expect(ws.list().summary.autoReclaimCandidates).toBe(2)
    // SQLite record remained untouched during dry-run!
    expect(f.store.workspaces.get(reappearedId)?.state).toBe('absent')
    // Remove reappearedId ticket before testing the `auto` assertions below
    rmSync(wtReappeared, { recursive: true, force: true })
    git(f.base, ['worktree', 'prune'])
    f.store.tickets.save(makeTicket(reappearedId, wtReappeared))

    // 3. Paused while `auto` -> skips all automated mutations!
    f.store.saveSettings({
      ...settings,
      paused: true,
      executor: { ...settings.executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 7 },
    })
    expect((await ws.runAutoSweep()).mode).toBe('off')
    expect(existsSync(wtOld)).toBe(true)

    // 4. Unpaused `auto` -> reclaims ONLY oldId, keeps recentId, and NEVER auto-deletes historical snapshots
    //    (historical snapshots are cleaned only via explicit manual `deleteSnapshot` from the panel)!
    f.store.saveSettings({
      ...settings,
      paused: false,
      executor: { ...settings.executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 7 },
    })
    const autoRes = await ws.runAutoSweep()
    expect(autoRes.mode).toBe('auto')
    expect(autoRes.reclaimed).toEqual([oldId])
    expect(existsSync(wtOld)).toBe(false)
    expect(existsSync(wtRecent)).toBe(true)
    expect(existsSync(redundantBundle)).toBe(true)
    const oldBundle = f.store.workspaces.get(oldId)!.recoveryPlan!.bundlePath!
    expect(existsSync(oldBundle)).toBe(true)

    // Even if clock advances 200 days, neither active nor historical snapshots are auto-deleted!
    clockMs = Date.parse('2027-07-01T00:00:00.000Z')
    await ws.runAutoSweep()
    expect(existsSync(oldBundle)).toBe(true)
    expect(existsSync(redundantBundle)).toBe(true)

    // Explicit manual deletion in panel cleanly removes the historical snapshot on `snapId`!
    const snapLatest = f.store.workspaces.get(snapId)!
    await ws.deleteSnapshot(snapId, snapRec.snapshots![0]!.generation, snapLatest.generation)
    expect(existsSync(redundantBundle)).toBe(false)
    await ws.drain()
  })

  it('Phase 2 Gate #3: concurrent human wake mid-reclaim aborts pre-approval cleanly and queues post-approval rehydration', async () => {
    const f = setupFixture()
    // Case 1: Human message wakes ticket BEFORE `delete_approved` (during archivePaseo) -> reclaim aborts, releases barrier, directory stays intact!
    const idPre = 'cc1100001111aaaa'
    const wtPre = join(f.workRoot, `demo-${idPre.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idPre.slice(0, 12)}`, wtPre, 'origin/HEAD'])
    writeFileSync(join(wtPre, 'draft.txt'), 'unsaved work\n')
    f.store.tickets.save(makeTicket(idPre, wtPre, { at: '2026-11-20T00:00:00.000Z', by: 'executor', outcome: 'completed' }))

    let wakeEnsure!: Promise<void>
    f.archivePaseo.mockImplementationOnce(async () => {
      // Simulate human wake clearing ticket.ended AND invoking ensureReady concurrently while reclaim holds the lock!
      const reopened = { ...f.store.tickets.get(idPre)!, ended: undefined }
      f.store.tickets.save(reopened)
      wakeEnsure = f.workspaces.ensureReady(reopened, async () => { throw new Error('must not fallbackPrepare intact worktree') })
      return { archived: true, barrierSet: true }
    })

    const resPre = await f.workspaces.reclaim(idPre, 0)
    await wakeEnsure
    expect(resPre.state).toBe('present')
    expect(existsSync(wtPre)).toBe(true)
    expect(readFileSync(join(wtPre, 'draft.txt'), 'utf8')).toBe('unsaved work\n')
    expect(f.releasePaseoBarrier).toHaveBeenCalled()

    // Case 2: Human message wakes ticket AFTER `delete_approved` commits WHILE reclaim STILL holds the ticket lock!
    // Intercept `store.workspaces.save` when `operationPhase === 'delete_approved'` is written so our wake fires
    // strictly AFTER the approval transaction commits and while `executeApprovedDeletion` is actively running inside the lock.
    const idPost = 'cc2200002222bbbb'
    const wtPost = join(f.workRoot, `demo-${idPost.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idPost.slice(0, 12)}`, wtPost, 'origin/HEAD'])
    writeFileSync(join(wtPost, 'draft.txt'), 'post-approval work\n')
    f.store.tickets.save(makeTicket(idPost, wtPost, { at: '2026-11-20T00:00:00.000Z', by: 'executor', outcome: 'completed' }))

    let queuedEnsure!: Promise<void>
    let sawApprovedCommitted = false
    const origSave = f.store.workspaces.save.bind(f.store.workspaces)
    const saveSpy = vi.spyOn(f.store.workspaces, 'save').mockImplementation(record => {
      origSave(record)
      if (record.ticketId === idPost && record.operationPhase === 'delete_approved' && !queuedEnsure) {
        queueMicrotask(() => {
          // By the time this microtask executes, `store.atomic` has committed `delete_approved` and `executeApprovedDeletion`
          // is awaiting git/fs deletion while STILL holding `withTicketLock(idPost)`.
          sawApprovedCommitted = f.store.workspaces.get(idPost)?.operationPhase === 'delete_approved'
          const reopenedPost = { ...f.store.tickets.get(idPost)!, ended: undefined }
          f.store.tickets.save(reopenedPost)
          queuedEnsure = f.workspaces.ensureReady(reopenedPost, async () => { throw new Error('must rehydrate from snapshot, not fallback') })
        })
      }
    })

    const resPost = await f.workspaces.reclaim(idPost, 0)
    saveSpy.mockRestore()
    expect(sawApprovedCommitted).toBe(true)
    expect(resPost.state).toBe('reclaimed')
    await queuedEnsure
    expect(f.workspaces.item(idPost)?.state).toBe('present')
    expect(readFileSync(join(wtPost, 'draft.txt'), 'utf8')).toBe('post-approval work\n')
  })

  it('Phase 2 P0 + P1 regressions: auto-GC refuses deleting snapshot when restored worktree was replaced by empty dir or deleted, and rejected reset never quiesces DSH', async () => {
    const f = setupFixture()
    const clockMs = Date.parse('2026-12-01T00:00:00.000Z')
    const idEmpty = 'ee1100001111aaaa', idVanished = 'ee2200002222bbbb', idReended = 'ee3300003333cccc'
    const wtEmpty = join(f.workRoot, `demo-${idEmpty.slice(0, 12)}`)
    const wtVanished = join(f.workRoot, `demo-${idVanished.slice(0, 12)}`)
    const wtReended = join(f.workRoot, `demo-${idReended.slice(0, 12)}`)
    for (const [id, wt] of [[idEmpty, wtEmpty], [idVanished, wtVanished], [idReended, wtReended]] as const) {
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'precious.txt'), `local edits ${id}\n`)
      f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    }

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })

    // Reclaim + restore idEmpty and idVanished so both have expired historical snapshots marked `isUniqueCopy: false`
    const r1 = await ws.reclaim(idEmpty, 0)
    await ws.restore(idEmpty, r1.generation)
    const r2 = await ws.reclaim(idVanished, 0)
    await ws.restore(idVanished, r2.generation)
    const b1 = f.store.workspaces.get(idEmpty)!.snapshots![0]!.bundlePath!
    const b2 = f.store.workspaces.get(idVanished)!.snapshots![0]!.bundlePath!
    for (const id of [idEmpty, idVanished]) {
      const rec = f.store.workspaces.get(id)!
      f.store.workspaces.save({ ...rec, snapshots: rec.snapshots!.map(s => ({ ...s, createdAt: '2026-10-01T00:00:00.000Z' })) })
    }

    // Replace idEmpty worktree with an empty directory, and remove idVanished completely on disk!
    rmSync(wtEmpty, { recursive: true, force: true })
    mkdirSync(wtEmpty, { recursive: true })
    rmSync(wtVanished, { recursive: true, force: true })

    // Reclaim candidate idReended initially looks old, then re-ends recently while waiting!
    f.store.tickets.save(makeTicket(idReended, wtReended, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.archivePaseo.mockImplementationOnce(async () => {
      // Ticket re-ended 1 hour ago mid-reclaim -> live retention re-check MUST abort before delete_approved!
      f.store.tickets.save(makeTicket(idReended, wtReended, { at: '2026-11-30T23:00:00.000Z', by: 'executor', outcome: 'completed' }))
      return { archived: true, barrierSet: true }
    })

    const settings = f.store.settings()
    f.store.saveSettings({
      ...settings,
      executor: { ...settings.executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 7 },
    })
    const sweep = await ws.runAutoSweep()
    // P0: BOTH historical snapshots MUST survive because auto-sweep never deletes snapshots!
    expect(existsSync(b1)).toBe(true)
    expect(existsSync(b2)).toBe(true)
    // P1: idReended aborted cleanly because live retention window was no longer elapsed!
    expect(sweep.reclaimed).toEqual([])
    expect(existsSync(wtReended)).toBe(true)

    // P1: Rejected resetPaseoBinding (healthy idle binding) MUST NOT call quiesceTicket!
    f.quiesceTicket.mockClear()
    const currentGen = f.store.workspaces.get(idReended)!.generation
    await expect(ws.resetPaseoBinding(idReended, currentGen)).rejects.toThrow(WorkspaceConflictError)
    expect(f.quiesceTicket).not.toHaveBeenCalled()
    await ws.drain()
  })

  it('Phase 2 Round 3 P0 + P1: auto-GC preserves snapshot when restored path is replaced by same-repo worktree, legacy entry lacks marker, or policy flips mid-verification', async () => {
    const f = setupFixture()
    const clockMs = Date.parse('2026-12-01T00:00:00.000Z')
    const idSameRepo = 'ff1100001111aaaa', idLegacy = 'ff2200002222bbbb', idPolicyFlip = 'ff3300003333cccc'
    const wtSameRepo = join(f.workRoot, `demo-${idSameRepo.slice(0, 12)}`)
    const wtLegacy = join(f.workRoot, `demo-${idLegacy.slice(0, 12)}`)
    const wtPolicyFlip = join(f.workRoot, `demo-${idPolicyFlip.slice(0, 12)}`)

    for (const [id, wt] of [[idSameRepo, wtSameRepo], [idLegacy, wtLegacy], [idPolicyFlip, wtPolicyFlip]] as const) {
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'tracked-note.txt'), `commit ${id}\n`)
      git(wt, ['add', 'tracked-note.txt'])
      git(wt, ['commit', '-m', `unmerged commit ${id}`])
      writeFileSync(join(wt, 'untracked-secret.txt'), `only in snapshot ${id}\n`)
      // Ended 1 day ago so worktree retention (7d) is NOT elapsed; isolates snapshot GC!
      f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    }

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })

    // Reclaim + restore all 3 tickets so each has a historical snapshot marked `isUniqueCopy: false` + `baseKeepRef`
    for (const id of [idSameRepo, idLegacy, idPolicyFlip]) {
      const rec = await ws.reclaim(id, 0)
      await ws.restore(id, rec.generation)
      const after = f.store.workspaces.get(id)!
      expect(after.snapshots?.[0]?.restoredMarker).toBeTruthy()
      expect(after.snapshots?.[0]?.restoredWtGitDir).toBeTruthy()
      f.store.workspaces.save({
        ...after,
        snapshots: after.snapshots!.map(s => ({ ...s, createdAt: '2026-10-01T00:00:00.000Z' })),
      })
    }

    // 1. P0: Replace `wtSameRepo` with ANOTHER legitimate linked worktree from the SAME repo on a different branch!
    const snapSameRepo = f.store.workspaces.get(idSameRepo)!.snapshots![0]!
    const bundleSameRepo = snapSameRepo.bundlePath!
    const keepRefSameRepo = snapSameRepo.baseKeepRef!
    expect(existsSync(bundleSameRepo)).toBe(true)
    expect(git(f.base, ['rev-parse', '--verify', keepRefSameRepo])).toMatch(/^[0-9a-f]{40}$/)
    git(f.base, ['worktree', 'remove', '--force', wtSameRepo])
    git(f.base, ['worktree', 'add', '-b', 'agent/other-branch-replacement', wtSameRepo, 'origin/HEAD'])
    expect(existsSync(join(wtSameRepo, 'untracked-secret.txt'))).toBe(false)

    // 2. P0 (legacy fail-closed): Strip restore evidence from `idLegacy` snapshot history entry!
    const recLegacy = f.store.workspaces.get(idLegacy)!
    const bundleLegacy = recLegacy.snapshots![0]!.bundlePath!
    f.store.workspaces.save({
      ...recLegacy,
      snapshots: recLegacy.snapshots!.map(s => ({ ...s, restoredMarker: undefined, restoredWtGitDir: undefined })),
    })

    // 3. P1: Keep `idPolicyFlip` genuinely intact, but flip `paused: true` DURING async `verifyWorktreeOwnership`!
    const snapPolicy = f.store.workspaces.get(idPolicyFlip)!.snapshots![0]!
    const bundlePolicy = snapPolicy.bundlePath!
    const keepRefPolicy = snapPolicy.baseKeepRef!

    const baseSettings = f.store.settings()
    const autoSettings = {
      ...baseSettings,
      paused: false,
      executor: { ...baseSettings.executor, worktreeAutoReclaim: 'auto' as const, worktreeRetentionDays: 7 },
    }
    f.store.saveSettings(autoSettings)

    await ws.runAutoSweep()
    // ALL THREE historical snapshots (bundle + baseKeepRef) MUST survive auto-sweep!
    expect(existsSync(bundleSameRepo)).toBe(true)
    expect(git(f.base, ['rev-parse', '--verify', keepRefSameRepo])).toMatch(/^[0-9a-f]{40}$/)
    expect(existsSync(bundleLegacy)).toBe(true)
    expect(existsSync(bundlePolicy)).toBe(true)
    expect(git(f.base, ['rev-parse', '--verify', keepRefPolicy])).toMatch(/^[0-9a-f]{40}$/)

    // 4. Round 4 P1 #1: Even when `idSameRepo`'s `ended.at` IS past worktreeRetentionDays (30d old!),
    //    BOTH auto-sweep AND direct `reclaim({ autoPolicy: true })` MUST refuse removing the replacement worktree!
    f.store.tickets.save(makeTicket(idSameRepo, wtSameRepo, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const sweep3 = await ws.runAutoSweep()
    expect(sweep3.reclaimed).not.toContain(idSameRepo)
    expect(existsSync(wtSameRepo)).toBe(true)
    expect(ws.item(idSameRepo)?.state).toBe('present')
    expect(ws.item(idSameRepo)?.blockers).toContain('worktree_identity_mismatch')
    expect(existsSync(bundleSameRepo)).toBe(true)
    expect(git(f.base, ['rev-parse', '--verify', keepRefSameRepo])).toMatch(/^[0-9a-f]{40}$/)
    const genSameRepo = f.store.workspaces.get(idSameRepo)!.generation
    await expect(ws.reclaim(idSameRepo, genSameRepo, { autoPolicy: true })).rejects.toThrow(/identity mismatch/i)
    expect(existsSync(wtSameRepo)).toBe(true)
    expect(ws.item(idSameRepo)?.state).toBe('present')

    // 4b. Round 5 P1 #2: Waking a ticket whose directory was replaced by another worktree MUST block delivery
    //     BEFORE `sessions.ensure` is ever called, and even when persisted state was `absent` MUST NOT overwrite `commonGitDir`!
    const reopenedSameRepo: Ticket = {
      ...makeTicket(idSameRepo, wtSameRepo),
      inputs: [{ id: 'in-mismatch', kind: 'text', text: 'please continue', at: '2026-12-01T00:00:00.000Z' }],
      undelivered: ['in-mismatch'],
    }
    f.store.tickets.save(reopenedSameRepo)
    const ensureSession = vi.fn(async () => {})
    const deliveryFailures: string[] = []
    const effects = new Effects(f.store, { claim: () => ({ set: () => {}, clear: () => {} }) } as never)
    const executor = new DshExecutor({
      context: { agents: { get: () => ({ id: `worker-${idSameRepo}`, status: 'idle' }) }, get: () => undefined, on: () => () => {} } as never,
      engine: {
        deliveryFailed: (_tid: string, _aid: string, err: string) => { deliveryFailures.push(err) },
        inputsDelivered: () => {},
      } as never,
      store: f.store,
      effects,
      health: { set: () => {}, clear: () => {} } as never,
      machine: { stateDir: f.stateDir } as never,
      lifetime: new AbortController().signal,
      sessions: { ensure: ensureSession, prompt: vi.fn(async () => {}) } as never,
      workspaces: {
        ensureReady: (t, fallback) => ws.ensureReady(t, fallback),
        isPermanentError: error => ws.isPermanentError(error),
      },
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })
    executor.deliver(reopenedSameRepo, reopenedSameRepo.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(ensureSession).not.toHaveBeenCalled()
    expect(deliveryFailures).toHaveLength(1)
    expect(deliveryFailures[0]).toContain('worktree_identity_mismatch')
    expect(effects.pending('delivery', idSameRepo)).toBe(false)
    await effects.drain()

    // Even if persisted state was `absent` with legacy record (NO top-level `activeWtGitDir`/`activeRestoredMarker`,
    // ONLY historical `snapshots[].restoredMarker`), `ensureReady` MUST STILL refuse and NOT overwrite `commonGitDir`!
    const origRecordSameRepo = f.store.workspaces.get(idSameRepo)!
    f.store.workspaces.save({
      ...origRecordSameRepo,
      state: 'absent',
      activeWtGitDir: undefined,
      activeRestoredMarker: undefined,
    })
    await expect(ws.ensureReady(reopenedSameRepo, async () => { throw new Error('must not fallback') })).rejects.toThrow(WorkspaceBlockedError)
    expect(f.store.workspaces.get(idSameRepo)?.commonGitDir).toBe(origRecordSameRepo.commonGitDir)
    expect(f.store.workspaces.get(idSameRepo)?.state).toBe('absent')

    // 4c. Round 5+6 P1 #1: Crash replay after `delete_approved` (and direct `verifyAndRemoveWorktree` after bundle verification)
    //     MUST refuse removing a directory rebuilt as the SAME repo, SAME branch, SAME HEAD, and identical clean content without the original marker!
    const idReplay = 'ff6600006666aaaa'
    const wtReplay = join(f.workRoot, `demo-${idReplay.slice(0, 12)}`)
    const replayBranch = `agent/demo-${idReplay.slice(0, 12)}`
    git(f.base, ['worktree', 'add', '-b', replayBranch, wtReplay, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idReplay, wtReplay, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const replayRec1 = await ws.reclaim(idReplay, 0)
    await ws.restore(idReplay, replayRec1.generation)
    const restoredReplay = f.store.workspaces.get(idReplay)!
    expect(restoredReplay.activeRestoredMarker).toBeTruthy()
    const { plan: replayPlan } = await createWorktreeSnapshot({
      ticketId: idReplay,
      generation: restoredReplay.generation + 1,
      operationId: 'op-crash-replay-id',
      directory: wtReplay,
      workRoot: f.workRoot,
      snapshotsRoot: join(f.stateDir, 'worktree-snapshots'),
    })
    f.store.workspaces.save({
      ...restoredReplay,
      state: 'reclaiming',
      generation: restoredReplay.generation + 1,
      operationId: 'op-crash-replay-id',
      operationPhase: 'delete_approved',
      paseoBarrierOpId: 'op-crash-replay-id',
      recoveryPlan: replayPlan,
      updatedAt: new Date().toISOString(),
    })
    // Remove and recreate the worktree on the EXACT same repo, same branch, same HEAD, clean (without original marker)!
    git(f.base, ['worktree', 'remove', '--force', wtReplay])
    git(f.base, ['worktree', 'add', wtReplay, replayBranch])
    // Direct low-level `verifyAndRemoveWorktree` check (verifies identity AFTER bundle verification & right before `worktree remove --force`)
    await expect(verifyAndRemoveWorktree({
      plan: replayPlan,
      directory: wtReplay,
      workRoot: f.workRoot,
      expectedWtGitDir: restoredReplay.activeWtGitDir,
      expectedMarker: restoredReplay.activeRestoredMarker,
    })).rejects.toThrow(PreDeleteVerificationError)
    expect(existsSync(wtReplay)).toBe(true)
    await ws.reconcile()
    expect(existsSync(wtReplay)).toBe(true)
    const afterReplay = f.store.workspaces.get(idReplay)!
    expect(afterReplay.state).toBe('broken')
    expect(afterReplay.brokenReason).toBe('pre_delete_drift')
    expect(afterReplay.lastError).toMatch(/identity mismatch/i)

    // 4d. Round 6 P0: If another same-repo worktree takes over the path DURING `verifyDirectory()` inside `restore()`,
    //     restore MUST NOT mint a valid marker for the occupant, MUST NOT downgrade `isUniqueCopy` to false,
    //     MUST NOT release the barrier, and auto-GC MUST preserve the unique snapshot bundle + keep-ref!
    const idSwap = 'ff7700007777bbbb'
    const wtSwap = join(f.workRoot, `demo-${idSwap.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idSwap.slice(0, 12)}`, wtSwap, 'origin/HEAD'])
    writeFileSync(join(wtSwap, 'only-in-bundle.txt'), 'unique unsaved file\n')
    f.store.tickets.save(makeTicket(idSwap, wtSwap, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    let swapNowMs = clockMs
    const wsSwap = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async dir => {
        if (dir === wtSwap) {
          git(f.base, ['worktree', 'remove', '--force', wtSwap])
          git(f.base, ['worktree', 'add', '-b', 'agent/swap-during-verify', wtSwap, 'origin/HEAD'])
        }
      },
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
      nowMs: () => swapNowMs,
    })
    const recSwap = await wsSwap.reclaim(idSwap, 0)
    const swapPlan = f.store.workspaces.get(idSwap)!.recoveryPlan!
    const swapBundle = swapPlan.bundlePath!
    const swapKeepRef = swapPlan.baseKeepRef!
    f.releasePaseoBarrier.mockClear()
    await expect(wsSwap.restore(idSwap, recSwap.generation)).rejects.toThrow(/drifted or was replaced/i)
    const afterSwapFail = f.store.workspaces.get(idSwap)!
    expect(afterSwapFail.state).toBe('broken')
    expect(afterSwapFail.brokenReason).toBe('restore_failed')
    expect(afterSwapFail.recoveryPlan?.isUniqueCopy).toBe(true)
    expect(afterSwapFail.snapshots ?? []).toEqual([])
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()
    // Even 200 days later in `auto` mode, the unique bundle + keep-ref MUST still be preserved!
    swapNowMs = Date.parse('2027-07-01T00:00:00.000Z')
    await wsSwap.runAutoSweep()
    expect(existsSync(swapBundle)).toBe(true)
    expect(git(f.base, ['rev-parse', '--verify', swapKeepRef])).toMatch(/^[0-9a-f]{40}$/)
    await wsSwap.drain()

    // 5. Round 4+5 P1 #4 & #5: Queued auto-reclaim ticket whose Paseo agent starts running AFTER initial sweep probe
    //    passes `{ refuseRunning: true }` to archivePaseo, releases barrier on rollback, and skips cleanly without stopping or erroring!
    const idFirst = 'ff4400004444dddd', idBusy = 'ff5500005555eeee'
    const wtFirst = join(f.workRoot, `demo-${idFirst.slice(0, 12)}`)
    const wtBusy = join(f.workRoot, `demo-${idBusy.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idFirst.slice(0, 12)}`, wtFirst, 'origin/HEAD'])
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idBusy.slice(0, 12)}`, wtBusy, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idFirst, wtFirst, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.store.tickets.save(makeTicket(idBusy, wtBusy, { at: '2026-11-02T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    f.releasePaseoBarrier.mockClear()
    const archiveCalls: Array<{ ticketId: string; refuseRunning?: boolean }> = []
    f.archivePaseo.mockImplementation(async (_dir: string, tid: string, _op?: string, opts?: { refuseRunning?: boolean }) => {
      archiveCalls.push({ ticketId: tid, refuseRunning: opts?.refuseRunning })
      if (tid === idBusy && opts?.refuseRunning) {
        throw new Error(`Refusing auto-reclaim archive while bound Paseo agent ag_${tid} is running`)
      }
      return { archived: true, barrierSet: true }
    })
    const sweep4 = await ws.runAutoSweep()
    expect(sweep4.reclaimed).toEqual([idFirst])
    expect(sweep4.failed).toEqual([])
    expect(sweep4.skipped).toContainEqual(expect.objectContaining({ ticketId: idBusy, reason: expect.stringContaining('Refusing auto-reclaim archive') }))
    expect(archiveCalls).toContainEqual({ ticketId: idFirst, refuseRunning: true })
    expect(archiveCalls).toContainEqual({ ticketId: idBusy, refuseRunning: true })
    expect(f.releasePaseoBarrier).toHaveBeenCalledWith(f.stateDir, idBusy, expect.stringMatching(/^reclaim-/), false)
    expect(existsSync(wtBusy)).toBe(true)
    expect(ws.item(idBusy)?.state).toBe('present')
    expect(ws.item(idBusy)?.lastError).toBeUndefined()
    await ws.drain()
  }, 15_000)

  it('Phase 2 Round 7 P0 + P1: verifies untrackedManifest even when newly gitignored, keeps barrier held when probeRestored drifts, blocks tampered barrier_release_failed retry, and re-resolves live ownership on delete', async () => {
    const f = setupFixture()
    let clockMs = Date.parse('2026-12-01T00:00:00.000Z')

    // 1. P0: Merged ticket with untracked file (`fresh_main_plus_untracked`) where newer `main` adds `.gitignore` for it;
    //    file disappears during `verifyDirectory()` -> restore MUST fail, keep barrier & unique snapshot, and auto-GC MUST preserve bundle!
    const idIgnored = 'aa7700001111aaaa'
    const wtIgnored = join(f.workRoot, `demo-${idIgnored.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idIgnored.slice(0, 12)}`, wtIgnored, 'origin/HEAD'])
    writeFileSync(join(wtIgnored, 'notes.secret'), 'precious untracked secret\n')
    f.store.tickets.save(makeTicket(idIgnored, wtIgnored, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'merged' }))

    let verifyHook: ((dir: string) => void) | undefined
    let observeHook: ((tid: string) => void) | undefined
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async dir => { verifyHook?.(dir) },
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: async (dir, tid) => {
        observeHook?.(tid)
        return f.observePaseo(dir, tid)
      },
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })

    const recIgnored = await ws.reclaim(idIgnored, 0)
    const ignoredPlan = f.store.workspaces.get(idIgnored)!.recoveryPlan!
    expect(ignoredPlan.mode).toBe('fresh_main_plus_untracked')
    expect(ignoredPlan.untrackedManifest?.some(e => e.path === 'notes.secret')).toBe(true)
    const ignoredBundle = ignoredPlan.bundlePath!

    // Advance `origin/HEAD` so newer `main` ignores `*.secret`!
    writeFileSync(join(f.base, '.gitignore'), '*.secret\n')
    git(f.base, ['add', '.gitignore'])
    git(f.base, ['commit', '-m', 'ignore secret files'])
    git(f.base, ['push', 'origin', 'HEAD'])
    git(f.base, ['fetch', 'origin'])

    // Delete `notes.secret` during `verifyDirectory()` -> git add -A ignores it, but manifest verification MUST catch it!
    verifyHook = dir => {
      if (dir === wtIgnored) unlinkSync(join(wtIgnored, 'notes.secret'))
    }
    f.releasePaseoBarrier.mockClear()
    await expect(ws.restore(idIgnored, recIgnored.generation)).rejects.toThrow(/manifest entry missing/i)
    verifyHook = undefined
    const afterIgnoredFail = f.store.workspaces.get(idIgnored)!
    expect(afterIgnoredFail.state).toBe('broken')
    expect(afterIgnoredFail.brokenReason).toBe('restore_failed')
    expect(afterIgnoredFail.recoveryPlan?.isUniqueCopy).toBe(true)
    expect(afterIgnoredFail.snapshots ?? []).toEqual([])
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()
    // 200 days later in auto mode -> unique bundle STILL preserved!
    const baseSettings = f.store.settings()
    f.store.saveSettings({
      ...baseSettings,
      paused: false,
      executor: { ...baseSettings.executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 7 },
    })
    clockMs = Date.parse('2027-07-01T00:00:00.000Z')
    await ws.runAutoSweep()
    expect(existsSync(ignoredBundle)).toBe(true)

    // 2. P1 #2: Worktree swapped DURING `probeRestored` (`observePaseo`) -> restore MUST fail BEFORE releasing barrier!
    const idProbeSwap = 'aa7700002222bbbb'
    const wtProbeSwap = join(f.workRoot, `demo-${idProbeSwap.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idProbeSwap.slice(0, 12)}`, wtProbeSwap, 'origin/HEAD'])
    writeFileSync(join(wtProbeSwap, 'keep.txt'), 'probe swap\n')
    f.store.tickets.save(makeTicket(idProbeSwap, wtProbeSwap, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const recProbeSwap = await ws.reclaim(idProbeSwap, 0)
    f.releasePaseoBarrier.mockClear()
    observeHook = tid => {
      if (tid === idProbeSwap && existsSync(wtProbeSwap)) {
        git(f.base, ['worktree', 'remove', '--force', wtProbeSwap])
        git(f.base, ['worktree', 'add', '-b', 'agent/swap-during-probe', wtProbeSwap, 'origin/HEAD'])
      }
    }
    await expect(ws.restore(idProbeSwap, recProbeSwap.generation)).rejects.toThrow(/drifted or was replaced/i)
    observeHook = undefined
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()
    const afterProbeSwap = f.store.workspaces.get(idProbeSwap)!
    expect(afterProbeSwap.state).toBe('broken')
    expect(afterProbeSwap.brokenReason).toBe('restore_failed')
    expect(afterProbeSwap.paseoBarrierOpId).toBe(recProbeSwap.operationId)
    expect(afterProbeSwap.recoveryPlan?.isUniqueCopy).toBe(true)

    // 3. P1 #3: `barrier_release_failed` retry where worktree is replaced DURING `verifyDirectory()`
    //    MUST reject with WorkspaceConflictError, NOT release barrier, and keep `broken(barrier_release_failed)` + active `recoveryPlan`!
    const idRetrySwap = 'aa7700003333cccc'
    const wtRetrySwap = join(f.workRoot, `demo-${idRetrySwap.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idRetrySwap.slice(0, 12)}`, wtRetrySwap, 'origin/HEAD'])
    writeFileSync(join(wtRetrySwap, 'retry-keep.txt'), 'retry keep\n')
    f.store.tickets.save(makeTicket(idRetrySwap, wtRetrySwap, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const recRetrySwap = await ws.reclaim(idRetrySwap, 0)
    f.releasePaseoBarrier.mockRejectedValueOnce(new Error('transient lock busy'))
    await expect(ws.restore(idRetrySwap, recRetrySwap.generation)).rejects.toThrow('transient lock busy')
    const failedBarrier = f.store.workspaces.get(idRetrySwap)!
    expect(failedBarrier.state).toBe('broken')
    expect(failedBarrier.brokenReason).toBe('barrier_release_failed')

    f.releasePaseoBarrier.mockClear()
    f.restoredHooks.length = 0
    verifyHook = dir => {
      if (dir === wtRetrySwap) {
        git(f.base, ['worktree', 'remove', '--force', wtRetrySwap])
        git(f.base, ['worktree', 'add', '-b', 'agent/swap-during-retry-verify', wtRetrySwap, 'origin/HEAD'])
      }
    }
    await expect(ws.restore(idRetrySwap, failedBarrier.generation)).rejects.toThrow(WorkspaceConflictError)
    verifyHook = undefined
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()
    expect(f.restoredHooks).toEqual([])
    const stillBroken = f.store.workspaces.get(idRetrySwap)!
    expect(stillBroken.state).toBe('broken')
    expect(stillBroken.brokenReason).toBe('barrier_release_failed')
    expect(stillBroken.recoveryPlan?.isUniqueCopy).toBe(true)

    // 4. P1 #1 + P2: Original worktree passes Check #1 + `captureDualTrees`, THEN during `onContentVerified`
    //    is moved away (keeping its old wtGitDir + marker valid!) and replaced at `wtMoveSwap` by a detached same-repo worktree
    //    -> Check #2 MUST re-resolve live bidirectional ownership from `wtMoveSwap` and refuse deletion!
    const idMoveSwap = 'aa7700004444dddd'
    const wtMoveSwap = join(f.workRoot, `demo-${idMoveSwap.slice(0, 12)}`)
    const wtMovedAway = join(f.workRoot, `moved-${idMoveSwap.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idMoveSwap.slice(0, 12)}`, wtMoveSwap, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idMoveSwap, wtMoveSwap, { at: '2026-11-30T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const recMove1 = await ws.reclaim(idMoveSwap, 0)
    await ws.restore(idMoveSwap, recMove1.generation)
    const restoredMove = f.store.workspaces.get(idMoveSwap)!
    const { plan: movePlan } = await createWorktreeSnapshot({
      ticketId: idMoveSwap,
      generation: restoredMove.generation + 1,
      operationId: 'op-move-swap',
      directory: wtMoveSwap,
      workRoot: f.workRoot,
      snapshotsRoot: join(f.stateDir, 'worktree-snapshots'),
    })
    let injectedAfterContentCheck = false
    await expect(verifyAndRemoveWorktree({
      plan: movePlan,
      directory: wtMoveSwap,
      workRoot: f.workRoot,
      expectedWtGitDir: restoredMove.activeWtGitDir,
      expectedMarker: restoredMove.activeRestoredMarker,
      onContentVerified: () => {
        injectedAfterContentCheck = true
        git(f.base, ['worktree', 'move', wtMoveSwap, wtMovedAway])
        git(f.base, ['worktree', 'add', '--detach', wtMoveSwap, movePlan.headSha!])
      },
    })).rejects.toThrow(PreDeleteVerificationError)
    expect(injectedAfterContentCheck).toBe(true)
    expect(existsSync(wtMoveSwap)).toBe(true)
    expect(existsSync(wtMovedAway)).toBe(true)
    await ws.drain()
  })

  it('Phase 2 Round 8 P0 + P1: preserves restored gitignored files across GC + next auto-reclaim, verifies compat rebuilt manifest, handles .gitattributes CRLF via --no-filters, and isolates onWorkspaceRestored errors', async () => {
    const f = setupFixture()
    let clockMs = Date.parse('2026-12-01T00:00:00.000Z')
    let verifyHook: ((dir: string) => void) | undefined
    let restoredCallbackHook: ((tid: string) => void) | undefined

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async dir => { verifyHook?.(dir) },
      onWorkspaceRestored: tid => { restoredCallbackHook?.(tid) },
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })

    // 1. P0 #1 + P1 #1: Merged ticket with `notes.secret` AND CRLF `dos.crlf` -> reclaim ->
    //    newer `main` adds `.gitignore` (`*.secret`) AND `.gitattributes` (`*.crlf text`) ->
    //    restore succeeds (`--no-filters`) -> Day 2 snapshot GC deletes old bundle ->
    //    Day 31 auto-reclaim MUST still preserve `notes.secret` & `dos.crlf` -> re-restore recovers BOTH intact!
    const idCycle = 'aa8800001111aaaa'
    const wtCycle = join(f.workRoot, `demo-${idCycle.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idCycle.slice(0, 12)}`, wtCycle, 'origin/HEAD'])
    writeFileSync(join(wtCycle, 'notes.secret'), 'survives gc and next reclaim\n')
    writeFileSync(join(wtCycle, 'dos.crlf'), 'line1\r\nline2\r\n')
    f.store.tickets.save(makeTicket(idCycle, wtCycle, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'merged' }))

    const rec1 = await ws.reclaim(idCycle, 0)
    expect(f.store.workspaces.get(idCycle)?.recoveryPlan?.mode).toBe('fresh_main_plus_untracked')

    // Advance `origin/HEAD` with `.gitignore` ignoring `*.secret` AND `.gitattributes` normalizing `*.crlf`!
    writeFileSync(join(f.base, '.gitignore'), '*.secret\n')
    writeFileSync(join(f.base, '.gitattributes'), '*.crlf text\n')
    git(f.base, ['add', '.gitignore', '.gitattributes'])
    git(f.base, ['commit', '-m', 'add gitignore and gitattributes'])
    git(f.base, ['push', 'origin', 'HEAD'])
    git(f.base, ['fetch', 'origin'])

    // Restore #1 succeeds cleanly even with `.gitattributes` CRLF rule AND `.gitignore` rule!
    const rest1 = await ws.restore(idCycle, rec1.generation)
    expect(rest1.state).toBe('present')
    expect(readFileSync(join(wtCycle, 'notes.secret'), 'utf8')).toBe('survives gc and next reclaim\n')
    expect(readFileSync(join(wtCycle, 'dos.crlf'), 'utf8')).toBe('line1\r\nline2\r\n')
    expect(f.store.workspaces.get(idCycle)?.preservedUntrackedPaths).toEqual(expect.arrayContaining(['notes.secret', 'dos.crlf']))

    // Day 2: Operator manually deletes gen-1 historical snapshot bundle; next auto-reclaim MUST still preserve `notes.secret` & `dos.crlf`!
    const oldBundle1 = f.store.workspaces.get(idCycle)!.snapshots![0]!.bundlePath!
    const snap1 = f.store.workspaces.get(idCycle)!
    await ws.deleteSnapshot(idCycle, snap1.snapshots![0]!.generation, snap1.generation)
    expect(existsSync(oldBundle1)).toBe(false)
    expect(existsSync(wtCycle)).toBe(true)
    const baseSettings = f.store.settings()
    f.store.saveSettings({
      ...baseSettings,
      paused: false,
      executor: { ...baseSettings.executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 30 },
    })

    // Day 31: Auto-reclaim runs -> MUST NOT pick `fresh_main` and drop `notes.secret`!
    clockMs = Date.parse('2027-01-01T00:00:00.000Z')
    const reclaimSweep = await ws.runAutoSweep()
    expect(reclaimSweep.reclaimed).toContain(idCycle)
    expect(existsSync(wtCycle)).toBe(false)
    const afterReclaim2 = f.store.workspaces.get(idCycle)!
    expect(afterReclaim2.recoveryPlan?.mode).toBe('fresh_main_plus_untracked')
    expect(afterReclaim2.recoveryPlan?.untrackedManifest?.map(e => e.path)).toEqual(expect.arrayContaining(['notes.secret', 'dos.crlf']))

    // Restore #2 + P1 #2: Even if `onWorkspaceRestored` throws post-commit, state MUST stay `present` AND `notes.secret` is intact!
    restoredCallbackHook = tid => {
      if (tid === idCycle) throw new Error('simulated post-commit notification failure')
    }
    const rest2 = await ws.restore(idCycle, afterReclaim2.generation)
    restoredCallbackHook = undefined
    expect(rest2.state).toBe('present')
    expect(f.store.workspaces.get(idCycle)?.state).toBe('present')
    expect(f.store.workspaces.get(idCycle)?.brokenReason).toBeUndefined()
    expect(readFileSync(join(wtCycle, 'notes.secret'), 'utf8')).toBe('survives gc and next reclaim\n')
    expect(readFileSync(join(wtCycle, 'dos.crlf'), 'utf8')).toBe('line1\r\nline2\r\n')

    // 2. P0 #2: Compat plan missing `untrackedManifest` rebuilt from frozen Git trees MUST still enforce manifest verification!
    const idCompat = 'aa8800002222bbbb'
    const wtCompat = join(f.workRoot, `demo-${idCompat.slice(0, 12)}`)
    // Check out parent commit before `.gitignore` was added so `compat.secret` starts as normal untracked
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idCompat.slice(0, 12)}`, wtCompat, 'origin/HEAD~1'])
    writeFileSync(join(wtCompat, 'compat.secret'), 'compat secret\n')
    f.store.tickets.save(makeTicket(idCompat, wtCompat, { at: '2026-12-25T00:00:00.000Z', by: 'executor', outcome: 'merged' }))
    const recCompat = await ws.reclaim(idCompat, 0)
    const compatRec = f.store.workspaces.get(idCompat)!
    expect(compatRec.recoveryPlan?.mode).toBe('fresh_main_plus_untracked')
    // Strip stored `untrackedManifest` to simulate compat input requiring rebuild from frozen Git trees
    f.store.workspaces.save({
      ...compatRec,
      recoveryPlan: { ...compatRec.recoveryPlan!, untrackedManifest: undefined },
    })
    verifyHook = dir => {
      if (dir === wtCompat) unlinkSync(join(wtCompat, 'compat.secret'))
    }
    f.releasePaseoBarrier.mockClear()
    await expect(ws.restore(idCompat, recCompat.generation)).rejects.toThrow(/manifest entry missing/i)
    verifyHook = undefined
    const afterCompatFail = f.store.workspaces.get(idCompat)!
    expect(afterCompatFail.state).toBe('broken')
    expect(afterCompatFail.brokenReason).toBe('restore_failed')
    expect(afterCompatFail.recoveryPlan?.isUniqueCopy).toBe(true)
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()
    await ws.drain()
  })

  it('Phase 2 Round 9 P0 + P1: preserves mixed from_snapshot_head untracked files, handles literal :(literal) filenames, retries legacy b7ae5f1 barrier_release_failed records, and enforces size + LFS admission on ignored preserved paths', async () => {
    const f = setupFixture()
    let clockMs = Date.parse('2026-12-01T00:00:00.000Z')
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })

    // 1. P0 #2: Mixed tracked modification + untracked `draft.secret` -> `from_snapshot_head` restore ->
    //    `draft.secret` is carried into `preservedUntrackedPaths` -> new `.gitignore` ignores `*.secret` ->
    //    Day 2 GC removes gen-1 bundle -> Day 31 auto-reclaim MUST still preserve `draft.secret` -> re-restore recovers it!
    const idMixed = 'aa9900001111aaaa'
    const wtMixed = join(f.workRoot, `demo-${idMixed.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idMixed.slice(0, 12)}`, wtMixed, 'origin/HEAD'])
    writeFileSync(join(wtMixed, 'README.md'), 'modified tracked file\n')
    writeFileSync(join(wtMixed, 'draft.secret'), 'mixed untracked draft\n')
    f.store.tickets.save(makeTicket(idMixed, wtMixed, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const mixedRec1 = await ws.reclaim(idMixed, 0)
    expect(f.store.workspaces.get(idMixed)?.recoveryPlan?.mode).toBe('from_snapshot_head')
    await ws.restore(idMixed, mixedRec1.generation)
    expect(readFileSync(join(wtMixed, 'draft.secret'), 'utf8')).toBe('mixed untracked draft\n')
    expect(f.store.workspaces.get(idMixed)?.preservedUntrackedPaths).toContain('draft.secret')

    // Now ignore `*.secret` and clean tracked edits (so next reclaim would falsely look clean without `preservedUntrackedPaths`!)
    git(wtMixed, ['checkout', '--', 'README.md'])
    writeFileSync(join(wtMixed, '.gitignore'), '*.secret\n')
    git(wtMixed, ['add', '.gitignore'])
    git(wtMixed, ['commit', '-m', 'ignore secrets'])
    git(wtMixed, ['push', 'origin', `HEAD:master`])
    git(f.base, ['fetch', 'origin'])

    const mixedSnap = f.store.workspaces.get(idMixed)!
    await ws.deleteSnapshot(idMixed, mixedSnap.snapshots![0]!.generation, mixedSnap.generation)
    const baseSettings = f.store.settings()
    f.store.saveSettings({
      ...baseSettings,
      paused: false,
      executor: { ...baseSettings.executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 30 },
    })

    clockMs = Date.parse('2027-01-01T00:00:00.000Z')
    const mixedReclaim2 = await ws.runAutoSweep()
    expect(mixedReclaim2.reclaimed).toContain(idMixed)
    const mixedAfter2 = f.store.workspaces.get(idMixed)!
    expect(mixedAfter2.recoveryPlan?.mode).not.toBe('fresh_main')
    await ws.restore(idMixed, mixedAfter2.generation)
    expect(readFileSync(join(wtMixed, 'draft.secret'), 'utf8')).toBe('mixed untracked draft\n')

    // 2. P0 #3: Literal filename `:(literal)notes.secret` alongside tracked `notes.secret` when `*.secret` is ignored!
    git(f.base, ['reset', '--hard', 'origin/master'])
    writeFileSync(join(f.base, 'notes.secret'), 'tracked notes\n')
    git(f.base, ['add', '-f', 'notes.secret'])
    git(f.base, ['commit', '-m', 'add tracked notes.secret'])
    git(f.base, ['push', 'origin', 'HEAD'])
    git(f.base, ['fetch', 'origin'])

    const idLit = 'aa9900002222bbbb'
    const wtLit = join(f.workRoot, `demo-${idLit.slice(0, 12)}`)
    // Start before `.gitignore` commit (`origin/HEAD~2`) so `:(literal)notes.secret` starts as regular untracked
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idLit.slice(0, 12)}`, wtLit, 'origin/HEAD~2'])
    writeFileSync(join(wtLit, ':(literal)notes.secret'), 'literal pathspec file\n')
    f.store.tickets.save(makeTicket(idLit, wtLit, { at: '2026-12-25T00:00:00.000Z', by: 'executor', outcome: 'merged' }))
    const litRec1 = await ws.reclaim(idLit, 0)
    await ws.restore(idLit, litRec1.generation)
    expect(readFileSync(join(wtLit, 'notes.secret'), 'utf8')).toBe('tracked notes\n')
    expect(readFileSync(join(wtLit, ':(literal)notes.secret'), 'utf8')).toBe('literal pathspec file\n')

    // Reclaim #2 -> Restore #2 with `*.secret` ignored & tracked `notes.secret` present: MUST bundle literal `:(literal)notes.secret`!
    const litRec2 = await ws.reclaim(idLit, f.store.workspaces.get(idLit)!.generation)
    const litPlan2 = f.store.workspaces.get(idLit)!.recoveryPlan!
    expect(litPlan2.untrackedManifest?.map(e => e.path)).toEqual([':(literal)notes.secret'])
    await ws.restore(idLit, litRec2.generation)
    expect(readFileSync(join(wtLit, 'notes.secret'), 'utf8')).toBe('tracked notes\n')
    expect(readFileSync(join(wtLit, ':(literal)notes.secret'), 'utf8')).toBe('literal pathspec file\n')

    // 3. P1 #1: Pre-upgrade (`b7ae5f1`) `barrier_release_failed` record (NO `restoredMarker`, NO `restoredManifest`,
    //    `wipTree` computed WITHOUT ignored files) MUST retry cleanly when manifest intact, and reject if file vanished!
    const idLegacyRetry = 'aa9900003333cccc'
    const wtLegacyRetry = join(f.workRoot, `demo-${idLegacyRetry.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idLegacyRetry.slice(0, 12)}`, wtLegacyRetry, 'origin/HEAD~2'])
    writeFileSync(join(wtLegacyRetry, 'legacy.secret'), 'legacy secret\n')
    f.store.tickets.save(makeTicket(idLegacyRetry, wtLegacyRetry, { at: '2026-12-25T00:00:00.000Z', by: 'executor', outcome: 'merged' }))
    const legRec1 = await ws.reclaim(idLegacyRetry, 0)
    f.releasePaseoBarrier.mockRejectedValueOnce(new Error('transient barrier busy'))
    await expect(ws.restore(idLegacyRetry, legRec1.generation)).rejects.toThrow('transient barrier busy')
    // Rewrite `restoredFingerprint` to exact pre-upgrade `b7ae5f1` format (legacy wipTree omitting ignored `legacy.secret`, no marker/manifest)
    const legacyFp = await fingerprintWorktree(wtLegacyRetry, f.workRoot, undefined, { legacyGitAddAll: true })
    const legBroken = f.store.workspaces.get(idLegacyRetry)!
    f.store.workspaces.save({ ...legBroken, restoredFingerprint: legacyFp })

    // If ignored file vanished, legacy retry MUST still refuse and NOT release barrier!
    unlinkSync(join(wtLegacyRetry, 'legacy.secret'))
    f.releasePaseoBarrier.mockClear()
    await expect(ws.restore(idLegacyRetry, legBroken.generation)).rejects.toThrow(WorkspaceConflictError)
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()

    // With `legacy.secret` intact, legacy `b7ae5f1` retry MUST succeed, release barrier, and migrate `preservedUntrackedPaths`!
    writeFileSync(join(wtLegacyRetry, 'legacy.secret'), 'legacy secret\n')
    const legRetried = await ws.restore(idLegacyRetry, legBroken.generation)
    expect(legRetried.state).toBe('present')
    expect(f.releasePaseoBarrier).toHaveBeenCalledOnce()
    expect(f.store.workspaces.get(idLegacyRetry)?.preservedUntrackedPaths).toContain('legacy.secret')

    // 4. P1 #2: Preserved ignored file exceeding `maxSnapshotBytes` (highly compressible!) AND matching `filter=lfs`
    //    MUST be caught by admission checks instead of slipping past `--exclude-standard`!
    const wsSmallCap = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      maxSnapshotBytes: 1024,
      fetchOnRestore: false,
      nowMs: () => clockMs,
    })
    writeFileSync(join(wtLegacyRetry, 'legacy.secret'), 'A'.repeat(4096))
    await wsSmallCap.refresh([idLegacyRetry])
    expect(wsSmallCap.item(idLegacyRetry)?.blockers).toContain('snapshot_too_large')
    await expect(wsSmallCap.reclaim(idLegacyRetry, f.store.workspaces.get(idLegacyRetry)!.generation)).rejects.toThrow(/snapshot_too_large/i)
    expect(existsSync(wtLegacyRetry)).toBe(true)

    // Shrink file below cap, add LFS attribute matching ignored `*.secret` -> MUST block with `lfs_dirty_files`!
    writeFileSync(join(wtLegacyRetry, 'legacy.secret'), 'small\n')
    writeFileSync(join(wtLegacyRetry, '.gitattributes'), '*.secret filter=lfs\n')
    await wsSmallCap.refresh([idLegacyRetry])
    expect(wsSmallCap.item(idLegacyRetry)?.blockers).toContain('lfs_dirty_files')
    await expect(wsSmallCap.reclaim(idLegacyRetry, f.store.workspaces.get(idLegacyRetry)!.generation)).rejects.toThrow(/lfs_dirty_files/i)
    expect(existsSync(wtLegacyRetry)).toBe(true)

    await wsSmallCap.drain()
    await ws.drain()
  })

  it('Phase 2 Round 10 P0 + P1: preserves raw bytes on first snapshot under .gitattributes (CRLF/LF), preserves non-UTF-8 symlinks, avoids false pre_delete_drift, and migrates legacy mixed barrier_release_failed records with marker', async () => {
    const f = setupFixture()
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      observePaseo: f.observePaseo,
      fetchOnRestore: false,
    })

    // Repo ALREADY has `.gitattributes` BEFORE any reclaim happens (`*.txt text eol=lf` AND `*.lf text eol=crlf`)!
    writeFileSync(join(f.base, '.gitattributes'), '*.txt text eol=lf\n*.lf text eol=crlf\n')
    git(f.base, ['add', '.gitattributes'])
    git(f.base, ['commit', '-m', 'configure eol gitattributes'])
    git(f.base, ['push', 'origin', 'HEAD'])
    git(f.base, ['fetch', 'origin'])

    // 1. P0 #1 + P1 #2 + P0 #3: First-time mixed `from_snapshot_head` snapshot with tracked edit + CRLF `draft.txt`
    //    (under `eol=lf`) + LF `keep.lf` (under `eol=crlf`) + non-UTF-8 POSIX symlink `raw-sym` (`0x61 0xff 0x62`)!
    const idMixedRaw = 'bb1000001111aaaa'
    const wtMixedRaw = join(f.workRoot, `demo-${idMixedRaw.slice(0, 12)}`)
    const nonUtf8Target = Buffer.from([0x61, 0xff, 0x62])
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idMixedRaw.slice(0, 12)}`, wtMixedRaw, 'origin/HEAD'])
    writeFileSync(join(wtMixedRaw, 'README.md'), 'tracked change\n')
    writeFileSync(join(wtMixedRaw, 'draft.txt'), 'hello\r\nworld\r\n')
    writeFileSync(join(wtMixedRaw, 'keep.lf'), 'unix1\nunix2\n')
    symlinkSync(nonUtf8Target, join(wtMixedRaw, 'raw-sym'))
    f.store.tickets.save(makeTicket(idMixedRaw, wtMixedRaw, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))

    const mixedRawRec = await ws.reclaim(idMixedRaw, 0)
    expect(mixedRawRec.state).toBe('reclaimed')
    expect(f.store.workspaces.get(idMixedRaw)?.recoveryPlan?.mode).toBe('from_snapshot_head')
    const mixedRawRest = await ws.restore(idMixedRaw, mixedRawRec.generation)
    expect(mixedRawRest.state).toBe('present')
    expect(readFileSync(join(wtMixedRaw, 'draft.txt'), 'utf8')).toBe('hello\r\nworld\r\n')
    expect(readFileSync(join(wtMixedRaw, 'keep.lf'), 'utf8')).toBe('unix1\nunix2\n')
    expect(readlinkSync(join(wtMixedRaw, 'raw-sym'), { encoding: 'buffer' }).equals(nonUtf8Target)).toBe(true)

    // 2. P1 #1 + P0 #3: First-time merged quiet worktree (`fresh_main_plus_untracked`) with CRLF `only.txt` under `eol=lf`
    //    AND non-UTF-8 symlink -> MUST NOT trigger false `pre_delete_drift`, and restore preserves exact raw bytes!
    const idQuiet = 'bb1000002222bbbb'
    const wtQuiet = join(f.workRoot, `demo-${idQuiet.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idQuiet.slice(0, 12)}`, wtQuiet, 'origin/HEAD'])
    writeFileSync(join(wtQuiet, 'only.txt'), 'crlf-1\r\ncrlf-2\r\n')
    symlinkSync(nonUtf8Target, join(wtQuiet, 'overlay-sym'))
    f.store.tickets.save(makeTicket(idQuiet, wtQuiet, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'merged' }))

    const quietRec = await ws.reclaim(idQuiet, 0)
    expect(quietRec.state).toBe('reclaimed')
    expect(f.store.workspaces.get(idQuiet)?.recoveryPlan?.mode).toBe('fresh_main_plus_untracked')
    const quietRest = await ws.restore(idQuiet, quietRec.generation)
    expect(quietRest.state).toBe('present')
    expect(readFileSync(join(wtQuiet, 'only.txt'), 'utf8')).toBe('crlf-1\r\ncrlf-2\r\n')
    expect(readlinkSync(join(wtQuiet, 'overlay-sym'), { encoding: 'buffer' }).equals(nonUtf8Target)).toBe(true)

    // 3. P0 #2 + P1 #3: Pre-upgrade `b7ae5f1` `from_snapshot_head` `barrier_release_failed` record retry
    //    MUST migrate `preservedUntrackedPaths` (via `indexTree -> wipTree` diff) AND mint a fresh identity marker
    //    so a subsequent same-repo replacement worktree reusing the same `wtGitDir` is rejected by `ensureReady()`!
    const idLegMixed = 'bb1000003333cccc'
    const wtLegMixed = join(f.workRoot, `demo-${idLegMixed.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idLegMixed.slice(0, 12)}`, wtLegMixed, 'origin/HEAD'])
    writeFileSync(join(wtLegMixed, 'README.md'), 'legacy tracked edit\n')
    writeFileSync(join(wtLegMixed, 'legacy-draft.secret'), 'legacy mixed draft\n')
    f.store.tickets.save(makeTicket(idLegMixed, wtLegMixed, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const legMixRec = await ws.reclaim(idLegMixed, 0)
    f.releasePaseoBarrier.mockRejectedValueOnce(new Error('transient lock busy'))
    await expect(ws.restore(idLegMixed, legMixRec.generation)).rejects.toThrow('transient lock busy')

    // Simulate exact `b7ae5f1` record (no `restoredMarker`, no `restoredManifest`, no `restoredPreservedPaths`, legacy `git add -A` fp)
    const legMixFp = await fingerprintWorktree(wtLegMixed, f.workRoot, undefined, { legacyGitAddAll: true })
    const legMixBroken = f.store.workspaces.get(idLegMixed)!
    f.store.workspaces.save({ ...legMixBroken, restoredFingerprint: legMixFp })

    const legMixRetried = await ws.restore(idLegMixed, legMixBroken.generation)
    expect(legMixRetried.state).toBe('present')
    const migratedRec = f.store.workspaces.get(idLegMixed)!
    expect(migratedRec.preservedUntrackedPaths).toContain('legacy-draft.secret')
    expect(migratedRec.activeRestoredMarker).toBeTruthy()
    expect(migratedRec.snapshots?.[0]?.restoredMarker).toBe(migratedRec.activeRestoredMarker)

    // Replace migrated worktree with another legitimate same-repo worktree reusing the same `wtGitDir` path -> `ensureReady` MUST block!
    git(f.base, ['worktree', 'remove', '--force', wtLegMixed])
    git(f.base, ['worktree', 'add', '-b', 'agent/migrated-swap-occupant', wtLegMixed, 'origin/HEAD'])
    const reopenedLegMix = makeTicket(idLegMixed, wtLegMixed)
    await expect(ws.ensureReady(reopenedLegMix, async () => { throw new Error('must not fallback') })).rejects.toThrow(WorkspaceBlockedError)
    await ws.drain()
  }, 15_000)

  it('Phase 2: legacy b7ae5f1 barrier_release_failed retry verifies untracked entries from frozen plan bundle (not liveFp) and keeps snapshot intact', async () => {
    const f = setupFixture()
    let fakeNowMs = Date.parse('2026-12-03T00:00:00.000Z')
    f.store.saveSettings({
      ...f.store.settings(),
      executor: { ...f.store.settings().executor, worktreeAutoReclaim: 'auto', worktreeRetentionDays: 30 },
    })

    const id = 'cc1100001111aaaa'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'README.md'), 'tracked edit in legacy snapshot\n')
    writeFileSync(join(wt, 'draft.secret'), 'sole-copy-legacy-secret\n')
    f.store.tickets.save(makeTicket(id, wt, { at: '2026-12-02T00:00:00.000Z', by: 'executor', outcome: 'completed' }))

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      observePaseo: f.observePaseo,
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      fetchOnRestore: false,
      nowMs: () => fakeNowMs,
    })

    const rec1 = await ws.reclaim(id, 0)
    // Add `*.secret` to repo `.git/info/exclude` AFTER reclaim, simulating newly-ignored untracked file.
    const commonGitDir = join(f.base, '.git')
    writeFileSync(join(commonGitDir, 'info', 'exclude'), '*.secret\n')

    // Restore worktree and fail barrier release, then reshape record into exact `b7ae5f1` format:
    // no `untrackedEncoding`, no `preservedPaths`, no `restoredMarker`/`restoredManifest`/`restoredPreservedPaths`,
    // and legacy `git add -A` fingerprint (which already omits the newly-ignored `draft.secret`!).
    f.releasePaseoBarrier.mockRejectedValueOnce(new Error('transient barrier lock'))
    await expect(ws.restore(id, rec1.generation)).rejects.toThrow('transient barrier lock')
    const legacyFp = await fingerprintWorktree(wt, f.workRoot, undefined, { legacyGitAddAll: true })
    const broken = f.store.workspaces.get(id)!
    const legacyPlan = { ...broken.recoveryPlan! }
    delete legacyPlan.untrackedEncoding
    delete legacyPlan.preservedPaths
    f.store.workspaces.save({ ...broken, recoveryPlan: legacyPlan, restoredFingerprint: legacyFp })
    // Prune loose objects so verification MUST reconstruct expected entries from `plan.bundlePath`.
    git(f.base, ['gc', '--prune=now'])

    // Delete `draft.secret` on disk: legacy `liveFp` alone would still match `legacyFp`, so retry MUST inspect
    // `plan`'s frozen bundle, detect the missing file, refuse barrier release, and keep `isUniqueCopy: true`!
    unlinkSync(join(wt, 'draft.secret'))
    f.releasePaseoBarrier.mockClear()
    await expect(ws.restore(id, broken.generation)).rejects.toThrow(WorkspaceConflictError)
    expect(f.releasePaseoBarrier).not.toHaveBeenCalled()
    const stillBroken = f.store.workspaces.get(id)!
    expect(stillBroken.state).toBe('broken')
    expect(stillBroken.brokenReason).toBe('barrier_release_failed')
    expect(stillBroken.recoveryPlan?.isUniqueCopy).toBe(true)
    expect(existsSync(legacyPlan.bundlePath!)).toBe(true)

    // Advance 200 days and run auto-sweep: bundle MUST NEVER be deleted!
    fakeNowMs += 200 * 24 * 60 * 60 * 1000
    await ws.runAutoSweep()
    expect(existsSync(legacyPlan.bundlePath!)).toBe(true)

    // Restore `draft.secret` back on disk -> retry MUST succeed, migrate `preservedUntrackedPaths`, and mint marker!
    writeFileSync(join(wt, 'draft.secret'), 'sole-copy-legacy-secret\n')
    const retried = await ws.restore(id, stillBroken.generation)
    expect(retried.state).toBe('present')
    const finalized = f.store.workspaces.get(id)!
    expect(finalized.preservedUntrackedPaths).toContain('draft.secret')
    expect(finalized.activeRestoredMarker).toBeTruthy()
    await ws.drain()
  })

  it('Phase 2: strict UTF-8 path decoding blocks non-UTF-8 POSIX filenames without collapsing to U+FFFD', async () => {
    // Direct byte-level test: `61 ff` vs `61 ef bf bd` must NEVER collapse to the same `a\uFFFD` string.
    expect(() => strictDecodeGitPaths(Buffer.from([0x61, 0xff, 0x00, 0x61, 0xef, 0xbf, 0xbd, 0x00]))).toThrow(NonUtf8PathError)
    // Valid UTF-8 (including literal U+FFFD and leading UTF-8 BOM) must decode losslessly without stripping BOM.
    expect(strictDecodeGitPaths(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x00, 0x61, 0xef, 0xbf, 0xbd, 0x00]))).toBe('\uFEFFa\0a\uFFFD\0')

    // End-to-end Git index & tree test: inject raw non-UTF-8 path bytes into a real worktree index.
    const f = setupFixture()
    const id = 'cc1100002222bbbb'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    const headTree = git(wt, ['rev-parse', 'HEAD^{tree}'])
    const b1 = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: wt, input: Buffer.from('raw-one') }).toString('utf8').trim()
    const b2 = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: wt, input: Buffer.from('raw-two') }).toString('utf8').trim()
    execFileSync('git', ['update-index', '-z', '--index-info'], {
      cwd: wt,
      input: Buffer.concat([
        Buffer.from(`100644 ${b1}\t`), Buffer.from([0x61, 0xff, 0x00]),
        Buffer.from(`100644 ${b2}\t`), Buffer.from([0x61, 0xef, 0xbf, 0xbd, 0x00]),
      ]),
    })
    const badTree = git(wt, ['write-tree'])
    const inspected = await inspectWorktree(wt, f.workRoot)
    expect(inspected.probe.blockers).toContain('non_utf8_filename')
    await expect(deriveAddedPathsBetweenTrees(join(f.base, '.git'), headTree, badTree)).rejects.toThrow(NonUtf8PathError)
  })

  it('Phase 2: legacy b7ae5f1 delete_approved crash replay and first restore preserve legacy Git filter / working-tree-encoding semantics', async () => {
    const f = setupFixture()
    // Configure both `text eol=lf` and `working-tree-encoding=UTF-16LE` on the repo.
    writeFileSync(join(f.base, '.gitattributes'), '*.txt text eol=lf\n*.ps1 working-tree-encoding=UTF-16LE\n')
    git(f.base, ['add', '.gitattributes'])
    git(f.base, ['commit', '-m', 'add text and utf16 attributes'])
    git(f.base, ['push', 'origin', 'HEAD'])

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      observePaseo: f.observePaseo,
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      fetchOnRestore: false,
    })

    // Helper that creates a genuine `b7ae5f1`-style bundle + RecoveryPlan (captured via `git add -A`, no `untrackedEncoding`).
    const buildLegacyPlan = async (ticketId: string, wtDir: string, gen: number) => {
      const commonGitDir = join(f.base, '.git')
      const headSha = git(wtDir, ['rev-parse', 'HEAD'])
      const branch = git(wtDir, ['symbolic-ref', '--short', 'HEAD'])
      const fp = await fingerprintWorktree(wtDir, f.workRoot, undefined, { legacyGitAddAll: true })
      const idxCommit = git(f.base, ['commit-tree', fp.indexTree, '-p', headSha, '-m', 'legacy-idx'])
      const wipCommit = git(f.base, ['commit-tree', fp.wipTree, '-p', headSha, '-m', 'legacy-wip'])
      const snapDir = join(f.stateDir, 'worktree-snapshots', ticketId, `gen-${gen}`)
      mkdirSync(snapDir, { recursive: true })
      const bundlePath = join(snapDir, 'snapshot.bundle')
      const refPrefix = `refs/dsh-snap/legacy-${ticketId}`
      git(f.base, ['update-ref', `${refPrefix}/index`, idxCommit])
      git(f.base, ['update-ref', `${refPrefix}/wip`, wipCommit])
      git(f.base, ['bundle', 'create', bundlePath, `^${headSha}`, `${refPrefix}/index`, `${refPrefix}/wip`])
      git(f.base, ['update-ref', '-d', `${refPrefix}/index`])
      git(f.base, ['update-ref', '-d', `${refPrefix}/wip`])
      const { createHash } = await import('node:crypto')
      const bundleBuf = readFileSync(bundlePath)
      const bundleSha256 = createHash('sha256').update(bundleBuf).digest('hex')
      const baseKeepRef = `refs/dsh-keep/${ticketId}/gen-${gen}`
      git(f.base, ['update-ref', baseKeepRef, headSha])
      return {
        mode: 'from_snapshot_head' as const,
        generation: gen,
        createdAt: '2026-12-01T00:00:00.000Z',
        managedRepo: f.base,
        commonGitDir,
        branch,
        headSha,
        baseSha: headSha,
        baseKeepRef,
        indexTree: fp.indexTree,
        wipTree: fp.wipTree,
        snapshotDir: snapDir,
        bundlePath,
        bundleSha256,
        bundleBytes: bundleBuf.length,
        hasUnmergedCommits: false,
        hasIndexChanges: false,
        hasWorktreeChanges: true,
        untrackedCount: 1,
        isUniqueCopy: true,
      }
    }

    // 1. Legacy `delete_approved` crash replay on untouched CRLF file under `*.txt text eol=lf` AND a newly-ignored
    //    `draft.secret` (via shared `.git/info/exclude` added during downtime) must NOT false-drift!
    const idReplay = 'cc1100003333cccc'
    const wtReplay = join(f.workRoot, `demo-${idReplay.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idReplay.slice(0, 12)}`, wtReplay, 'origin/HEAD'])
    writeFileSync(join(wtReplay, 'README.md'), 'legacy replay tracked edit\n')
    writeFileSync(join(wtReplay, 'legacy.txt'), Buffer.from('line1\r\nline2\r\n'))
    writeFileSync(join(wtReplay, 'replay.secret'), 'legacy secret before exclude update\n')
    f.store.tickets.save(makeTicket(idReplay, wtReplay, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const replayPlan = await buildLegacyPlan(idReplay, wtReplay, 1)
    // Shared `.git/info/exclude` adds `*.secret` while host is down before replay!
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '*.secret\n')
    f.store.workspaces.save({
      ticketId: idReplay,
      directory: wtReplay,
      managedRepo: f.base,
      commonGitDir: join(f.base, '.git'),
      state: 'reclaiming',
      generation: 1,
      operationId: 'legacy-op-1',
      operationPhase: 'delete_approved',
      paseoBarrierOpId: 'legacy-op-1',
      recoveryPlan: replayPlan,
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    await ws.reconcile()
    expect(f.store.workspaces.get(idReplay)?.state).toBe('reclaimed')
    expect(existsSync(wtReplay)).toBe(false)
    // Clear exclude before constructing `firstPlan` so `draft.secret` is captured by legacy `git add -A`.
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '')

    // 2. First restore by new code of an already-reclaimed legacy `from_snapshot_head` plan containing BOTH
    //    a `working-tree-encoding=UTF-16LE` untracked file AND a newly-ignored `draft.secret` file!
    const idFirst = 'cc1100004444dddd'
    const wtFirst = join(f.workRoot, `demo-${idFirst.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idFirst.slice(0, 12)}`, wtFirst, 'origin/HEAD'])
    const utf16Content = Buffer.from('Write-Host "hello legacy"\n', 'utf16le')
    writeFileSync(join(wtFirst, 'README.md'), 'legacy utf16 tracked edit\n')
    writeFileSync(join(wtFirst, 'script.ps1'), utf16Content)
    writeFileSync(join(wtFirst, 'draft.secret'), 'legacy secret kept across ignore\n')
    f.store.tickets.save(makeTicket(idFirst, wtFirst, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const firstPlan = await buildLegacyPlan(idFirst, wtFirst, 1)
    git(f.base, ['worktree', 'remove', '--force', wtFirst])
    // Add `*.secret` to `.git/info/exclude` AFTER legacy reclaim and BEFORE first restore!
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '*.secret\n')
    f.store.workspaces.save({
      ticketId: idFirst,
      directory: wtFirst,
      managedRepo: f.base,
      commonGitDir: join(f.base, '.git'),
      state: 'reclaimed',
      generation: 2,
      recoveryPlan: firstPlan,
      updatedAt: '2026-12-01T00:00:00.000Z',
    })

    const restored = await ws.restore(idFirst, 2)
    expect(restored.state).toBe('present')
    expect(readFileSync(join(wtFirst, 'script.ps1')).equals(utf16Content)).toBe(true)
    expect(readFileSync(join(wtFirst, 'draft.secret'), 'utf8')).toBe('legacy secret kept across ignore\n')
    const afterFirst = f.store.workspaces.get(idFirst)!
    expect(afterFirst.preservedUntrackedPaths).toEqual(expect.arrayContaining(['script.ps1', 'draft.secret']))
    await ws.drain()
  })

  it('Phase 2: admission blocks git add -N, untracked .gitattributes, custom untracked filters/encodings, and legacy non-UTF-8 overlay manifests; restore still bypasses newly added smudge filters', async () => {
    const f = setupFixture()
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      observePaseo: f.observePaseo,
      archivePaseo: f.archivePaseo,
      releasePaseoBarrier: f.releasePaseoBarrier,
      fetchOnRestore: false,
    })

    // 1. `git add -N` (intent-to-add, both present AND deleted on disk) MUST be blocked with `intent_to_add_files`!
    const idIta = 'cc1100005555eeee'
    const wtIta = join(f.workRoot, `demo-${idIta.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idIta.slice(0, 12)}`, wtIta, 'origin/HEAD'])
    writeFileSync(join(wtIta, 'draft-ita.txt'), 'a\r\nb\n')
    git(wtIta, ['add', '-N', 'draft-ita.txt'])
    expect((await inspectWorktree(wtIta, f.workRoot)).probe.blockers).toContain('intent_to_add_files')
    // Even if deleted on disk while still in index as intent-to-add, STILL blocked!
    unlinkSync(join(wtIta, 'draft-ita.txt'))
    expect((await inspectWorktree(wtIta, f.workRoot)).probe.blockers).toContain('intent_to_add_files')
    f.store.tickets.save(makeTicket(idIta, wtIta, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    await expect(ws.reclaim(idIta, 0)).rejects.toThrow(/intent_to_add_files/i)
    expect(existsSync(wtIta)).toBe(true)

    // 2. Untracked `.gitattributes` (visible, `.git/info/exclude`-ignored, subdirectory, AND case-variant `.GitAttributes`
    //    on case-insensitive hosts) MUST be blocked with `untracked_gitattributes` and refused by `reclaim()`,
    //    preserving the worktree directory and tracked file's exact raw bytes!
    const idAttr = 'cc1100006666ffff'
    const wtAttr = join(f.workRoot, `demo-${idAttr.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idAttr.slice(0, 12)}`, wtAttr, 'origin/HEAD'])
    const trackedCrlf = Buffer.from('line1\r\nline2\r\n')
    writeFileSync(join(wtAttr, 'README.md'), trackedCrlf)
    writeFileSync(join(wtAttr, '.gitattributes'), '*.md text eol=crlf\n')
    f.store.tickets.save(makeTicket(idAttr, wtAttr, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    expect((await inspectWorktree(wtAttr, f.workRoot)).probe.blockers).toContain('untracked_gitattributes')

    // Ignored via `.git/info/exclude`: `ls-files --others --exclude-standard` omits it, but `reclaim()` MUST still reject!
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '.gitattributes\n.GitAttributes\n')
    expect((await inspectWorktree(wtAttr, f.workRoot)).probe.blockers).toContain('untracked_gitattributes')
    await expect(ws.reclaim(idAttr, 0)).rejects.toThrow(/untracked_gitattributes/i)
    expect(existsSync(wtAttr)).toBe(true)
    expect(readFileSync(join(wtAttr, 'README.md')).equals(trackedCrlf)).toBe(true)

    // Case-variant `.GitAttributes` (relevant on case-insensitive FS like macOS APFS) MUST also be rejected by `reclaim()`!
    unlinkSync(join(wtAttr, '.gitattributes'))
    writeFileSync(join(wtAttr, '.GitAttributes'), '*.md text eol=crlf\n')
    let coreIgnoreCase = 'false'
    try { coreIgnoreCase = git(wtAttr, ['config', '--type=bool', '--get', 'core.ignorecase']) } catch { /* unset on case-sensitive FS */ }
    if (coreIgnoreCase === 'true') {
      expect((await inspectWorktree(wtAttr, f.workRoot)).probe.blockers).toContain('untracked_gitattributes')
      const genAttr = f.store.workspaces.get(idAttr)?.generation ?? 0
      await expect(ws.reclaim(idAttr, genAttr)).rejects.toThrow(/untracked_gitattributes/i)
      expect(existsSync(wtAttr)).toBe(true)
      expect(readFileSync(join(wtAttr, 'README.md')).equals(trackedCrlf)).toBe(true)
    }
    unlinkSync(join(wtAttr, '.GitAttributes'))

    // Subdirectory ignored `.gitattributes` along a tracked path MUST also be caught!
    mkdirSync(join(wtAttr, 'sub'), { recursive: true })
    writeFileSync(join(wtAttr, 'sub', 'note.txt'), 'sub tracked\n')
    git(wtAttr, ['add', 'sub/note.txt'])
    writeFileSync(join(wtAttr, 'sub', '.gitattributes'), '*.txt text eol=crlf\n')
    expect((await inspectWorktree(wtAttr, f.workRoot)).probe.blockers).toContain('untracked_gitattributes')
    const genSub = f.store.workspaces.get(idAttr)?.generation ?? 0
    await expect(ws.reclaim(idAttr, genSub)).rejects.toThrow(/untracked_gitattributes/i)
    expect(existsSync(wtAttr)).toBe(true)
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '')

    // 2b. Crash replay (`delete_approved`) MUST also re-check untracked `.gitattributes`:
    //     if an ignored `.gitattributes` (`*.md text eol=crlf`) + CRLF edit appear during downtime, `reconcile()` MUST
    //     refuse deletion (even though Git cleans CRLF back to the same LF blob OID!) and preserve directory & CRLF bytes!
    const idReplayAttr = 'cc1100006667ffff'
    const wtReplayAttr = join(f.workRoot, `demo-${idReplayAttr.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idReplayAttr.slice(0, 12)}`, wtReplayAttr, 'origin/HEAD'])
    writeFileSync(join(wtReplayAttr, 'README.md'), 'line1\nline2\n')
    f.store.tickets.save(makeTicket(idReplayAttr, wtReplayAttr, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const { plan: replayAttrPlan } = await createWorktreeSnapshot({
      ticketId: idReplayAttr,
      generation: 1,
      operationId: 'op-replay-attr',
      directory: wtReplayAttr,
      workRoot: f.workRoot,
      snapshotsRoot: join(f.stateDir, 'worktree-snapshots'),
    })
    f.store.workspaces.save({
      ticketId: idReplayAttr,
      directory: wtReplayAttr,
      managedRepo: f.base,
      commonGitDir: join(f.base, '.git'),
      state: 'reclaiming',
      generation: 1,
      operationId: 'op-replay-attr',
      operationPhase: 'delete_approved',
      paseoBarrierOpId: 'op-replay-attr',
      recoveryPlan: replayAttrPlan,
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    // Simulate downtime mutation: ignored `.gitattributes` + LF->CRLF change that would otherwise hash to the same LF OID!
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '.gitattributes\n')
    writeFileSync(join(wtReplayAttr, '.gitattributes'), '*.md text eol=crlf\n')
    const crlfDuringDowntime = Buffer.from('line1\r\nline2\r\n')
    writeFileSync(join(wtReplayAttr, 'README.md'), crlfDuringDowntime)
    await ws.reconcile()
    const afterReplayAttr = f.store.workspaces.get(idReplayAttr)!
    expect(afterReplayAttr.state).toBe('broken')
    expect(afterReplayAttr.brokenReason).toBe('pre_delete_drift')
    expect(existsSync(wtReplayAttr)).toBe(true)
    expect(existsSync(join(wtReplayAttr, '.gitattributes'))).toBe(true)
    expect(readFileSync(join(wtReplayAttr, 'README.md')).equals(crlfDuringDowntime)).toBe(true)
    writeFileSync(join(f.base, '.git', 'info', 'exclude'), '')

    // 3. Committed `.gitattributes` with custom `filter` / `working-tree-encoding` blocks untracked matching files!
    git(f.base, ['config', 'filter.reqsmudge.clean', 'python3 -c "import sys; sys.stdout.buffer.write(b\'HEADER\' + sys.stdin.buffer.read())"'])
    git(f.base, ['config', 'filter.reqsmudge.smudge', 'python3 -c "import sys; d=sys.stdin.buffer.read(); assert d.startswith(b\'HEADER\'); sys.stdout.buffer.write(d[6:])"'])
    git(f.base, ['config', 'filter.reqsmudge.required', 'true'])
    writeFileSync(join(f.base, '.gitattributes'), '*.enc filter=reqsmudge\n*.ps1 working-tree-encoding=UTF-16LE\n')
    writeFileSync(join(f.base, 'tracked.enc'), 'initial-tracked-payload\n')
    git(f.base, ['add', '.gitattributes', 'tracked.enc'])
    git(f.base, ['commit', '-m', 'configure required smudge filter and utf16 encoding'])
    git(f.base, ['push', 'origin', 'HEAD'])

    const idFilter = 'cc1100007777aaaa'
    const wtFilter = join(f.workRoot, `demo-${idFilter.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idFilter.slice(0, 12)}`, wtFilter, 'origin/HEAD'])
    writeFileSync(join(wtFilter, 'raw.enc'), 'raw-untracked-without-header\r\n')
    expect((await inspectWorktree(wtFilter, f.workRoot)).probe.blockers).toContain('unsupported_untracked_attributes')
    unlinkSync(join(wtFilter, 'raw.enc'))
    writeFileSync(join(wtFilter, 'raw.ps1'), Buffer.from('Write-Host hi\n', 'utf16le'))
    expect((await inspectWorktree(wtFilter, f.workRoot)).probe.blockers).toContain('unsupported_untracked_attributes')

    // 4. Defense-in-depth: a raw snapshot taken BEFORE a required smudge filter was added still restores cleanly
    //    (tracked `.enc` smudges normally, while raw untracked `.later` bypasses checkout smudge filter!).
    const idDefense = 'cc1100008888bbbb'
    const wtDefense = join(f.workRoot, `demo-${idDefense.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idDefense.slice(0, 12)}`, wtDefense, 'origin/HEAD'])
    writeFileSync(join(wtDefense, 'tracked.enc'), 'updated-tracked-payload\n')
    const rawLater = Buffer.from('raw-without-header\r\n')
    writeFileSync(join(wtDefense, 'raw.later'), rawLater)
    f.store.tickets.save(makeTicket(idDefense, wtDefense, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const recDef = await ws.reclaim(idDefense, 0)
    expect(recDef.state).toBe('reclaimed')
    // Add `*.later filter=reqsmudge` into repo `.git/info/attributes` AFTER reclaim!
    writeFileSync(join(f.base, '.git', 'info', 'attributes'), '*.later filter=reqsmudge\n')
    const restDef = await ws.restore(idDefense, recDef.generation)
    expect(restDef.state).toBe('present')
    expect(readFileSync(join(wtDefense, 'tracked.enc'), 'utf8')).toBe('updated-tracked-payload\n')
    expect(readFileSync(join(wtDefense, 'raw.later')).equals(rawLater)).toBe(true)

    // 5. Legacy `b7ae5f1` `fresh_main_plus_untracked` with collapsed non-UTF-8 manifest (`61 ff` + `61 ef bf bd`)
    //    MUST fail closed (`SnapshotIntegrityError`) on restore instead of silently dropping one filename!
    const idBadOverlay = 'cc1100009999cccc'
    const wtBadOverlay = join(f.workRoot, `demo-${idBadOverlay.slice(0, 12)}`)
    const commonGitDir = join(f.base, '.git')
    const headSha = git(f.base, ['rev-parse', 'origin/HEAD'])
    const headTree = git(f.base, ['rev-parse', `${headSha}^{tree}`])
    const sameBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.base, input: Buffer.from('identical-content\n') }).toString('utf8').trim()
    const tmpIdx = join(f.stateDir, 'bad-overlay.idx')
    execFileSync('git', ['read-tree', headTree], { cwd: f.base, env: { ...process.env, GIT_INDEX_FILE: tmpIdx } })
    execFileSync('git', ['update-index', '-z', '--index-info'], {
      cwd: f.base,
      env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
      input: Buffer.concat([
        Buffer.from(`100644 ${sameBlob}\t`), Buffer.from([0x61, 0xff, 0x00]),
        Buffer.from(`100644 ${sameBlob}\t`), Buffer.from([0x61, 0xef, 0xbf, 0xbd, 0x00]),
      ]),
    })
    const badWipTree = execFileSync('git', ['write-tree'], { cwd: f.base, env: { ...process.env, GIT_INDEX_FILE: tmpIdx } }).toString('utf8').trim()
    unlinkSync(tmpIdx)
    const badWipCommit = git(f.base, ['commit-tree', badWipTree, '-p', headSha, '-m', 'bad-overlay-wip'])
    const snapDir = join(f.stateDir, 'worktree-snapshots', idBadOverlay, 'gen-1')
    mkdirSync(snapDir, { recursive: true })
    const badBundle = join(snapDir, 'snapshot.bundle')
    git(f.base, ['update-ref', 'refs/dsh-snap/bad-ov/wip', badWipCommit])
    git(f.base, ['bundle', 'create', badBundle, `^${headSha}`, 'refs/dsh-snap/bad-ov/wip'])
    git(f.base, ['update-ref', '-d', 'refs/dsh-snap/bad-ov/wip'])
    const { createHash } = await import('node:crypto')
    const badBuf = readFileSync(badBundle)
    f.store.tickets.save(makeTicket(idBadOverlay, wtBadOverlay, { at: '2026-12-01T00:00:00.000Z', by: 'executor', outcome: 'merged' }))
    f.store.workspaces.save({
      ticketId: idBadOverlay,
      directory: wtBadOverlay,
      managedRepo: f.base,
      commonGitDir,
      state: 'reclaimed',
      generation: 1,
      recoveryPlan: {
        mode: 'fresh_main_plus_untracked',
        generation: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        managedRepo: f.base,
        commonGitDir,
        branch: `agent/demo-${idBadOverlay.slice(0, 12)}`,
        headSha,
        baseSha: headSha,
        wipTree: badWipTree,
        snapshotDir: snapDir,
        bundlePath: badBundle,
        bundleSha256: createHash('sha256').update(badBuf).digest('hex'),
        bundleBytes: badBuf.length,
        hasUnmergedCommits: false,
        hasIndexChanges: false,
        hasWorktreeChanges: true,
        untrackedCount: 2,
        // Simulated legacy `b7ae5f1` lenient UTF-8 manifest where `61 ff` and `61 ef bf bd` collapsed to `a\uFFFD`!
        untrackedManifest: [
          { path: 'a\uFFFD', mode: '100644', oid: sameBlob, size: 18, kind: 'file' },
          { path: 'a\uFFFD', mode: '100644', oid: sameBlob, size: 18, kind: 'file' },
        ],
        isUniqueCopy: true,
      },
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    await expect(ws.restore(idBadOverlay, 1)).rejects.toThrow(SnapshotIntegrityError)
    expect(existsSync(badBundle)).toBe(true)
    await ws.drain()
  })

  it('Phase 2: resetPaseoBinding enforces CAS, quiesces writers, and updates observation', async () => {
    const f = setupFixture()
    const id = 'dd1100001111aaaa'
    const wt = join(f.workRoot, `demo-${id.slice(0, 12)}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-20T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const resetMock = vi.fn(async () => ({ creationGeneration: 1, label: `superagent-${id}-g1`, uncertainRequests: ['req-1'] }))
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: f.quiesceTicket,
      verifyDirectory: async () => {},
      observePaseo: vi.fn(async () => ({
        bound: true,
        workspaceId: `wks_${id}`,
        ownership: 'created' as const,
        archived: false,
        agentMissing: true,
        checkedAt: new Date().toISOString(),
      })),
      resetPaseoBinding: resetMock,
    })

    await ws.refresh([id])
    expect(ws.item(id)?.actions.resetPaseoBinding).toBe(true)
    await expect(ws.resetPaseoBinding(id, 99)).rejects.toThrow(WorkspaceConflictError)
    const res = await ws.resetPaseoBinding(id, 0)
    expect(res).toEqual({
      ticketId: id,
      generation: 1,
      creationGeneration: 1,
      label: `superagent-${id}-g1`,
      uncertainRequests: ['req-1'],
    })
    expect(resetMock).toHaveBeenCalledOnce()
    expect(f.quiesceTicket).toHaveBeenCalledWith(id, 'paseo successor reset')
  })

  it('batch reclaim enforces server-side retention & generation lock inside per-ticket locks and never expands frozen targets', async () => {
    const f = setupFixture()
    const nowMs = Date.parse('2026-12-04T00:00:00.000Z')
    const oldAt = '2026-11-20T00:00:00.000Z'
    const oldAt2 = '2026-11-21T00:00:00.000Z'
    const oldAt3 = '2026-11-22T00:00:00.000Z'
    const oldAt4 = '2026-11-23T00:00:00.000Z'
    const recentAt = '2026-12-02T00:00:00.000Z'

    const idOk = 'bb1100001111aaaa'
    const idUpdatedQueued = 'bb2200002222bbbb'
    const idGenChanged = 'bb3300003333cccc'
    const idUpdatedMidReclaim = 'bb4400004444dddd'
    const idAddedLater = 'bb5500005555eeee'

    const makeWt = (id: string, at: string) => {
      const wt = join(f.workRoot, `wt-${id}`)
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'work.txt'), `data-${id}\n`)
      f.store.tickets.save(makeTicket(id, wt, { at, by: 'executor', outcome: 'completed' }, at))
      return wt
    }
    const wtOk = makeWt(idOk, oldAt)
    const wtUpdatedQueued = makeWt(idUpdatedQueued, oldAt2)
    const wtGenChanged = makeWt(idGenChanged, oldAt3)
    const wtUpdatedMidReclaim = makeWt(idUpdatedMidReclaim, oldAt4)

    let mutatedDuringBatch = false
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      nowMs: () => nowMs,
      quiesceTicket: async (ticketId, reason) => {
        if (ticketId === idOk && reason === 'workspace reclaim' && !mutatedDuringBatch) {
          mutatedDuringBatch = true
          // 1) Queued ticket receives fresh activity inside the 7-day retention window.
          const t2 = f.store.tickets.get(idUpdatedQueued)!
          f.store.tickets.save({ ...t2, updatedAt: recentAt })
          // 2) Queued ticket changes workspace generation while waiting.
          const rec3 = f.store.workspaces.get(idGenChanged)!
          f.store.workspaces.save({ ...rec3, generation: rec3.generation + 1 })
          // 3) A brand-new eligible ticket appears AFTER batch start -> must NOT be added to the frozen batch.
          makeWt(idAddedLater, oldAt)
        }
        if (ticketId === idUpdatedMidReclaim && reason === 'workspace reclaim recheck') {
          // 4) Ticket becomes active inside the retention window DURING Step 1/Step 2 of reclaim -> must revert cleanly!
          const t4 = f.store.tickets.get(idUpdatedMidReclaim)!
          f.store.tickets.save({ ...t4, updatedAt: recentAt })
        }
      },
      verifyDirectory: async () => {},
      observePaseo: async () => ({ bound: false, checkedAt: new Date(nowMs).toISOString() }),
      archivePaseo: async () => ({ archived: false }),
      releasePaseoBarrier: async () => {},
    })

    await ws.refresh()
    const started = ws.startReclaimBatch({ retentionDays: 7 })
    expect(started.status).toBe('running')
    expect(started.total).toBe(4)
    expect(started.retentionDays).toBe(7)
    // Concurrent batch start must fail with 409 without clobbering active batch.
    expect(() => ws.startReclaimBatch({ retentionDays: 7 })).toThrow(WorkspaceConflictError)

    await vi.waitFor(() => {
      expect(ws.list().operations?.batch?.status).toBe('completed')
    }, { timeout: 10_000 })
    const finalView = ws.list()
    const finalBatch = finalView.operations?.batch!
    expect(finalBatch.status).toBe('completed')
    expect(finalBatch.done).toBe(4)
    expect(finalBatch.total).toBe(4)
    expect(finalBatch.reclaimed).toEqual([idOk])
    expect(finalBatch.failed).toEqual([])
    expect(finalBatch.skipped).toEqual(expect.arrayContaining([
      { ticketId: idUpdatedQueued, reason: 'retention_window_not_elapsed' },
      expect.objectContaining({ ticketId: idGenChanged, reason: expect.stringContaining('generation mismatch') }),
      { ticketId: idUpdatedMidReclaim, reason: 'retention_window_not_elapsed' },
    ]))
    expect(existsSync(wtOk)).toBe(false)
    expect(existsSync(wtUpdatedQueued)).toBe(true)
    expect(existsSync(wtGenChanged)).toBe(true)
    expect(existsSync(wtUpdatedMidReclaim)).toBe(true)
    // Ticket added after batch started was never touched.
    expect(ws.item(idAddedLater)?.state).toBe('present')
  }, 15_000)

  it('stopReclaimBatch finishes the current in-flight ticket atomically and never starts remaining tickets', async () => {
    const f = setupFixture()
    const id1 = 'cc1100001111aaaa', id2 = 'cc2200002222bbbb', id3 = 'cc3300003333cccc'
    const wts: Record<string, string> = {}
    for (const [id, at] of [
      [id1, '2026-11-10T00:00:00.000Z'],
      [id2, '2026-11-11T00:00:00.000Z'],
      [id3, '2026-11-12T00:00:00.000Z'],
    ] as const) {
      const wt = join(f.workRoot, `wt-${id}`)
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'item.txt'), id)
      f.store.tickets.save(makeTicket(id, wt, { at, by: 'executor', outcome: 'completed' }, at))
      wts[id] = wt
    }

    let enteredFirst!: () => void
    const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    const quiesced: string[] = []

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: async (ticketId, reason) => {
        if (reason === 'workspace reclaim') quiesced.push(ticketId)
        if (ticketId === id1 && reason === 'workspace reclaim') {
          enteredFirst()
          await firstGate
        }
      },
      verifyDirectory: async () => {},
      observePaseo: async () => ({ bound: false, checkedAt: new Date().toISOString() }),
      archivePaseo: async () => ({ archived: false }),
      releasePaseoBarrier: async () => {},
    })

    const started = ws.startReclaimBatch({ retentionDays: null })
    expect(started.status).toBe('running')
    expect(started.total).toBe(3)
    await firstEntered

    // Mismatched operationId does NOT stop the running batch.
    expect(ws.stopReclaimBatch('batch-wrong-id').stopping).toBe(false)
    expect(ws.list().operations?.batch?.status).toBe('running')

    // Matching operationId transitions to `stopping` while `id1` finishes atomically.
    const stopRes = ws.stopReclaimBatch(started.operationId)
    expect(stopRes.stopping).toBe(true)
    expect(stopRes.batch?.status).toBe('stopping')

    releaseFirst()
    await ws.drain()

    const doneBatch = ws.list().operations?.batch!
    expect(doneBatch.status).toBe('stopped')
    expect(doneBatch.done).toBe(1)
    expect(doneBatch.total).toBe(3)
    expect(doneBatch.reclaimed).toEqual([id1])
    expect(doneBatch.skipped).toEqual([])
    expect(doneBatch.failed).toEqual([])
    expect(quiesced).toEqual([id1])
    expect(existsSync(wts[id1]!)).toBe(false)
    expect(existsSync(wts[id2]!)).toBe(true)
    expect(existsSync(wts[id3]!)).toBe(true)
    expect(ws.item(id1)?.state).toBe('reclaimed')
    expect(ws.item(id2)?.state).toBe('present')
    expect(ws.item(id3)?.state).toBe('present')
  }, 15_000)

  it('starts refresh, reclaim, and restore asynchronously (<1s) with mutual exclusion, capabilities, and localized display labels', async () => {
    const f = setupFixture()
    const id = 'dd1100001111aaaa'
    const wt = join(f.workRoot, `wt-${id}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'file.txt'), 'content\n')
    f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-10T00:00:00.000Z', by: 'executor', outcome: 'completed' }))

    let releaseProbe!: () => void
    let gateProbe = false
    const probeGate = new Promise<void>(resolve => { releaseProbe = resolve })
    let releaseReclaim!: () => void
    let gateReclaim = false
    const reclaimGate = new Promise<void>(resolve => { releaseReclaim = resolve })
    let releaseRestore!: () => void
    let gateRestore = false
    const restoreGate = new Promise<void>(resolve => { releaseRestore = resolve })

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: async (_ticketId, reason) => {
        if (gateReclaim && reason === 'workspace reclaim') await reclaimGate
      },
      verifyDirectory: async () => {
        if (gateRestore) await restoreGate
      },
      observePaseo: async () => {
        if (gateProbe) await probeGate
        return { bound: true, workspaceId: 'wks_1', ownership: 'created', archived: false, agentStatus: 'idle', checkedAt: new Date().toISOString() }
      },
      archivePaseo: async () => ({ archived: true, barrierSet: true }),
      releasePaseoBarrier: async () => {},
    })

    // 1) Async refresh returns immediately while probe blocks on deferred gate, and coalesces duplicate calls.
    gateProbe = true
    const refOp = ws.startRefresh(id)
    expect(refOp.status).toBe('running')
    expect(refOp.ticketId).toBe(id)
    expect(ws.startRefresh(id).operationId).toBe(refOp.operationId)
    expect(ws.list().operations?.refresh?.status).toBe('running')
    expect(ws.item(id)?.refresh?.operationId).toBe(refOp.operationId)
    releaseProbe()
    await ws.drain()
    // Re-enable manager after drain by constructing a fresh instance on the same store to test async reclaim/restore + display.
    const ws2 = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: async (_ticketId, reason) => {
        if (gateReclaim && reason === 'workspace reclaim') await reclaimGate
      },
      verifyDirectory: async () => {
        if (gateRestore) await restoreGate
      },
      observePaseo: async () => ({ bound: true, workspaceId: 'wks_1', ownership: 'created', archived: false, agentStatus: 'idle', checkedAt: new Date().toISOString() }),
      archivePaseo: async () => ({ archived: true, barrierSet: true }),
      releasePaseoBarrier: async () => {},
    })

    const listView = ws2.list()
    expect(listView.capabilities).toEqual({ batchReclaim: true, asyncOperations: true, displayText: true })
    expect(listView.summary.display?.autoReclaimMode).toEqual({ zh: '关闭', en: 'Off' })
    const itemBefore = ws2.item(id)!
    expect(itemBefore.capabilities).toEqual({ batchReclaim: true, asyncOperations: true, displayText: true })
    expect(itemBefore.display).toEqual({
      state: { zh: '磁盘就绪', en: 'Present' },
      paseo: { zh: 'Paseo 未归档（空闲）', en: 'Paseo unarchived (idle)' },
      blockers: [],
    })

    // 2) Async reclaim returns immediately with `state: 'reclaiming'` and blocks concurrent reclaim with 409.
    gateReclaim = true
    const recStart = ws2.startReclaim(id, itemBefore.generation)
    expect(recStart.state).toBe('reclaiming')
    expect(() => ws2.startReclaim(id, recStart.generation)).toThrow(WorkspaceConflictError)
    expect(ws2.item(id)?.lastOperation).toMatchObject({ operationId: recStart.operationId, kind: 'reclaim', status: 'running' })
    releaseReclaim()
    await vi.waitFor(() => {
      expect(ws2.item(id)?.state).toBe('reclaimed')
    })
    const reclaimedItem = ws2.item(id)!
    expect(reclaimedItem.lastOperation).toMatchObject({ operationId: recStart.operationId, kind: 'reclaim', status: 'completed' })
    expect(reclaimedItem.display?.state).toEqual({ zh: '已回收', en: 'Reclaimed' })
    expect(reclaimedItem.display?.recoveryMode).toBeDefined()

    // 3) Async restore returns immediately with `state: 'restoring'` and blocks concurrent restore with 409.
    gateRestore = true
    const restStart = ws2.startRestore(id, reclaimedItem.generation)
    expect(restStart.state).toBe('restoring')
    expect(() => ws2.startRestore(id, restStart.generation)).toThrow(WorkspaceConflictError)
    expect(ws2.item(id)?.lastOperation).toMatchObject({ operationId: restStart.operationId, kind: 'restore', status: 'running' })
    releaseRestore()
    await vi.waitFor(() => {
      expect(ws2.item(id)?.state).toBe('present')
    })
    expect(ws2.item(id)?.lastOperation).toMatchObject({ operationId: restStart.operationId, kind: 'restore', status: 'completed' })
  }, 15_000)

  it('rejects startReclaimBatch with 409 while an auto-sweep is active, and reverts async startReclaim cleanly on pre-barrier ownership failure', async () => {
    const f = setupFixture()
    const idSweep = 'ee1100001111aaaa'
    const wtSweep = join(f.workRoot, `wt-${idSweep}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idSweep.slice(0, 12)}`, wtSweep, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idSweep, wtSweep, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const curSettings = f.store.settings()
    f.store.saveSettings({ ...curSettings, executor: { ...curSettings.executor, worktreeAutoReclaim: 'dry-run', worktreeRetentionDays: 7 } })

    let sweepStarted!: () => void
    const sweepEntered = new Promise<void>(resolve => { sweepStarted = resolve })
    let releaseSweep!: () => void
    const sweepGate = new Promise<void>(resolve => { releaseSweep = resolve })

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: async () => {},
      verifyDirectory: async () => {},
      observePaseo: async () => {
        sweepStarted()
        await sweepGate
        return { bound: false, checkedAt: new Date().toISOString() }
      },
      archivePaseo: async () => ({ archived: false }),
      releasePaseoBarrier: async () => {},
    })

    const sweepPromise = ws.runAutoSweep()
    await sweepEntered
    expect(() => ws.startReclaimBatch({ retentionDays: 7 })).toThrow(WorkspaceConflictError)
    releaseSweep()
    await sweepPromise

    // Async startReclaim on a non-worktree directory reverts cleanly to `present` (NOT `broken/directory_lost_before_approval`).
    const idBad = 'ee2200002222bbbb'
    const plainDir = join(f.workRoot, `plain-${idBad}`)
    mkdirSync(plainDir, { recursive: true })
    f.store.tickets.save(makeTicket(idBad, plainDir, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))
    const badStart = ws.startReclaim(idBad, 0)
    expect(badStart.state).toBe('reclaiming')
    await vi.waitFor(() => {
      expect(ws.item(idBad)?.lastOperation?.status).toBe('failed')
    })
    const badAfter = ws.item(idBad)!
    expect(badAfter.state).toBe('present')
    expect(badAfter.brokenReason).toBeUndefined()
    expect(badAfter.lastError).toContain('ownership verification')
    expect(badAfter.generation).toBeGreaterThan(badStart.generation)
    expect(existsSync(plainDir)).toBe(true)
  }, 15_000)

  it('preserves retryable barrier_release_failed across async startRestore failure and crash reconcile', async () => {
    const f = setupFixture()
    const id = 'ff1100001111aaaa'
    const wt = join(f.workRoot, `wt-${id}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
    writeFileSync(join(wt, 'note.txt'), 'keep me\n')
    f.store.tickets.save(makeTicket(id, wt, { at: '2026-11-01T00:00:00.000Z', by: 'executor', outcome: 'completed' }))

    let failBarrier = true
    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      quiesceTicket: async () => {},
      verifyDirectory: async () => {},
      observePaseo: async () => ({ bound: true, workspaceId: 'wks_ff', ownership: 'created', archived: false, checkedAt: new Date().toISOString() }),
      archivePaseo: async () => ({ archived: true, barrierSet: true }),
      releasePaseoBarrier: async () => {
        if (failBarrier) throw new Error('paseo daemon unreachable')
      },
    })

    await ws.reclaim(id, 0)
    const reclaimedGen = ws.item(id)!.generation
    await expect(ws.restore(id, reclaimedGen)).rejects.toThrow('paseo daemon unreachable')
    const brokenRec = ws.item(id)!
    expect(brokenRec.state).toBe('broken')
    expect(brokenRec.brokenReason).toBe('barrier_release_failed')
    expect(brokenRec.actions.restore).toBe(true)

    // Retry async startRestore while barrier release still fails -> cleanly returns to retryable `broken(barrier_release_failed)`.
    const retryStart = ws.startRestore(id, brokenRec.generation)
    expect(retryStart.state).toBe('restoring')
    await vi.waitFor(() => {
      expect(ws.item(id)?.lastOperation?.status).toBe('failed')
    })
    const afterRetryFail = ws.item(id)!
    expect(afterRetryFail.state).toBe('broken')
    expect(afterRetryFail.brokenReason).toBe('barrier_release_failed')
    expect(afterRetryFail.actions.restore).toBe(true)

    // Simulate crash while `state === 'restoring'` during a barrier retry -> reconcile preserves `barrier_release_failed`.
    const stored = f.store.workspaces.get(id)!
    f.store.workspaces.save({ ...stored, state: 'restoring', operationPhase: 'restoring', operationId: 'release-crash' })
    await ws.reconcile()
    expect(ws.item(id)?.state).toBe('broken')
    expect(ws.item(id)?.brokenReason).toBe('barrier_release_failed')

    // Now barrier release succeeds -> async startRestore completes cleanly to `present`!
    failBarrier = false
    const finalStart = ws.startRestore(id, ws.item(id)!.generation)
    expect(finalStart.state).toBe('restoring')
    await vi.waitFor(() => {
      expect(ws.item(id)?.state).toBe('present')
    })
    expect(ws.item(id)?.lastOperation?.status).toBe('completed')
  }, 15_000)

  it('review regressions: all-pre-skipped batches release mutex, pre-barrier EACCES reverts reclaiming, Step 2/3 verify claimedGen, and legacy all re-probes cleared blockers', async () => {
    const f = setupFixture()
    const nowMs = Date.parse('2026-12-04T00:00:00.000Z')
    const oldAt = '2026-11-20T00:00:00.000Z'
    const recentAt = '2026-12-02T00:00:00.000Z'

    const idOpen = '1111aaaa00001111'
    const idEnded = '2222bbbb00002222'
    const idRecent = '3333cccc00003333'
    const wtOpen = join(f.workRoot, `wt-${idOpen}`)
    const wtEnded = join(f.workRoot, `wt-${idEnded}`)
    const wtRecent = join(f.workRoot, `wt-${idRecent}`)
    for (const [id, wt, ended, at] of [
      [idOpen, wtOpen, undefined, oldAt],
      [idEnded, wtEnded, { at: oldAt, by: 'executor' as const, outcome: 'completed' as const }, oldAt],
      [idRecent, wtRecent, { at: recentAt, by: 'executor' as const, outcome: 'completed' as const }, recentAt],
    ] as const) {
      git(f.base, ['worktree', 'add', '-b', `agent/demo-${id.slice(0, 12)}`, wt, 'origin/HEAD'])
      writeFileSync(join(wt, 'a.txt'), id)
      f.store.tickets.save(makeTicket(id, wt, ended, at))
    }

    const cur = f.store.settings()
    f.store.saveSettings({ ...cur, executor: { ...cur.executor, worktreeAutoReclaim: 'dry-run', worktreeRetentionDays: 7 } })

    let paseoRunning = true
    let injectStep2GenBump = false
    let injectStep3GenBump = false
    let addedDuringLegacyAll = false
    const idAddedAfterAll = '4444dddd00004444'

    const ws = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      nowMs: () => nowMs,
      quiesceTicket: async (ticketId, reason) => {
        if (injectStep2GenBump && reason === 'workspace reclaim recheck') {
          injectStep2GenBump = false
          const rec = f.store.workspaces.get(ticketId)!
          f.store.workspaces.save({ ...rec, generation: rec.generation + 10 })
        }
        if (injectStep3GenBump && reason === 'workspace reclaim approval') {
          injectStep3GenBump = false
          const rec = f.store.workspaces.get(ticketId)!
          f.store.workspaces.save({ ...rec, generation: rec.generation + 10 })
        }
        if (addedDuringLegacyAll && reason === 'workspace reclaim') {
          addedDuringLegacyAll = false
          const wtNew = join(f.workRoot, `wt-${idAddedAfterAll}`)
          git(f.base, ['worktree', 'add', '-b', `agent/demo-${idAddedAfterAll.slice(0, 12)}`, wtNew, 'origin/HEAD'])
          f.store.tickets.save(makeTicket(idAddedAfterAll, wtNew, { at: oldAt, by: 'executor', outcome: 'completed' }, oldAt))
        }
      },
      verifyDirectory: async () => {},
      observePaseo: async () => ({
        bound: true,
        workspaceId: 'wks_reg',
        ownership: 'created',
        archived: false,
        agentStatus: paseoRunning ? 'running' : 'idle',
        checkedAt: new Date(nowMs).toISOString(),
      }),
      archivePaseo: async () => ({ archived: true, barrierSet: true }),
      releasePaseoBarrier: async () => {},
    })

    // P1 #1: All-pre-skipped batches (open ticket / stale generation / inside retention) MUST NOT latch `this.batching` or block auto-sweep!
    const b1 = ws.startReclaimBatch({ ticketIds: [idOpen] })
    expect(b1.status).toBe('completed')
    expect(b1.skipped).toEqual([{ ticketId: idOpen, reason: 'ticket_open' }])
    expect(ws.startReclaimBatch({ targets: [] }).status).toBe('completed')
    expect((await ws.runAutoSweep()).mode).toBe('dry-run')

    const b2 = ws.startReclaimBatch({ targets: [{ ticketId: idEnded, expectedGeneration: 999 }] })
    expect(b2.status).toBe('completed')
    expect(b2.skipped[0]?.reason).toContain('generation mismatch')
    expect(ws.startReclaimBatch({ targets: [] }).status).toBe('completed')
    expect((await ws.runAutoSweep()).mode).toBe('dry-run')

    const b3 = ws.startReclaimBatch({ retentionDays: 7, targets: [{ ticketId: idRecent, expectedGeneration: 0 }] })
    expect(b3.status).toBe('completed')
    expect(b3.skipped).toEqual([{ ticketId: idRecent, reason: 'retention_window_not_elapsed' }])
    expect(ws.startReclaimBatch({ targets: [] }).status).toBe('completed')
    expect((await ws.runAutoSweep()).mode).toBe('dry-run')

    // P1 #2: Pre-barrier exception (EACCES reading `.git` file) inside async `startReclaim` must revert persisted state cleanly and allow retry once fixed!
    const gitFile = join(wtEnded, '.git')
    chmodSync(gitFile, 0o000)
    try {
      const startRes = ws.startReclaim(idEnded, ws.item(idEnded)!.generation)
      expect(startRes.state).toBe('reclaiming')
      await vi.waitFor(() => {
        expect(ws.item(idEnded)?.lastOperation?.status).toBe('failed')
      })
      const afterEacces = ws.item(idEnded)!
      expect(afterEacces.state).toBe('present')
      expect(afterEacces.operationId).toBeUndefined()
      expect(afterEacces.operationPhase).toBeUndefined()
      expect(afterEacces.lastError).toBeTruthy()
      expect(f.store.workspaces.get(idEnded)?.paseoBarrierOpId).toBeUndefined()
    } finally {
      chmodSync(gitFile, 0o644)
    }

    // P2 #2: Generation bump at Step 2 and Step 3 (with same operationId) refuses approval, preserves directory,
    // keeps the bumped generation & newer fields, AND cleanly exits `reclaiming` to `present` with NO manual store reset!
    paseoRunning = false
    await ws.refresh([idEnded])
    const genBeforeStep2 = ws.item(idEnded)!.generation
    injectStep2GenBump = true
    const step2Outcome = await ws.reclaim(idEnded, genBeforeStep2)
    expect(step2Outcome.state).toBe('present')
    expect(step2Outcome.generation).toBe(genBeforeStep2 + 11)
    expect(existsSync(wtEnded)).toBe(true)
    const recAfterStep2 = f.store.workspaces.get(idEnded)!
    expect(recAfterStep2.state).toBe('present')
    expect(recAfterStep2.generation).toBe(genBeforeStep2 + 11)
    expect(recAfterStep2.operationId).toBeUndefined()
    expect(recAfterStep2.paseoBarrierOpId).toBeUndefined()

    // Immediately retry without any manual store reset -> Step 3 bump also exits cleanly to `present`!
    const genBeforeStep3 = ws.item(idEnded)!.generation
    injectStep3GenBump = true
    const step3Outcome = await ws.reclaim(idEnded, genBeforeStep3)
    expect(step3Outcome.state).toBe('present')
    expect(step3Outcome.generation).toBe(genBeforeStep3 + 11)
    expect(existsSync(wtEnded)).toBe(true)
    const recAfterStep3 = f.store.workspaces.get(idEnded)!
    expect(recAfterStep3.state).toBe('present')
    expect(recAfterStep3.generation).toBe(genBeforeStep3 + 11)
    expect(recAfterStep3.operationId).toBeUndefined()
    expect(recAfterStep3.paseoBarrierOpId).toBeUndefined()

    // When `operationId` changes owner mid-reclaim, the exited operation MUST leave the new owner's record untouched!
    let hijackOwner = true
    const wsOwner = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      nowMs: () => nowMs,
      quiesceTicket: async (ticketId, reason) => {
        if (hijackOwner && reason === 'workspace reclaim recheck') {
          hijackOwner = false
          const rec = f.store.workspaces.get(ticketId)!
          f.store.workspaces.save({ ...rec, generation: rec.generation + 5, operationId: 'op-new-owner', operationPhase: 'preparing' })
        }
      },
      verifyDirectory: async () => {},
      observePaseo: async () => ({ bound: false, checkedAt: new Date(nowMs).toISOString() }),
      archivePaseo: async () => ({ archived: false }),
      releasePaseoBarrier: async () => {},
    })
    const genBeforeHijack = ws.item(idEnded)!.generation
    await wsOwner.reclaim(idEnded, genBeforeHijack)
    const hijackedRec = f.store.workspaces.get(idEnded)!
    expect(hijackedRec.operationId).toBe('op-new-owner')
    expect(hijackedRec.state).toBe('reclaiming')
    expect(hijackedRec.generation).toBe(genBeforeHijack + 6)
    // Restore to present at current generation so subsequent legacy-all test can reclaim `idEnded`.
    f.store.workspaces.save({ ...hijackedRec, state: 'present', operationId: undefined, operationPhase: undefined, paseoBarrierOpId: undefined })

    // P2 #3 (round 1) + P2 #2 (round 2): Stale cached `paseo_agent_running` cleared before `{ retentionDays: 7 }`,
    // AND an ENOTDIR bad directory (both recent & expired) NEVER breaks batch startup: healthy items complete & bad expired item is skipped!
    const blockingFile = join(f.workRoot, 'not-a-dir-file')
    writeFileSync(blockingFile, 'plain file blocking child paths\n')
    const idBadOld = '5555eeee00005555'
    const idBadRecent = '6666ffff00006666'
    f.store.tickets.save(makeTicket(idBadOld, join(blockingFile, 'child-old'), { at: oldAt, by: 'executor', outcome: 'completed' }, oldAt))
    f.store.tickets.save(makeTicket(idBadRecent, join(blockingFile, 'child-recent'), { at: recentAt, by: 'executor', outcome: 'completed' }, recentAt))

    paseoRunning = true
    await ws.refresh([idEnded])
    expect(ws.item(idEnded)?.blockers).toContain('paseo_agent_running')
    expect(ws.item(idEnded)?.actions.reclaim).toBe(false)
    paseoRunning = false
    addedDuringLegacyAll = true
    const legacyBatch = await ws.reclaimBatch(undefined, [], { retentionDays: 7 })
    expect(legacyBatch.reclaimed).toEqual([idEnded])
    expect(legacyBatch.skipped).toEqual(expect.arrayContaining([
      { ticketId: idBadOld, reason: 'directory_unreadable' },
    ]))
    expect(legacyBatch.skipped.some(s => s.ticketId === idBadRecent)).toBe(false)
    expect(existsSync(wtEnded)).toBe(false)
    expect(ws.item(idAddedAfterAll)?.state).toBe('present')

    // P2 #3 (round 2): First-ever single-ticket probe failure on a ticket with NO prior workspace record
    // must persist `probe_failed` + `lastError`, mark `refresh.status = 'failed'`, disable `actions.reclaim`,
    // and prevent batch reclaim from treating that failed probe as eligible!
    const idFirstFail = '7777aaaa00007777'
    const wtFirstFail = join(f.workRoot, `wt-${idFirstFail}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idFirstFail.slice(0, 12)}`, wtFirstFail, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idFirstFail, wtFirstFail, { at: oldAt, by: 'executor', outcome: 'completed' }, oldAt))
    expect(f.store.workspaces.get(idFirstFail)).toBeUndefined()

    const wsFailProbe = new Workspaces({
      store: f.store,
      machine: { stateDir: f.stateDir },
      nowMs: () => nowMs,
      quiesceTicket: async () => {},
      verifyDirectory: async () => {},
      observePaseo: async (_stateDir, ticketId) => {
        if (ticketId === idFirstFail) throw new Error('paseo cli timeout')
        return { bound: false, checkedAt: new Date(nowMs).toISOString() }
      },
      archivePaseo: async () => ({ archived: false }),
      releasePaseoBarrier: async () => {},
    })
    const failRef = wsFailProbe.startRefresh(idFirstFail)
    await vi.waitFor(() => {
      expect(wsFailProbe.item(idFirstFail)?.refresh?.status).toBe('failed')
    })
    const failedItem = wsFailProbe.item(idFirstFail)!
    expect(failedItem.refresh?.operationId).toBe(failRef.operationId)
    expect(failedItem.refresh?.error).toContain('paseo cli timeout')
    expect(failedItem.lastError).toContain('paseo cli timeout')
    expect(failedItem.blockers).toContain('probe_failed')
    expect(failedItem.actions.reclaim).toBe(false)

    // Batch targeting this first-probe-failing ticket MUST skip it with `probe_failed` rather than reclaiming!
    const batchFailProbe = await wsFailProbe.reclaimBatch([idFirstFail])
    expect(batchFailProbe.reclaimed).toEqual([])
    expect(batchFailProbe.skipped).toEqual([{ ticketId: idFirstFail, reason: 'probe_failed' }])
    expect(existsSync(wtFirstFail)).toBe(true)

    // P2 #5: Concurrent global refresh failure stays visible on `operations.globalRefresh`
    // even if a per-ticket refresh runs and succeeds right after.
    const idOk2 = '8888bbbb00008888'
    const wtOk2 = join(f.workRoot, `wt-${idOk2}`)
    git(f.base, ['worktree', 'add', '-b', `agent/demo-${idOk2.slice(0, 12)}`, wtOk2, 'origin/HEAD'])
    f.store.tickets.save(makeTicket(idOk2, wtOk2, { at: oldAt, by: 'executor', outcome: 'completed' }, oldAt))
    const globalRef = wsFailProbe.startRefresh()
    await vi.waitFor(() => {
      expect(wsFailProbe.list().operations?.globalRefresh?.status).toBe('failed')
    })
    expect(wsFailProbe.list().operations?.globalRefresh?.operationId).toBe(globalRef.operationId)
    const ticketRef = wsFailProbe.startRefresh(idOk2)
    await vi.waitFor(() => {
      expect(wsFailProbe.item(idOk2)?.refresh?.status).toBe('completed')
    })
    expect(wsFailProbe.item(idOk2)?.refresh?.operationId).toBe(ticketRef.operationId)
    const listAfterTicketRef = wsFailProbe.list()
    expect(listAfterTicketRef.operations?.refresh?.operationId).toBe(ticketRef.operationId)
    expect(listAfterTicketRef.operations?.refresh?.status).toBe('completed')
    expect(listAfterTicketRef.operations?.globalRefresh?.operationId).toBe(globalRef.operationId)
    expect(listAfterTicketRef.operations?.globalRefresh?.status).toBe('failed')
  }, 20_000)
})
