import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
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
import { BranchConflictError, SnapshotIntegrityError, createWorktreeSnapshot } from '../src/executor/git-snapshot.ts'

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

function makeTicket(id: string, directory: string, ended?: Ticket['ended']): Ticket {
  const at = '2026-11-30T00:00:00.000Z'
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
    updatedAt: at,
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
})
