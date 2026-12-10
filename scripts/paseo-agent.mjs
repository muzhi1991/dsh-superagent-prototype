#!/usr/bin/env node
/** Persistent Ticket -> Paseo binding. Optional deployment file: <stateDir>/paseo.json. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import { resolveProfile, launchProfileAgent, delegationPrompt } from './paseo-profile.mjs'
import {
  archiveWorkspaceBinding,
  assertNoWriteBarrier,
  canonicalPath,
  observeWorkspaceBinding,
  recoverArchivedWorkspace,
  recoverWorkspaceIfNeeded,
  releaseWorkspaceBarrier,
  resetWorkspaceBinding,
} from './paseo-workspace.mjs'

const exec = promisify(execFile)
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const optional = async file => { try { return await json(file) } catch (error) { if (error.code === 'ENOENT') return undefined; throw error } }
const save = async (file, value) => {
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await rename(temp, file)
}

export async function command(args) {
  const [action, ...rest] = args
  const options = {}
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith('--') || rest[i + 1] === undefined) throw new Error('Expected --name value pairs')
    options[rest[i].slice(2)] = rest[i + 1]
  }
  if (!['ensure', 'send', 'wait', 'status', 'stop', 'archive', 'release-barrier', 'observe', 'reset-binding'].includes(action)) {
    throw new Error('Use ensure|send|wait|status|stop|archive|release-barrier|observe|reset-binding')
  }
  if (!options.state || !options.ticket || !/^[A-Za-z0-9_-]+$/.test(options.ticket)) throw new Error('--state and a valid --ticket are required')
  const state = resolve(options.state)
  const directory = join(state, 'paseo-bindings')
  const file = join(directory, `${options.ticket}.json`)
  const config = await optional(join(state, 'paseo.json'))
  if (!config) {
    const existingBinding = await optional(file)
    if (action === 'stop') return { stopped: false, configured: false }
    if (action === 'archive') {
      if (existingBinding && !existingBinding.unboundBarrier) {
        throw new Error('Paseo binding exists but paseo.json is missing; refusing unsafe reclaim')
      }
      return { archived: false, configured: false }
    }
    if (action === 'release-barrier') {
      if (existingBinding?.writeBarrier) throw new Error('Paseo write barrier exists but paseo.json is missing')
      return { released: false, configured: false }
    }
    if (action === 'observe') return { bound: Boolean(existingBinding && !existingBinding.unboundBarrier), configured: false, checkedAt: new Date().toISOString() }
    throw new Error('Paseo is not configured for this deployment')
  }
  if (!config.cli || !config.home || !config.projectId || !config.workRoot || (!config.profile && (!config.provider || !config.mode)) || (config.profile && !config.mcpUrl)) throw new Error('Incomplete paseo.json')
  if (config.profile && options.thinking) throw new Error('Profile controls reasoning; update Paseo settings instead of overriding --thinking')
  const thinking = options.thinking ?? config.thinking
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('PASEO_') || key.startsWith('GIT_')) delete env[key]

  const parsedBudget = options['timeout-ms'] ? Number(options['timeout-ms']) : undefined
  const totalBudgetMs = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : 55_000
  const actionDeadline = Date.now() + totalBudgetMs
  const remainingMs = (cap = 60_000) => Math.max(1_000, Math.min(cap, actionDeadline - Date.now()))

  const cli = async (argv, timeout = remainingMs(60_000)) => {
    const { stdout } = await exec(config.cli, ['--home', config.home, ...argv, '--json'], { env, timeout, maxBuffer: 16 * 1024 * 1024 })
    return argv[0] === 'logs' ? stdout : JSON.parse(stdout)
  }
  const descendants = async root => {
    const agents = await cli(['ls', '--global', '--background'])
    const ids = new Set([root]), children = []
    for (let added = true; added;) {
      added = false
      for (const agent of agents) if (!ids.has(agent.id) && ids.has(agent.labels?.['paseo.parent-agent-id'])) {
        ids.add(agent.id); children.push(agent); added = true
      }
    }
    return children
  }
  const check = async (binding, { allowArchived = false, allowMissingDir = false } = {}) => {
    if (binding.home !== config.home || binding.projectId !== config.projectId) throw new Error('Binding belongs to a different Paseo deployment; explicit migration required')
    const agent = await cli(['inspect', binding.agentId])
    if (!allowMissingDir) {
      if (await canonicalPath(agent.Cwd) !== binding.cwd) throw new Error('Bound Paseo agent is archived or its directory changed')
    }
    if (!allowArchived && agent.Archived) throw new Error('Bound Paseo agent is archived or its directory changed')
    return agent
  }
  const readBinding = async () => {
    const binding = await optional(file)
    if (!binding?.agentId) throw new Error('No completed binding; run ensure with the original task to reconcile creation')
    return binding
  }

  // Strictly read-only actions never create directories, hold mutation locks, or trigger recovery.
  if (action === 'observe') {
    return observeWorkspaceBinding({ config, binding: await optional(file), cli, remainingMs })
  }
  if (action === 'wait' || action === 'status') {
    const binding = await readBinding()
    const agent = await check(binding)
    if (action === 'status') return { binding, agent }
    const seconds = Number(options.seconds ?? 1200)
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 1500) throw new Error('--seconds must be 1..1500')
    const deadline = Date.now() + seconds * 1000
    const remaining = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
    let result
    do {
      result = await cli(['wait', binding.agentId, '--timeout', `${remaining()}s`], (remaining() + 15) * 1000)
      if (!binding.profile || result.status !== 'idle') break
      const children = await descendants(binding.agentId)
      const running = children.find(child => child.status === 'running')
      if (!running) break
      const childResult = await cli(['wait', running.id, '--timeout', `${remaining()}s`], (remaining() + 15) * 1000)
      if (childResult.status !== 'idle') { result = { ...childResult, childAgentId: running.id }; break }
      await new Promise(resolve => setTimeout(resolve, 500))
    } while (Date.now() < deadline)
    if (Date.now() >= deadline && result.status === 'idle') result = { ...result, status: 'timeout' }
    const activity = await cli(['logs', binding.agentId, '--tail', '30'])
    return { binding, result, activity }
  }

  // Write actions: acquire per-ticket lock with deadline-bounded retries.
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const lockTarget = join(directory, `${options.ticket}.lockdir`)
  await mkdir(lockTarget, { recursive: true, mode: 0o700 })
  const lockRetryCount = Math.max(1, Math.min(15, Math.floor(remainingMs(45_000) / 3000)))
  const release = await lockfile.lock(lockTarget, { retries: { retries: lockRetryCount, minTimeout: 1000, maxTimeout: 1000 }, stale: 120_000, realpath: true })
  try {
    let binding = await optional(file)
    const stopChildren = async (parent, visited) => {
      const stoppedChildren = []
      const children = await cli(['ls', '--global', '--background', '--label', `paseo.parent-agent-id=${parent}`])
      for (const child of children) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        await cli(['stop', child.id])
        stoppedChildren.push(child.id)
        stoppedChildren.push(...await stopChildren(child.id, visited))
      }
      return stoppedChildren
    }

    if (action === 'archive') {
      return await archiveWorkspaceBinding({ config, options, file, binding, cli, check, descendants, stopChildren, save, remainingMs })
    }
    if (action === 'release-barrier') {
      return await releaseWorkspaceBarrier({ options, file, binding, save })
    }
    if (action === 'reset-binding') {
      return await resetWorkspaceBinding({ config, file, binding, cli, save, remainingMs })
    }

    if (action === 'stop') {
      if (!binding || binding.unboundBarrier) return { stopped: false, bound: false }
      // A rotated successor binding waiting for its first launch has no running agent; never mark it cancelled on shutdown!
      if (!binding.agentId && !binding.launchAttempted && Number(binding.creationGeneration ?? 0) > 0) {
        return { stopped: false, bound: true, awaitingSuccessor: true }
      }
      if (!binding.agentId) {
        const matches = await cli(['ls', '--all', '--global', '--label', `superagent-binding=${binding.label}`])
        if (matches.length > 1) throw new Error('Multiple agents match this Ticket; stop them explicitly')
        if (matches.length === 1) binding.agentId = matches[0].id
      }
      binding.cancelled = true
      await save(file, binding)
      if (!binding.agentId) return { stopped: false, bound: false, cancelled: true }
      const dirExists = await realpath(binding.cwd).then(() => true, () => false)
      const agent = await check(binding, { allowArchived: true, allowMissingDir: true })
      if (agent.Archived && agent.Status !== 'running') {
        binding.agentArchived = true
        await save(file, binding)
        return { binding, stopped: false, agentArchived: true, directoryMissing: !dirExists, stoppedChildren: [] }
      }
      const result = await cli(['stop', binding.agentId])
      const stoppedChildren = binding.profile ? await stopChildren(binding.agentId, new Set([binding.agentId])) : []
      return { binding, result, stoppedChildren, ...(!dirExists ? { directoryMissing: true } : {}) }
    }

    if (action === 'send') {
      binding = await readBinding()
      const { agent } = await recoverWorkspaceIfNeeded({ config, file, binding, check, save, remainingMs })
      if (agent.Status !== 'idle') throw new Error(`Agent is ${agent.Status}; wait before sending another task`)
      if (!options['prompt-file'] || !options.request) throw new Error('send needs --prompt-file and a unique --request (use the source input/job ID)')
      binding.requests ??= {}
      if (binding.requests[options.request]) return { binding, duplicate: true, receipt: binding.requests[options.request] }
      if (options.thinking) await cli(['agent', 'update', binding.agentId, '--thinking', options.thinking])
      binding.requests[options.request] = 'dispatching; inspect history before any retry'
      await save(file, binding)
      const result = await cli(['send', binding.agentId, '--prompt-file', resolve(options['prompt-file']), '--behavior', 'steer', '--no-wait'])
      binding.requests[options.request] = result
      binding.cancelled = false
      delete binding.recoveryFailed
      delete binding.recoveryFailedKind
      delete binding.recoveryFailedTarget
      delete binding.recoveryFailedReason
      await save(file, binding)
      return { binding, result }
    }

    assertNoWriteBarrier(binding)
    if (binding?.agentId) {
      if (options.directory && await realpath(options.directory) !== binding.cwd) throw new Error('Ticket directory changed')
      const { agent, recovered } = await recoverWorkspaceIfNeeded({ config, file, binding, check, save, remainingMs })
      return { binding, agent, reused: true, ...(recovered ? { recovered: true } : {}) }
    }
    if (binding?.cancelled) throw new Error('Creation was cancelled; inspect the binding before restarting')
    if (!options.directory || !options['prompt-file']) throw new Error('ensure needs --directory and --prompt-file')
    const cwd = await realpath(options.directory)
    const root = await realpath(config.workRoot)
    const rel = relative(root, cwd)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Ticket directory is outside the configured workRoot')
    if (binding && !binding.unboundBarrier && binding.cwd !== cwd) throw new Error('Ticket directory changed')
    const title = options.title ?? `Superagent ${options.ticket}`
    binding ??= { ticketId: options.ticket, home: config.home, projectId: config.projectId, cwd, provider: config.provider, label: `${config.bindingPrefix ?? 'superagent'}-${options.ticket}`, title, requests: {} }
    await save(file, binding)
    if (!binding.workspaceId) {
      const workspaces = await cli(['workspace', 'ls'])
      const matching = []
      for (const workspace of workspaces) {
        if (await canonicalPath(workspace.cwd).catch(() => '') === cwd) matching.push(workspace)
      }
      if (matching.length > 1) throw new Error('Multiple workspaces use this directory; select workspaceId in the binding explicitly')
      if (matching.length) {
        const projects = await cli(['project', 'ls'])
        const project = projects.find(p => p.projectId === config.projectId)
        if (!project || matching[0].project !== project.name || projects.filter(p => p.name === project.name).length !== 1) throw new Error('Existing workspace is not unambiguously in the configured Project')
        binding.workspaceId = matching[0].workspaceId
        binding.workspaceOwnership = 'adopted'
      } else {
        const workspace = await cli(['workspace', 'create', '--isolation', 'local', '--path', cwd, '--project', config.projectId, '--title', title, '--no-background'])
        binding.workspaceId = workspace.workspaceId
        binding.workspaceOwnership = 'created'
      }
      await save(file, binding)
    } else if (binding.workspaceArchived || binding.archived) {
      await recoverArchivedWorkspace({ config, file, binding, save, remainingMs })
    }
    const existing = await cli(['ls', '--all', '--global', '--label', `superagent-binding=${binding.label}`])
    if (existing.length > 1) throw new Error('Multiple agents match this Ticket; reconcile explicitly')
    if (existing.length) {
      binding.agentId = existing[0].id
      await check(binding)
      await save(file, binding)
      return { binding, recovered: true }
    }
    if (binding.launchAttempted) throw new Error('Previous launch outcome is unknown; inspect Paseo before retrying (no automatic duplicate launch)')
    const task = await readFile(options['prompt-file'], 'utf8')
    const branch = (await exec('git', ['-C', cwd, 'branch', '--show-current'], { env })).stdout.trim()
    const identity = config.env ?? {}
    const profile = config.profile ? await resolveProfile(config) : undefined
    const prompt = delegationPrompt(binding, branch, task, profile, config.ownsDelivery === true)
    if (profile) {
      binding.profile = profile
      binding.provider = profile.provider
    }
    const argv = ['run', '--workspace', binding.workspaceId, '--provider', config.provider, '--mode', config.mode, '--title', title, '--label', `superagent-binding=${binding.label}`, '--no-wait']
    if (config.model) argv.push('--model', config.model)
    if (thinking) argv.push('--thinking', thinking)
    for (const [key, value] of Object.entries(identity)) argv.push('--env', `${key}=${value}`)
    binding.launchAttempted = new Date().toISOString()
    await save(file, binding)
    const agent = profile ? await launchProfileAgent(config, binding, profile, prompt) : await cli([...argv, prompt])
    if (!agent.agentId) throw new Error('Paseo did not return an agentId')
    binding.agentId = agent.agentId
    await save(file, binding)
    return { binding, result: agent }
  } finally {
    await release()
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === await realpath(fileURLToPath(import.meta.url)).catch(() => '')) {
  command(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1 })
}
