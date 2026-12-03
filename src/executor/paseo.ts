/** Optional CLI bridge lifecycle. Paseo owns its processes, so stopping or archiving via DSH alone is insufficient. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { PaseoObservation } from '../app/workspace-model.ts'

const exec = promisify(execFile)

function bindingPath(stateDir: string, ticketId: string): string {
  return join(stateDir, 'paseo-bindings', `${ticketId}.json`)
}

function bindingScript(): string {
  const script = [new URL('../scripts/paseo-agent.mjs', import.meta.url), new URL('../../scripts/paseo-agent.mjs', import.meta.url)]
    .map(url => fileURLToPath(url)).find(existsSync)
  if (!script) throw new Error('Missing Paseo CLI binding script')
  return script
}

async function runBridge(
  action: string,
  stateDir: string,
  ticketId: string,
  innerBudgetMs: number,
  extraArgs: string[] = [],
): Promise<unknown> {
  const outerTimeout = innerBudgetMs + 15_000
  const { stdout } = await exec(
    process.execPath,
    [bindingScript(), action, '--state', stateDir, '--ticket', ticketId, '--timeout-ms', String(innerBudgetMs), ...extraArgs],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: outerTimeout,
      maxBuffer: 2 * 1024 * 1024,
    },
  )
  return stdout.trim() ? JSON.parse(stdout) : {}
}

/**
 * Returns true when `ticketId` has a Paseo binding that may still have active processes needing shutdown stop.
 * Skips tickets with no Paseo config/binding, unbound barrier stubs, or bindings already workspace-archived & cancelled.
 */
export function hasActivePaseoBinding(stateDir: string, ticketId: string): boolean {
  if (!existsSync(join(stateDir, 'paseo.json'))) return false
  const file = bindingPath(stateDir, ticketId)
  if (!existsSync(file)) return false
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      agentId?: string
      launchAttempted?: string
      workspaceArchived?: boolean
      cancelled?: boolean
      unboundBarrier?: boolean
    }
    if (parsed.unboundBarrier === true) return false
    if (parsed.workspaceArchived === true && parsed.cancelled === true) return false
    if (!parsed.agentId && !parsed.launchAttempted) return false
    return true
  } catch {
    return true
  }
}

export async function stopPaseoAgent(stateDir: string, ticketId: string): Promise<void> {
  if (!existsSync(join(stateDir, 'paseo.json')) || !existsSync(bindingPath(stateDir, ticketId))) return
  await runBridge('stop', stateDir, ticketId, 65_000)
}

/**
 * Sets a per-ticket Paseo write barrier and archives any owned Paseo workspace.
 * Fails closed if a binding exists while `paseo.json` is missing, and also barriers unbound tickets when Paseo is configured.
 */
export async function archivePaseoWorkspace(
  stateDir: string,
  ticketId: string,
  operationId?: string,
  options?: { refuseRunning?: boolean },
): Promise<{ archived: boolean; barrierSet?: boolean }> {
  const hasConfig = existsSync(join(stateDir, 'paseo.json'))
  const hasBinding = existsSync(bindingPath(stateDir, ticketId))
  if (!hasConfig) {
    if (hasBinding) throw new Error(`Paseo binding exists for ${ticketId} but paseo.json is missing; refusing unsafe reclaim`)
    return { archived: false }
  }
  const extra = [
    ...(operationId ? ['--operation-id', operationId] : []),
    ...(options?.refuseRunning ? ['--refuse-running', 'true'] : []),
  ]
  const result = await runBridge('archive', stateDir, ticketId, 50_000, extra) as { archived?: boolean; barrierSet?: boolean }
  if (!result.archived && !result.barrierSet) throw new Error('Paseo workspace archive/barrier returned unconfirmed result')
  return { archived: Boolean(result.archived), barrierSet: Boolean(result.barrierSet || result.archived) }
}

export async function releasePaseoWriteBarrier(stateDir: string, ticketId: string, operationId?: string, force = false): Promise<void> {
  const hasConfig = existsSync(join(stateDir, 'paseo.json'))
  const hasBinding = existsSync(bindingPath(stateDir, ticketId))
  if (!hasConfig) {
    if (hasBinding) throw new Error(`Paseo binding exists for ${ticketId} but paseo.json is missing; cannot verify barrier release`)
    return
  }
  if (!hasBinding) return
  const extra = [
    ...(operationId ? ['--operation-id', operationId] : []),
    ...(force ? ['--force', 'true'] : []),
  ]
  const result = await runBridge('release-barrier', stateDir, ticketId, 20_000, extra) as { released?: boolean; mismatch?: boolean; activeOperationId?: string }
  if (result.mismatch) {
    throw new Error(`Paseo write barrier is held by another operation (${result.activeOperationId ?? 'unknown'})`)
  }
}

export async function observePaseoBinding(stateDir: string, ticketId: string): Promise<PaseoObservation> {
  const checkedAt = new Date().toISOString()
  if (!existsSync(join(stateDir, 'paseo.json')) || !existsSync(bindingPath(stateDir, ticketId))) {
    return { bound: false, checkedAt }
  }
  try {
    const result = await runBridge('observe', stateDir, ticketId, 15_000) as PaseoObservation
    return { ...result, checkedAt: result.checkedAt || checkedAt }
  } catch (error) {
    return { bound: true, checkedAt, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function resetPaseoBinding(
  stateDir: string,
  ticketId: string,
): Promise<{ creationGeneration: number; label: string; uncertainRequests: string[] }> {
  if (!existsSync(join(stateDir, 'paseo.json'))) {
    throw new Error('Paseo is not configured for this deployment')
  }
  if (!existsSync(bindingPath(stateDir, ticketId))) {
    throw new Error(`No Paseo binding exists for ticket ${ticketId}`)
  }
  const result = await runBridge('reset-binding', stateDir, ticketId, 30_000) as {
    reset?: boolean
    creationGeneration?: number
    label?: string
    uncertainRequests?: string[]
  }
  if (!result.reset || !result.label || typeof result.creationGeneration !== 'number') {
    throw new Error('Paseo reset-binding returned an incomplete result')
  }
  return {
    creationGeneration: result.creationGeneration,
    label: result.label,
    uncertainRequests: Array.isArray(result.uncertainRequests) ? result.uncertainRequests : [],
  }
}
