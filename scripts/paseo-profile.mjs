/** Resolve launch policy from the live Paseo host, never from a copied profile. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { realpath } from 'node:fs/promises'
import { createPaseoClient } from '@getpaseo/client'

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

export function delegationPrompt(binding, branch, task, profile) {
  return [
    `You are the delegated ${profile?.name ?? 'agent'} for Ticket ${binding.ticketId}, in ${binding.cwd}, branch ${branch || '(detached; research only)'}.`,
    profile ? `Role definition (from Paseo profile ${profile.name}):\n${profile.notes}` : '',
    'Assignment boundaries: Work only on the task below. Follow repository AGENTS.md within these boundaries. Own research, planning, implementation, local tests and self-review; make small local commits with the configured Git identity. Leave push, Issue/PR operations, remote CI dispatch and source-channel replies to the DSH Worker. Explicitly authorized Wiki operations are allowed.',
    profile ? 'You may delegate to the Paseo roles required by your role definition. Read the system paseo skill and current profiles before delegating; use this same host/workspace and pass these task boundaries to every child. Finish or stop your children before reporting a final result.' : 'Do not create additional agents unless explicitly delegated.',
    'Report completed or blocked, conclusions/artifact links, commits, checks actually run, limitations and required remote CI parameters. On quota/authentication/provider failure, report the actual cause and partial result; do not silently switch to a backup model or account.',
    `Task and authorization:\n${task}`,
  ].filter(Boolean).join('\n\n')
}

/** The SDK preserves env and provider options that the CLI cannot express together. */
export async function launchProfileAgent(config, binding, profile, prompt) {
  const url = new URL(config.mcpUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/ws'; url.search = ''
  const client = createPaseoClient({ url: url.toString(), reconnect: { enabled: false } })
  try {
    await client.connect()
    const workspace = client.workspaces.ref(binding.workspaceId)
    if (!await workspace.refresh() || workspace.projectId !== binding.projectId || await realpath(workspace.directory) !== binding.cwd) {
      throw new Error('Paseo MCP/SDK host does not match the bound CLI workspace')
    }
    const agent = await workspace.agents.create({
      config: { provider: `${profile.provider}/${profile.model}`,
        ...(profile.mode ? { modeId: profile.mode } : {}),
        ...(profile.thinking ? { thinkingOptionId: profile.thinking } : {}),
        ...(profile.options ? { options: profile.options } : {}) },
      title: binding.title.slice(0, 60), env: config.env, prompt,
      labels: { 'superagent-binding': binding.label },
      idempotencyKey: binding.label,
    })
    return { agentId: agent.id, status: agent.status }
  } finally { await client.close() }
}
