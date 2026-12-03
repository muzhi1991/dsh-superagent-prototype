/** Isolated Paseo workspace lifecycle adapter: read-only observe, exclusive archive with durable write barrier, and verified undo/reload recovery. */
import { realpath, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  PaseoUnrecoverableStateError,
  archivePaseoWorkspaceSdk,
  inspectPaseoWorkspaceSdk,
  inspectWorkspaceRecoverySdk,
  isPermanentWorkspaceRecoveryFailure,
  recoverPaseoBindingSdk,
} from './paseo-profile.mjs'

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

function uncertainRequestIds(binding) {
  const requests = binding?.requests
  if (!requests || typeof requests !== 'object') return []
  return Object.entries(requests)
    .filter(([, value]) => typeof value === 'string' && value.startsWith('dispatching'))
    .map(([key]) => key)
}

function errorDetail(error) {
  if (!error) return ''
  const parts = [
    error instanceof Error ? error.message : String(error),
    typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '') : '',
    typeof error === 'object' && 'code' in error ? String(error.code ?? '') : '',
  ]
  return parts.filter(Boolean).join(' ')
}

/**
 * Classifies whether a `paseo inspect <agentId>` failure proves the agent does not exist,
 * strictly excluding timeouts, signals, and network/daemon transport errors.
 */
export function isDefiniteAgentNotFound(error) {
  if (!error) return false
  if (typeof error === 'object' && (error.killed === true || error.signal)) return false
  const text = errorDetail(error)
  if (/\b(ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND)\b|timed?\s*out|timeout|socket|fetch failed|unreachable|connection refused/i.test(text)) {
    return false
  }
  return /\bnot\s+found\b|\bdoes\s+not\s+exist\b|\bno\s+such\s+agent\b|\bunknown\s+agent\b/i.test(text)
}

function findRunningDescendants(allAgents, rootId) {
  if (!rootId || !Array.isArray(allAgents)) return []
  const ids = new Set([rootId])
  const running = []
  for (let added = true; added;) {
    added = false
    for (const agent of allAgents) {
      if (!agent?.id || ids.has(agent.id)) continue
      if (ids.has(agent.labels?.['paseo.parent-agent-id'])) {
        ids.add(agent.id)
        added = true
        if (agent.status === 'running' || agent.status === 'initializing') running.push(agent)
      }
    }
  }
  return running
}

function assertNoRunningBoundAgents(activeList, rootId) {
  if (!rootId || !Array.isArray(activeList)) return
  const liveRoot = activeList.find(a => a.id === rootId)
  if (liveRoot && (liveRoot.status === 'running' || liveRoot.status === 'initializing')) {
    throw new Error(`Refusing auto-reclaim archive while bound Paseo agent ${rootId} is ${liveRoot.status}`)
  }
  const runningChildren = findRunningDescendants(activeList, rootId)
  if (runningChildren.length > 0) {
    throw new Error(`Refusing auto-reclaim archive while child Paseo agent ${runningChildren[0].id} is ${runningChildren[0].status}`)
  }
}

/**
 * Single source of truth for whether a Paseo binding is eligible for successor reset.
 * Strictly read-only: never mutates files or Paseo state. Shared by `observeWorkspaceBinding`
 * (UI visibility + pre-quiesce precheck) and `resetWorkspaceBinding` (lock-held mutation guard).
 */
