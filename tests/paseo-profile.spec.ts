import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fake = vi.hoisted(() => ({ call: vi.fn(), create: vi.fn(), close: vi.fn(), directory: '', project: 'project' }))
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({ Client: class {
  connect = vi.fn(); close = fake.close; callTool = fake.call
} }))
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({ StreamableHTTPClientTransport: class {} }))
vi.mock('@getpaseo/client', () => ({ createPaseoClient: () => ({
  connect: vi.fn(), close: fake.close, workspaces: { ref: () => ({
    refresh: async () => ({}), projectId: fake.project, get directory() { return fake.directory }, agents: { create: fake.create },
  }) },
}) }))
// @ts-expect-error standalone executable
import { resolveProfile, launchProfileAgent } from '../scripts/paseo-profile.mjs'
afterEach(() => vi.resetAllMocks())
const config = { mcpUrl: 'http://127.0.0.1:6767/mcp/agents', profile: 'entry', env: { GIT_AUTHOR_NAME: 'bot' } }
const entry = { id: 'entry', name: 'Orchestrator', provider: 'codex', model: 'model-a', modeId: 'full-access', thinkingOptionId: 'high', notes: 'Coordinate work', options: { fast_mode: true } }
describe('live Paseo profile contract', () => {
  it('fetches current settings and notes on each new resolution, including provider options', async () => {
    fake.call.mockResolvedValueOnce({ structuredContent: { profiles: [entry] } })
      .mockResolvedValueOnce({ structuredContent: { profiles: [{ ...entry, model: 'model-b', notes: 'Updated role' }] } })
    expect(await resolveProfile(config)).toMatchObject({ model: 'model-a', thinking: 'high', notes: entry.notes, options: entry.options })
    expect(await resolveProfile(config)).toMatchObject({ model: 'model-b', notes: 'Updated role' })
    expect(fake.call).toHaveBeenCalledWith({ name: 'list_profiles', arguments: {} })
  })
  it.each([{ profiles: [] }, { profiles: [entry, entry] }, { profiles: [{ ...entry, notes: '' }] }])('rejects missing, ambiguous or incomplete roles without fallback', async ({ profiles }) => {
    fake.call.mockResolvedValue({ structuredContent: { profiles } })
    await expect(resolveProfile(config)).rejects.toThrow()
  })
  it('refuses an agent-scoped endpoint', async () => {
    await expect(resolveProfile({ ...config, mcpUrl: config.mcpUrl + '?callerAgentId=someone' })).rejects.toThrow('host MCP')
  })
  it('creates in the bound workspace with role settings, Git identity and full prompt intact', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'paseo-profile-'))
    fake.directory = realpathSync(temp); fake.project = 'project'
    const binding = { cwd: fake.directory, projectId: 'project', workspaceId: 'workspace', label: 'deployment-ticket', title: 'Task' }
    const profile = { provider: 'codex', model: 'model-a', thinking: 'high', mode: 'full-access', options: entry.options }
    fake.create.mockResolvedValue({ id: 'agent', status: 'running' })
    try {
      expect(await launchProfileAgent(config, binding, profile, 'Role, task and boundaries')).toEqual({ agentId: 'agent', status: 'running' })
      expect(fake.create).toHaveBeenCalledWith(expect.objectContaining({
        config: { provider: 'codex/model-a', modeId: 'full-access', thinkingOptionId: 'high', options: { fast_mode: true } },
        env: config.env, prompt: 'Role, task and boundaries', idempotencyKey: binding.label,
      }))
      fake.project = 'different-host-project'
      await expect(launchProfileAgent(config, binding, profile, 'Task')).rejects.toThrow('does not match')
      expect(fake.create).toHaveBeenCalledOnce()
    } finally { await rm(temp, { recursive: true, force: true }) }
  })
})
