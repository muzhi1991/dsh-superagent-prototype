/** Resolve launch policy and manage workspace/agent archive & recovery via the live Paseo host. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { realpath } from 'node:fs/promises'
import { createPaseoClient } from '@getpaseo/client'
import { DaemonClient } from '@getpaseo/client/internal/daemon-client'

const PASEO_SDK_TIMEOUT_MS = 30_000

/**
 * Paseo `WorkspaceRecoveryState` (`kind: 'unavailable'`) reasons that prove permanent metadata loss
 * rather than a temporary/conditional state (such as `workspace_not_archived`, `workspace_directory_missing`,
 * or `project_directory_missing`).
 */
export const PERMANENT_UNRECOVERABLE_REASONS = new Set(['workspace_not_found', 'project_not_found'])

export function isPermanentWorkspaceRecoveryFailure(recovery) {
  return Boolean(recovery && recovery.kind === 'unavailable' && PERMANENT_UNRECOVERABLE_REASONS.has(recovery.reason))
}

/**
 * Classifies whether a `dc.refreshAgent()` failure is Paseo's explicit permanent "lacks persistence" rejection
 * (distinct from timeouts, transport errors, or other retryable provider refresh errors).
 */
export function isPermanentAgentRefreshFailure(error) {
  if (!error) return false
  const text = error instanceof Error ? error.message : String(error)
  if (/\b(ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND)\b|timed?\s*out|timeout|socket|fetch failed|unreachable|connection refused/i.test(text)) {
    return false
  }
  return /\blacks\s+persistence\b/i.test(text)
}

/** Raised when Paseo explicitly confirms a workspace or agent is in a permanent unrecoverable state (not a transient timeout/network error). */
export class PaseoUnrecoverableStateError extends Error {
  constructor(message, recoveryReason, target = 'workspace') {
    super(message)
    this.name = 'PaseoUnrecoverableStateError'
    this.unrecoverableState = true
    this.recoveryTarget = target
    if (recoveryReason) this.recoveryReason = recoveryReason
  }
}

