/** Isolated Paseo workspace lifecycle adapter: read-only observe, exclusive archive with durable write barrier, and verified undo/reload recovery. */
import { realpath, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { archivePaseoWorkspaceSdk, inspectPaseoWorkspaceSdk, recoverPaseoBindingSdk } from './paseo-profile.mjs'

export function expandHome(inputPath) {
  if (!inputPath) return ''
  if (inputPath === '~') return homedir()
  if (inputPath.startsWith('~/')) return join(homedir(), inputPath.slice(2))
  return inputPath
}

export async function canonicalPath(inputPath) {
  if (!inputPath) return ''
  const expanded = expandHome(inputPath)
  return realpath(expanded).catch(() => resolve(expanded))
}

export function isSameOrSubpath(candidate, root) {
  if (!candidate || !root) return false
  if (candidate === root) return true
  const rel = relative(root, candidate)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

export function assertNoWriteBarrier(binding) {
  if (binding?.writeBarrier) {
    throw new Error(`Workspace reclaim write barrier is active (operation ${binding.writeBarrier.operationId}); refusing to start or resume Paseo writers`)
  }
}

/** Pure read-only observation: never creates dirs, never acquires mutation lock, never triggers unarchive/reload. */
export async function observeWorkspaceBinding({ config, binding, cli, remainingMs }) {
  const checkedAt = new Date().toISOString()
  if (!binding || binding.unboundBarrier) {
    return { bound: false, ...(binding?.writeBarrier ? { writeBarrier: true } : {}), checkedAt }
  }
  const ownership = binding.workspaceOwnership ?? 'unknown'
  const writeBarrier = Boolean(binding.writeBarrier)
  let workspaceArchived = binding.workspaceArchived
  let agentArchived = binding.agentArchived
  let agentStatus
  const errors = []

  if (config.mcpUrl && binding.workspaceId) {
    try {
      const ws = await inspectPaseoWorkspaceSdk(config, binding.workspaceId, remainingMs(10_000))
      workspaceArchived = !ws.active
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (binding.agentId) {
    try {
      const agent = await cli(['inspect', binding.agentId], remainingMs(10_000))
      agentArchived = Boolean(agent.Archived)
      agentStatus = agent.Status
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  return {
    bound: true,
    workspaceId: binding.workspaceId,
    ...(binding.agentId ? { agentId: binding.agentId } : {}),
    ownership,
    archived: workspaceArchived ?? agentArchived ?? Boolean(binding.archived),
    ...(workspaceArchived !== undefined ? { workspaceArchived } : {}),
    ...(agentArchived !== undefined ? { agentArchived } : {}),
    ...(writeBarrier ? { writeBarrier: true } : {}),
    ...(agentStatus ? { agentStatus } : {}),
    checkedAt,
    ...(errors.length ? { error: errors.join('; ') } : {}),
  }
}

/**
 * Sets a durable per-ticket write barrier (even for unbound tickets so concurrent first `ensure` is blocked),
 * verifies workspace exclusivity & reversibility, stops bound agents, and archives the Paseo workspace.
 */
export async function archiveWorkspaceBinding({ config, options, file, binding, cli, check, descendants, stopChildren, save, remainingMs }) {
  const opId = options['operation-id'] ?? `reclaim-${Date.now()}`
  if (!binding || binding.unboundBarrier) {
    const stub = {
      ticketId: options.ticket,
      home: config.home,
      projectId: config.projectId,
      unboundBarrier: true,
      writeBarrier: { operationId: opId, setAt: new Date().toISOString() },
    }
    await save(file, stub)
    return { archived: false, bound: false, barrierSet: true }
  }
  if (binding.home !== config.home || binding.projectId !== config.projectId) {
    throw new Error('Binding belongs to a different Paseo deployment; explicit migration required')
  }
  if (!binding.workspaceId) throw new Error('Binding has no workspaceId to archive')
  if (binding.workspaceOwnership !== 'created') {
    throw new Error(`Refusing to archive Paseo workspace ${binding.workspaceId} with ownership '${binding.workspaceOwnership ?? 'unknown'}': only workspaces explicitly created for this ticket can be archived`)
  }
  if (!config.mcpUrl) {
    throw new Error('Refusing to archive Paseo workspace without mcpUrl: Paseo CLI cannot unarchive workspaces on wake')
  }

  const ownIds = new Set(binding.agentId ? [binding.agentId] : [])
  if (binding.agentId && binding.profile) {
    for (const child of await descendants(binding.agentId)) ownIds.add(child.id)
  }
  const bindingCanonicalCwd = await canonicalPath(binding.cwd)
  const allActive = await cli(['ls', '--global', '--background'])
  const foreign = []
  for (const candidate of allActive) {
    if (ownIds.has(candidate.id)) continue
    const sameWorkspace = Boolean(candidate.workspaceId && candidate.workspaceId === binding.workspaceId)
    const candidateCwd = candidate.cwd ? await canonicalPath(candidate.cwd) : ''
    if (sameWorkspace || (candidateCwd && isSameOrSubpath(candidateCwd, bindingCanonicalCwd))) foreign.push(candidate.id)
  }
  if (foreign.length > 0) {
    throw new Error(`Refusing to archive shared Paseo workspace ${binding.workspaceId}: active unrelated agents ${foreign.join(', ')}`)
  }

  const remoteBefore = await inspectPaseoWorkspaceSdk(config, binding.workspaceId, remainingMs(15_000))
  if (remoteBefore.active && remoteBefore.terminals.length > 0) {
    throw new Error(`Refusing to archive Paseo workspace ${binding.workspaceId}: ${remoteBefore.terminals.length} active terminal(s) still open`)
  }

  // Persist durable write barrier BEFORE stopping/archiving so concurrent ensure/send cannot reopen writers mid-reclaim.
  binding.writeBarrier = { operationId: opId, setAt: new Date().toISOString() }
  await save(file, binding)

  if (binding.agentId) {
    const agent = await check(binding, { allowArchived: true, allowMissingDir: true })
    if (agent.Status === 'running') await cli(['stop', binding.agentId])
    if (binding.profile) await stopChildren(binding.agentId, new Set([binding.agentId]))
  }

  const archiveRes = await archivePaseoWorkspaceSdk(config, binding.workspaceId, remainingMs(20_000))
  binding.workspaceArchived = true
  binding.agentArchived = true
  binding.archived = true
  binding.archivedAt = new Date().toISOString()
  binding.cancelled = true
  await save(file, binding)
  return { binding, archived: true, barrierSet: true, alreadyArchived: Boolean(archiveRes.alreadyArchived) }
}

/** Releases a matching per-ticket write barrier (unlinking unbound barrier stubs cleanly). */
export async function releaseWorkspaceBarrier({ options, file, binding, save }) {
  if (!binding || !binding.writeBarrier) return { released: false, bound: Boolean(binding && !binding.unboundBarrier) }
  const opId = options['operation-id']
  const force = options.force === 'true'
  if (!force && opId && binding.writeBarrier.operationId !== opId) {
    return { released: false, mismatch: true, activeOperationId: binding.writeBarrier.operationId }
  }
  if (binding.unboundBarrier) {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    return { released: true, bound: false }
  }
  delete binding.writeBarrier
  await save(file, binding)
  return { released: true, bound: true }
}

/** Verifies workspace + agent are active, unarchiving via SDK when previously archived or closed. */
export async function recoverWorkspaceIfNeeded({ config, file, binding, check, save, remainingMs }) {
  assertNoWriteBarrier(binding)
  const liveCwd = await realpath(binding.cwd)
  if (liveCwd !== binding.cwd) throw new Error('Ticket directory canonical path mismatch')
  const before = await check(binding, { allowArchived: true })
  const needsRecovery = Boolean(binding.workspaceArchived || binding.archived || before.Archived || before.Status === 'closed')
  if (!needsRecovery) return { agent: before, recovered: false }
  if (!config.mcpUrl) {
    throw new Error('Cannot recover archived Paseo workspace without mcpUrl (Paseo CLI has no workspace unarchive command)')
  }
  const sdkRecovery = await recoverPaseoBindingSdk(config, binding, remainingMs(25_000))
  if (binding.workspaceId && !sdkRecovery.workspaceActive) {
    throw new Error(`Paseo workspace ${binding.workspaceId} was not confirmed active after recovery`)
  }
  const verified = await check(binding, { allowArchived: false })
  if (verified.Archived || verified.Status === 'closed') {
    throw new Error(`Bound Paseo agent ${binding.agentId} could not be unarchived/reloaded (status=${verified.Status}, archived=${verified.Archived})`)
  }
  binding.workspaceArchived = false
  binding.agentArchived = false
  binding.archived = false
  delete binding.archivedAt
  binding.recoveredAt = new Date().toISOString()
  await save(file, binding)
  return { agent: verified, recovered: true }
}