export async function evaluateResetEligibility({ config, binding, cli, remainingMs, prefetched }) {
  if (!binding || binding.unboundBarrier) {
    return { eligible: false, error: 'No Paseo binding exists for this ticket' }
  }
  if (binding.writeBarrier) {
    return { eligible: false, error: `Cannot reset Paseo binding while workspace reclaim write barrier is active (${binding.writeBarrier.operationId})` }
  }
  if (binding.home !== config.home || binding.projectId !== config.projectId) {
    return { eligible: false, error: 'Binding belongs to a different Paseo deployment; explicit migration required' }
  }

  let inspected = prefetched?.inspected
  let inspectErr = prefetched?.inspectErr
  let cwdMismatch = Boolean(prefetched?.cwdMismatch)
  if (binding.agentId && !prefetched?.inspectAttempted) {
    try {
      inspected = await cli(['inspect', binding.agentId], remainingMs(10_000))
      if (inspected?.Cwd && binding.cwd) {
        const [liveCwd, boundCwd] = await Promise.all([canonicalPath(inspected.Cwd), canonicalPath(binding.cwd)])
        cwdMismatch = liveCwd !== boundCwd
      }
    } catch (error) {
      inspectErr = error
    }
  }

  let candidateReason = ''
  if (binding.agentId) {
    if (!inspected) {
      if (!isDefiniteAgentNotFound(inspectErr)) {
        return {
          eligible: false,
          error: `Refusing to treat transient Paseo inspect error as permanent agent loss: ${errorDetail(inspectErr)}`,
          inspected,
          inspectErr,
          cwdMismatch,
        }
      }
      candidateReason = 'agent_missing'
    } else {
      if (inspected.Status === 'running' || inspected.Status === 'initializing') {
        return {
          eligible: false,
          error: `Refusing to reset Paseo binding while bound agent ${binding.agentId} is ${inspected.Status}`,
          inspected,
          cwdMismatch,
        }
      }
      const agentLacksPersistence = Boolean(
        binding.recoveryFailedKind === 'unrecoverable_state'
        && binding.recoveryFailedTarget === 'agent'
        && binding.recoveryFailedReason === 'agent_lacks_persistence',
      )
      if (!inspected.Archived && inspected.Status === 'idle' && !cwdMismatch && !agentLacksPersistence) {
        return {
          eligible: false,
          error: `Bound Paseo agent ${binding.agentId} is still healthy and idle; refusing unnecessary successor reset`,
          inspected,
          cwdMismatch,
        }
      }
      if (cwdMismatch) {
        candidateReason = 'agent_cwd_mismatch'
      } else if (agentLacksPersistence) {
        candidateReason = 'recovery_failed'
      } else if (binding.recoveryFailedKind === 'unrecoverable_state' && (inspected.Archived || inspected.Status === 'closed')) {
        candidateReason = 'recovery_failed'
      } else {
        return {
          eligible: false,
          error: `Bound Paseo agent ${binding.agentId} still exists in Paseo (status=${inspected.Status}, archived=${Boolean(inspected.Archived)}); successor reset is only allowed when permanently missing or unrecoverable`,
          inspected,
          cwdMismatch,
        }
      }
    }
  } else if (binding.launchAttempted) {
    candidateReason = 'launch_uncertain'
  } else if (binding.recoveryFailedKind === 'unrecoverable_state') {
    candidateReason = 'recovery_failed'
  } else {
    return { eligible: false, error: 'Paseo binding has no agentId and no uncertain launch to reset' }
  }

  // Candidate looks potentially eligible: verify daemon reachability and ground-truth global inventories!
  let activeWorkspaces, allGlobal
  try {
    activeWorkspaces = await cli(['workspace', 'ls'], remainingMs(10_000))
    allGlobal = await cli(['ls', '--all', '--global', '--background'], remainingMs(10_000))
  } catch (error) {
    return {
      eligible: false,
      error: `Paseo daemon is unreachable; refusing binding reset: ${error instanceof Error ? error.message : String(error)}`,
      inspected,
      inspectErr,
      cwdMismatch,
    }
  }
  if (!Array.isArray(activeWorkspaces) || !Array.isArray(allGlobal)) {
    return {
      eligible: false,
      error: 'Paseo daemon returned invalid workspace/agent list; refusing binding reset',
      inspected,
      inspectErr,
      cwdMismatch,
    }
  }

  // Unconditionally block if the root agent itself OR any descendant is running/initializing in the fresher global list
  // (closes the race where `inspect` saw `idle` before the root started running, across ALL candidate reasons).
  if (binding.agentId) {
    const liveRoot = allGlobal.find(a => a.id === binding.agentId)
    if (liveRoot && (liveRoot.status === 'running' || liveRoot.status === 'initializing')) {
      return {
        eligible: false,
        error: `Refusing to reset Paseo binding while bound agent ${binding.agentId} is ${liveRoot.status}`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
    const runningChildren = findRunningDescendants(allGlobal, binding.agentId)
    if (runningChildren.length > 0) {
      return {
        eligible: false,
        error: `Refusing to reset Paseo binding while child agent ${runningChildren[0].id} is ${runningChildren[0].status}`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
  }

  // Unconditionally block if any other agent still holds binding.label (prevents dual writers under old + new labels).
  const labelHolders = binding.label
    ? allGlobal.filter(a => a.labels?.['superagent-binding'] === binding.label)
    : []
  const foreignLabelHolder = labelHolders.find(a => a.id !== binding.agentId)
  if (foreignLabelHolder) {
    return {
      eligible: false,
      error: `Existing Paseo agent ${foreignLabelHolder.id} still holds binding label ${binding.label}; reconcile explicitly instead of resetting`,
      inspected,
      inspectErr,
      cwdMismatch,
      activeWorkspaces,
      allGlobal,
    }
  }

  if (candidateReason === 'agent_missing' && allGlobal.some(a => a.id === binding.agentId)) {
    return {
      eligible: false,
      error: `Bound Paseo agent ${binding.agentId} still appears in Paseo agent list; refusing reset`,
      inspected,
      inspectErr,
      cwdMismatch,
      activeWorkspaces,
      allGlobal,
    }
  }
  if (candidateReason === 'launch_uncertain' && labelHolders.length > 0) {
    return {
      eligible: false,
      error: `Existing Paseo agent ${labelHolders[0].id} matches binding label ${binding.label}; reconcile via ensure instead of resetting`,
      inspected,
      inspectErr,
      cwdMismatch,
      activeWorkspaces,
      allGlobal,
    }
  }

  // Re-verify live workspace recoverability before allowing a workspace-caused `recovery_failed` reset so a previously
  // unavailable workspace whose condition later improved (or cannot be verified without mcpUrl) is never reset unnecessarily.
  if (candidateReason === 'recovery_failed' && binding.workspaceId && binding.recoveryFailedTarget !== 'agent') {
    if (activeWorkspaces.some(w => w.workspaceId === binding.workspaceId)) {
      return {
        eligible: false,
        error: `Paseo workspace ${binding.workspaceId} is active again; retry recovery instead of resetting binding`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
    if (!config.mcpUrl) {
      return {
        eligible: false,
        error: `Cannot verify live Paseo workspace recovery state for ${binding.workspaceId} without mcpUrl; refusing permanent reset`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
    let liveRecovery
    try {
      liveRecovery = await inspectWorkspaceRecoverySdk(config, binding.workspaceId, remainingMs(10_000))
    } catch (error) {
      return {
        eligible: false,
        error: `Failed to verify live Paseo workspace recovery state; refusing reset: ${error instanceof Error ? error.message : String(error)}`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
    if (liveRecovery.active || liveRecovery.recovery?.kind === 'recoverable') {
      return {
        eligible: false,
        error: `Paseo workspace ${binding.workspaceId} is now active or recoverable; retry recovery instead of resetting binding`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
    if (!isPermanentWorkspaceRecoveryFailure(liveRecovery.recovery)) {
      return {
        eligible: false,
        error: `Paseo workspace ${binding.workspaceId} recovery is temporarily unavailable (reason=${liveRecovery.recovery?.reason ?? 'unknown'}); refusing permanent reset`,
        inspected,
        inspectErr,
        cwdMismatch,
        activeWorkspaces,
        allGlobal,
      }
    }
  }

  return {
    eligible: true,
    reason: candidateReason,
    inspected,
    inspectErr,
    cwdMismatch,
    activeWorkspaces,
    allGlobal,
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
  const uncertainRequests = uncertainRequestIds(binding)
  const creationGeneration = Number(binding.creationGeneration ?? 0)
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

  let inspected
  let inspectErr
  let cwdMismatch = false
  if (binding.agentId) {
    try {
      inspected = await cli(['inspect', binding.agentId], remainingMs(10_000))
      agentArchived = Boolean(inspected.Archived)
      agentStatus = inspected.Status
      if (inspected.Cwd && binding.cwd) {
        const [liveCwd, boundCwd] = await Promise.all([canonicalPath(inspected.Cwd), canonicalPath(binding.cwd)])
        if (liveCwd !== boundCwd) {
          cwdMismatch = true
          errors.push('Bound Paseo agent directory no longer matches ticket cwd')
        }
      }
    } catch (error) {
      inspectErr = error
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  const eligibility = await evaluateResetEligibility({
    config,
    binding,
    cli,
    remainingMs,
    prefetched: { inspectAttempted: Boolean(binding.agentId), inspected, inspectErr, cwdMismatch },
  })
  const agentMissing = Boolean(eligibility.eligible && eligibility.reason !== 'launch_uncertain')
  const launchUncertain = Boolean(eligibility.eligible && eligibility.reason === 'launch_uncertain')
  if (binding.recoveryFailedKind === 'unrecoverable_state' && binding.recoveryFailed) {
    errors.push(String(binding.recoveryFailed))
  }
  return {
    bound: true,
    ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
    ...(binding.agentId ? { agentId: binding.agentId } : {}),
    ownership,
    archived: workspaceArchived ?? agentArchived ?? Boolean(binding.archived),
    ...(workspaceArchived !== undefined ? { workspaceArchived } : {}),
    ...(agentArchived !== undefined ? { agentArchived } : {}),
    ...(writeBarrier ? { writeBarrier: true } : {}),
    ...(agentStatus ? { agentStatus } : {}),
    ...(creationGeneration > 0 ? { creationGeneration } : {}),
    ...(agentMissing ? { agentMissing: true } : {}),
    ...(launchUncertain ? { launchUncertain: true } : {}),
    ...(uncertainRequests.length ? { uncertainRequests } : {}),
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

  const refuseRunning = options['refuse-running'] === 'true'
  if (refuseRunning && binding.agentId) {
    assertNoRunningBoundAgents(allActive, binding.agentId)
    const liveAgent = await check(binding, { allowArchived: true, allowMissingDir: true })
    if (liveAgent.Status === 'running' || liveAgent.Status === 'initializing') {
      throw new Error(`Refusing auto-reclaim archive while bound Paseo agent ${binding.agentId} is ${liveAgent.Status}`)
    }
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
    if (refuseRunning) {
      if (agent.Status === 'running' || agent.Status === 'initializing') {
        throw new Error(`Refusing auto-reclaim archive while bound Paseo agent ${binding.agentId} is ${agent.Status}`)
      }
      const activeAfterBarrier = await cli(['ls', '--global', '--background'])
      assertNoRunningBoundAgents(activeAfterBarrier, binding.agentId)
    } else {
      if (agent.Status === 'running') await cli(['stop', binding.agentId])
      if (binding.profile) await stopChildren(binding.agentId, new Set([binding.agentId]))
    }
  }

  const archiveRes = await archivePaseoWorkspaceSdk(config, binding.workspaceId, remainingMs(20_000))
  binding.workspaceArchived = true
  if (binding.agentId) binding.agentArchived = true
  binding.archived = true
  binding.archivedAt = new Date().toISOString()
  // Only mark `cancelled` when an agent or uncertain launch actually existed; an awaiting-successor binding
  // (`!agentId && !launchAttempted`) must remain launchable once restored!
  if (binding.agentId || binding.launchAttempted) {
    binding.cancelled = true
  }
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

async function persistUnrecoverableState(file, binding, save, message, target = 'workspace', reason) {
  binding.recoveryFailed = message
  binding.recoveryFailedKind = 'unrecoverable_state'
  binding.recoveryFailedTarget = target
  if (reason) binding.recoveryFailedReason = reason
  else delete binding.recoveryFailedReason
  await save(file, binding).catch(() => {})
}

/**
 * Unarchives an owned Paseo workspace for a rotated successor binding (`!binding.agentId`) before launching its first agent.
 * Persists `recoveryFailedKind = 'unrecoverable_state'` ONLY on explicit non-transient SDK unrecoverable responses.
 */
export async function recoverArchivedWorkspace({ config, file, binding, save, remainingMs }) {
  assertNoWriteBarrier(binding)
  if (binding.home !== config.home || binding.projectId !== config.projectId) {
    throw new Error('Binding belongs to a different Paseo deployment; explicit migration required')
  }
  const liveCwd = await realpath(binding.cwd)
  if (liveCwd !== binding.cwd) throw new Error('Ticket directory canonical path mismatch')
  if (!binding.workspaceId) return { recovered: false }
  if (!config.mcpUrl) {
    throw new Error('Cannot recover archived Paseo workspace without mcpUrl (Paseo CLI has no workspace unarchive command)')
  }
  let sdkRecovery
  try {
    sdkRecovery = await recoverPaseoBindingSdk(config, binding, remainingMs(25_000))
  } catch (error) {
    if (error?.unrecoverableState === true || error instanceof PaseoUnrecoverableStateError) {
      const target = error?.recoveryTarget === 'agent' ? 'agent' : 'workspace'
      await persistUnrecoverableState(file, binding, save, error instanceof Error ? error.message : String(error), target, error?.recoveryReason)
    }
    throw error
  }
  if (!sdkRecovery.workspaceActive) {
    const message = `Paseo workspace ${binding.workspaceId} was not confirmed active after recovery`
    await persistUnrecoverableState(file, binding, save, message, 'workspace', 'workspace_inactive_after_recovery')
    throw new PaseoUnrecoverableStateError(message)
  }
  binding.workspaceArchived = false
  binding.archived = false
  delete binding.archivedAt
  delete binding.recoveryFailed
  delete binding.recoveryFailedKind
  delete binding.recoveryFailedTarget
  delete binding.recoveryFailedReason
  binding.recoveredAt = new Date().toISOString()
  await save(file, binding)
  return { recovered: true }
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
  let sdkRecovery
  try {
    sdkRecovery = await recoverPaseoBindingSdk(config, binding, remainingMs(25_000))
  } catch (error) {
    if (error?.unrecoverableState === true || error instanceof PaseoUnrecoverableStateError) {
      const target = error?.recoveryTarget === 'agent' ? 'agent' : 'workspace'
      await persistUnrecoverableState(file, binding, save, error instanceof Error ? error.message : String(error), target, error?.recoveryReason)
    }
    throw error
  }
  if (binding.workspaceId && !sdkRecovery.workspaceActive) {
    const message = `Paseo workspace ${binding.workspaceId} was not confirmed active after recovery`
    await persistUnrecoverableState(file, binding, save, message, 'workspace', 'workspace_inactive_after_recovery')
    throw new PaseoUnrecoverableStateError(message)
  }
  // Pass allowArchived: true so a still-archived/closed agent reaches our explicit unrecoverable_state persistence
  // instead of being conflated with a transient CLI/daemon error.
  const verified = await check(binding, { allowArchived: true })
  if (verified.Archived || verified.Status === 'closed') {
    const message = `Bound Paseo agent ${binding.agentId} could not be unarchived/reloaded (status=${verified.Status}, archived=${verified.Archived})`
    await persistUnrecoverableState(file, binding, save, message, 'agent', 'agent_still_archived_or_closed')
    throw new PaseoUnrecoverableStateError(message)
  }
  binding.workspaceArchived = false
  binding.agentArchived = false
  binding.archived = false
  delete binding.archivedAt
  delete binding.recoveryFailed
  delete binding.recoveryFailedKind
  delete binding.recoveryFailedTarget
  delete binding.recoveryFailedReason
  binding.recoveredAt = new Date().toISOString()
  await save(file, binding)
  return { agent: verified, recovered: true }
}

/**
 * Explicit operator-triggered successor binding reset when a ticket's prior Paseo agent is permanently missing,
 * mismatched, stuck in uncertain launch, or failed definitive reload.
 * Reuses `evaluateResetEligibility` inside the binding lock so prechecks and final mutations never diverge.
 */
export async function resetWorkspaceBinding({ config, file, binding, cli, save, remainingMs }) {
  const eligibility = await evaluateResetEligibility({ config, binding, cli, remainingMs })
  if (!eligibility.eligible) {
    throw new Error(eligibility.error ?? 'Paseo binding is not eligible for successor reset')
  }
  const resetReason = eligibility.reason
  const activeWorkspaces = eligibility.activeWorkspaces ?? []

  const uncertainRequests = uncertainRequestIds(binding)
  const replacedAt = new Date().toISOString()
  const nextGen = Number(binding.creationGeneration ?? 0) + 1
  const baseLabel = binding.baseLabel ?? binding.label
  const nextLabel = `${baseLabel}-g${nextGen}`

  // Keep the existing workspaceId only if it is still active, owned (`created`), and points to the exact ticket cwd.
  const boundCanonicalCwd = binding.cwd ? await canonicalPath(binding.cwd) : ''
  const activeWs = binding.workspaceId ? activeWorkspaces.find(w => w.workspaceId === binding.workspaceId) : undefined
  const keepWorkspace = Boolean(
    activeWs
    && binding.workspaceOwnership === 'created'
    && boundCanonicalCwd
    && (await canonicalPath(activeWs.cwd)) === boundCanonicalCwd,
  )

  const previous = Array.isArray(binding.previousBindings) ? [...binding.previousBindings] : []
  previous.push({
    ...(binding.agentId ? { agentId: binding.agentId } : {}),
    ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
    label: binding.label,
    generation: Number(binding.creationGeneration ?? 0),
    replacedAt,
    reason: resetReason,
  })

  binding.previousBindings = previous
  binding.baseLabel = baseLabel
  binding.creationGeneration = nextGen
  binding.label = nextLabel
  delete binding.agentId
  delete binding.launchAttempted
  delete binding.archived
  delete binding.workspaceArchived
  delete binding.agentArchived
  delete binding.archivedAt
  delete binding.recoveredAt
  delete binding.recoveryFailed
  delete binding.recoveryFailedKind
  delete binding.recoveryFailedTarget
  delete binding.recoveryFailedReason
  delete binding.cancelled
  if (!keepWorkspace) {
    delete binding.workspaceId
    delete binding.workspaceOwnership
  }

  await save(file, binding)
  return {
    reset: true,
    reason: resetReason,
    creationGeneration: nextGen,
    label: nextLabel,
    reusedWorkspace: keepWorkspace,
    uncertainRequests,
    binding,
  }
}