function wsUrlOf(config) {
  const url = new URL(config.mcpUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/ws'; url.search = ''
  return url.toString()
}

async function withTimeout(promise, ms, label) {
  const budget = Math.max(500, ms)
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Paseo ${label} timed out after ${budget}ms`)), budget)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function paseoTool(config, name, args = {}) {
  if (new URL(config.mcpUrl).search) throw new Error('Use the host MCP endpoint without agent-scoped query parameters')
  const client = new Client({ name: 'dsh-superagent', version: '1' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpUrl)))
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) throw new Error(`Paseo ${name}: ${JSON.stringify(result.content)}`)
    if (!result.structuredContent) throw new Error(`Paseo ${name} returned no structured result`)
    return result.structuredContent
  } finally { await client.close() }
}

export async function resolveProfile(config) {
  const { profiles } = await paseoTool(config, 'list_profiles')
  const matches = profiles.filter(p => p.id === config.profile || p.name === config.profile)
  if (matches.length !== 1) throw new Error(`Paseo profile ${config.profile} is missing or ambiguous; no fallback`)
  const p = matches[0]
  if (!p.provider || !p.model || !p.notes?.trim()) throw new Error('Paseo entry profile needs provider, model and role notes')
  return { id: p.id, name: p.name, provider: p.provider, model: p.model,
    mode: p.modeId ?? undefined, thinking: p.thinkingOptionId ?? undefined,
    options: p.options ?? p.featureValues ?? undefined, notes: p.notes }
}

export function delegationPrompt(binding, branch, task, profile, ownsDelivery = false) {
  const gen = Number(binding.creationGeneration ?? 0)
  return [
    `You are the delegated ${profile?.name ?? 'agent'} for Ticket ${binding.ticketId}, in ${binding.cwd}, branch ${branch || '(detached; research only)'}.`,
    gen > 0 ? `Continuation note: This is successor Paseo agent generation ${gen} continuing on the existing worktree and branch; inspect git status and recent git log before making changes.` : '',
    profile ? `Role definition (from Paseo profile ${profile.name}):\n${profile.notes}` : '',
    ownsDelivery ? 'Own this ticket from intake through authorized delivery. Follow repository AGENTS.md, the original scope and the deployment publication and review policy supplied in the handoff. Handle queries, implementation, commits, push, local/live tests, remote CI through its terminal result for the actual SHA, review, fixes and PR delivery yourself as applicable. Reuse existing runs for the same SHA. Use the designated account and branch. Leave intake acknowledgements, ticket reports and original-channel result delivery to DSH. Do not merge, enable auto-merge or close the issue.' :
    'Assignment boundaries: Work only on the task below. Follow repository AGENTS.md within these boundaries. Own research, planning, implementation, local tests and self-review; make small local commits with the configured Git identity. Leave push, Issue/PR operations, remote CI dispatch and source-channel replies to the DSH Worker. Explicitly authorized Wiki operations are allowed.',
    profile ? 'You may delegate to the Paseo roles required by your role definition. Read the system paseo skill and current profiles before delegating; use this same host/workspace and pass these task boundaries to every child. Finish or stop your children before reporting a final result.' : 'Do not create additional agents unless explicitly delegated.',
    ownsDelivery ? 'Return one completed or blocked report with the requested answer, applicable commit SHA, CI results/links, review outcome, PR number/URL and any remaining blocker. Only ask for an owner decision when required. On provider or authentication failure report the actual cause and partial result; do not silently switch models or accounts.' :
    'Report completed or blocked, conclusions/artifact links, commits, checks actually run, limitations and required remote CI parameters. On quota/authentication/provider failure, report the actual cause and partial result; do not silently switch to a backup model or account.',
    `Task and authorization:\n${task}`,
  ].filter(Boolean).join('\n\n')
}

/** The SDK preserves env and provider options that the CLI cannot express together. */
export async function launchProfileAgent(config, binding, profile, prompt) {
  const client = createPaseoClient({ url: wsUrlOf(config), reconnect: { enabled: false } })
  try {
    await withTimeout(client.connect(), PASEO_SDK_TIMEOUT_MS, 'connect')
    const workspace = client.workspaces.ref(binding.workspaceId)
    if (!await withTimeout(workspace.refresh(), PASEO_SDK_TIMEOUT_MS, 'workspace.refresh') || workspace.projectId !== binding.projectId || await realpath(workspace.directory) !== binding.cwd) {
      throw new Error('Paseo MCP/SDK host does not match the bound CLI workspace')
    }
    const agent = await withTimeout(workspace.agents.create({
      config: { provider: `${profile.provider}/${profile.model}`,
        ...(profile.mode ? { modeId: profile.mode } : {}),
        ...(profile.thinking ? { thinkingOptionId: profile.thinking } : {}),
        ...(profile.options ? { options: profile.options } : {}) },
      title: binding.title.slice(0, 60), env: config.env, prompt,
      labels: { 'superagent-binding': binding.label },
      idempotencyKey: binding.label,
    }), PASEO_SDK_TIMEOUT_MS, 'agents.create')
    return { agentId: agent.id, status: agent.status }
  } finally { try { await client.close() } catch {} }
}

/** Inspects live remote Paseo workspace active status and active terminals by workspaceId. */
export async function inspectPaseoWorkspaceSdk(config, workspaceId, timeoutMs = PASEO_SDK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(500, deadline - Date.now())
  const dc = new DaemonClient({ url: wsUrlOf(config), clientId: `dsh-inspect-${workspaceId}`, reconnect: { enabled: false } })
  try {
    await withTimeout(dc.connect(), remaining(), 'connect')
    const workspace = await withTimeout(dc.findWorkspace(workspaceId), remaining(), 'findWorkspace')
    let terminals = []
    if (workspace) {
      const termPayload = await withTimeout(dc.listTerminals(undefined, undefined, { workspaceId }), remaining(), 'listTerminals')
      terminals = termPayload?.terminals ?? []
    }
    return { active: Boolean(workspace), workspace, terminals }
  } finally { try { await dc.close() } catch {} }
}

/** Read-only live recovery inspection for an archived/inactive workspace (used before allowing successor reset). */
export async function inspectWorkspaceRecoverySdk(config, workspaceId, timeoutMs = PASEO_SDK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(500, deadline - Date.now())
  const dc = new DaemonClient({ url: wsUrlOf(config), clientId: `dsh-recovery-inspect-${workspaceId}`, reconnect: { enabled: false } })
  try {
    await withTimeout(dc.connect(), remaining(), 'connect')
    const workspace = await withTimeout(dc.findWorkspace(workspaceId), remaining(), 'findWorkspace')
    if (workspace) return { active: true, recovery: null }
    const recovery = await withTimeout(dc.inspectWorkspaceRecovery(workspaceId), remaining(), 'inspectWorkspaceRecovery')
    return { active: false, recovery: recovery ?? null }
  } finally { try { await dc.close() } catch {} }
}

/**
 * Archives an owned Paseo local workspace (and its agents/terminals) with a bounded deadline,
 * then verifies the workspace is no longer active on the remote Paseo daemon. Does not delete local directories.
 */
export async function archivePaseoWorkspaceSdk(config, workspaceId, timeoutMs = PASEO_SDK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(500, deadline - Date.now())
  const dc = new DaemonClient({ url: wsUrlOf(config), clientId: `dsh-archive-${workspaceId}`, reconnect: { enabled: false } })
  try {
    await withTimeout(dc.connect(), remaining(), 'connect')
    const before = await withTimeout(dc.findWorkspace(workspaceId), remaining(), 'findWorkspace')
    if (!before) {
      // Confirm this daemon actually knows the workspace as archived rather than treating a missing/wrong-host ID as archived.
      const recovery = await withTimeout(dc.inspectWorkspaceRecovery(workspaceId), remaining(), 'inspectWorkspaceRecovery')
      if (!recovery || (recovery.kind !== 'recoverable' && recovery.kind !== 'archived')) {
        throw new Error(`Paseo workspace ${workspaceId} is neither active nor archived on this daemon (kind=${recovery?.kind ?? 'unknown'})`)
      }
      return { archived: true, alreadyArchived: true }
    }
    const result = await withTimeout(dc.archiveWorkspace(workspaceId), remaining(), 'archiveWorkspace')
    if (result?.error) throw new Error(`Paseo workspace archive failed: ${result.error}`)
    const after = await withTimeout(dc.findWorkspace(workspaceId), remaining(), 'verifyArchivedWorkspace')
    if (after) {
      throw new Error(`Paseo workspace ${workspaceId} is still active after archive`)
    }
    return { archived: true, alreadyArchived: false }
  } finally { try { await dc.close() } catch {} }
}

/**
 * Verifies workspace recovery state, runs `undoWorkspaceArchive` when archived, confirms the workspace is active again,
 * and reloads the bound agent back to idle. Propagates errors strictly; never swallows recovery inspection failures.
 */
export async function recoverPaseoBindingSdk(config, binding, timeoutMs = PASEO_SDK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(500, deadline - Date.now())
  const dc = new DaemonClient({ url: wsUrlOf(config), clientId: `dsh-recover-${binding.ticketId}`, reconnect: { enabled: false } })
  try {
    await withTimeout(dc.connect(), remaining(), 'connect')
    let workspaceRestored = false
    let workspaceActive = false
    if (binding.workspaceId) {
      const existing = await withTimeout(dc.findWorkspace(binding.workspaceId), remaining(), 'findWorkspace')
      if (existing) {
        workspaceActive = true
      } else {
        const recovery = await withTimeout(dc.inspectWorkspaceRecovery(binding.workspaceId), remaining(), 'inspectWorkspaceRecovery')
        if (!recovery || recovery.kind !== 'recoverable') {
          const detail = [
            `kind=${recovery?.kind ?? 'unknown'}`,
            recovery?.reason ? `reason=${recovery.reason}` : '',
            recovery?.message ? recovery.message : '',
          ].filter(Boolean).join(', ')
          const message = `Paseo workspace ${binding.workspaceId} is not recoverable (${detail})`
          if (isPermanentWorkspaceRecoveryFailure(recovery)) {
            throw new PaseoUnrecoverableStateError(message, recovery.reason)
          }
          throw new Error(message)
        }
        await withTimeout(dc.undoWorkspaceArchive(binding.workspaceId), remaining(), 'undoWorkspaceArchive')
        const afterUndo = await withTimeout(dc.findWorkspace(binding.workspaceId), remaining(), 'verifyWorkspaceRestored')
        if (!afterUndo) {
          throw new PaseoUnrecoverableStateError(`Paseo workspace ${binding.workspaceId} remained inactive after undoWorkspaceArchive`)
        }
        workspaceRestored = true
        workspaceActive = true
      }
    }
    let agentRefreshed = false
    if (binding.agentId) {
      try {
        await withTimeout(dc.refreshAgent(binding.agentId), remaining(), 'refreshAgent')
        agentRefreshed = true
      } catch (error) {
        if (isPermanentAgentRefreshFailure(error)) {
          throw new PaseoUnrecoverableStateError(
            error instanceof Error ? error.message : String(error),
            'agent_lacks_persistence',
            'agent',
          )
        }
        throw error
      }
    }
    return { workspaceRestored, workspaceActive, agentRefreshed }
  } finally { try { await dc.close() } catch {} }
}
