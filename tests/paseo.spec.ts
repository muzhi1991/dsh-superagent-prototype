import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { archivePaseoWorkspace, releasePaseoWriteBarrier } from '../src/executor/paseo.ts'
import { copyFile, symlink } from 'node:fs/promises'
// The CLI is shipped as native ESM, independently of the plugin bundle.
// @ts-expect-error standalone executable has no TS declaration
import { command } from '../scripts/paseo-agent.mjs'

// @ts-expect-error standalone executable has no TS declaration
import * as profiles from '../scripts/paseo-profile.mjs'
afterEach(() => vi.restoreAllMocks())

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paseo-binding-'))); roots.push(root)
  const cwd = join(root, 'work'), state = join(root, 'state'), log = join(root, 'calls.jsonl')
  await mkdir(cwd); await mkdir(state)
  await promisify(execFile)('git', ['init', '-q', cwd])
  const cli = join(root, 'fake-paseo')
  await writeFile(cli, `#!${process.execPath}\nconst fs=require('node:fs');
const args=process.argv.slice(2).slice(2).filter(x=>x!=='--json');
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args,parent:process.env.PASEO_AGENT_ID})+'\\n');
let result={};
if(args[0]==='workspace'&&args[1]==='ls') result=[{workspaceId:'existing',project:'Risk',cwd:${JSON.stringify(cwd)}}];
if(args[0]==='project') result=[{projectId:'risk',name:'Risk'}];
if(args[0]==='ls') { const f=${JSON.stringify(join(root, 'children.json'))}; result=fs.existsSync(f)?JSON.parse(fs.readFileSync(f)):[]; const label=args.indexOf('--label'); if(label>=0){const [key,value]=args[label+1].split('=');result=result.filter(a=>a.labels?.[key]===value);} }
if(args[0]==='run') result={agentId:'child',status:'running'};
if(args[0]==='inspect') { const sf=${JSON.stringify(join(root, 'agent-state.json'))}; result=fs.existsSync(sf)?JSON.parse(fs.readFileSync(sf)):{Cwd:${JSON.stringify(cwd)},Status:'idle',Archived:false}; }
if(args[0]==='send') result={status:'sent'};
if(args[0]==='wait') { result={status:'idle'}; const f=${JSON.stringify(join(root, 'children.json'))}; if(args[1]!=='child'&&fs.existsSync(f)){const rows=JSON.parse(fs.readFileSync(f));for(const a of rows)if(a.id===args[1])a.status='idle';fs.writeFileSync(f,JSON.stringify(rows));} }
console.log(args[0]==='logs'?'Assistant: verified':JSON.stringify(result));\n`, { mode: 0o755 })
  await writeFile(join(state, 'paseo.json'), JSON.stringify({ cli, home: root, projectId: 'risk', workRoot: cwd, provider: 'codex', mode: 'full-access', thinking: 'medium', env: { GIT_AUTHOR_NAME: 'bot' } }))
  const prompt = join(root, 'task.txt'); await writeFile(prompt, 'Read and report; no changes.')
  const run = (action: string, ...args: string[]) => command([action, '--state', state, '--ticket', 'ticket-a', ...args])
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { root, cwd, state, prompt, run, calls }
}
describe('Paseo CLI binding', () => {
  it('reuses an existing workspace, persists one agent, and deduplicates follow-up requests', async () => {
    const f = await fixture()
    const args = ['--directory', f.cwd, '--prompt-file', f.prompt]
    const first = await f.run('ensure', ...args)
    expect(first.binding.workspaceId).toBe('existing')
    expect(first.binding.agentId).toBe('child')
    expect((await f.run('ensure', ...args)).reused).toBe(true)
    await f.run('send', '--request', 'input-1', '--prompt-file', f.prompt, '--thinking', 'high')
    expect((await f.run('send', '--request', 'input-1', '--prompt-file', f.prompt)).duplicate).toBe(true)
    const calls = await f.calls()
    expect(calls.filter(c => c.args[0] === 'run')).toHaveLength(1)
    expect(calls.filter(c => c.args[0] === 'send')).toHaveLength(1)
    expect(calls.find(c => c.args[0] === 'run').args).toEqual(expect.arrayContaining(['--thinking', 'medium', '--mode', 'full-access']))
    expect(calls.filter(c => c.args[0] === 'agent')).toEqual([expect.objectContaining({ args: ['agent', 'update', 'child', '--thinking', 'high'] })])
    await f.run('send', '--request', 'input-2', '--prompt-file', f.prompt)
    expect((await f.calls()).filter(c => c.args[0] === 'agent')).toHaveLength(1) // Ordinary follow-ups retain the current effort.
    expect(calls.some(c => c.args[0] === 'workspace' && c.args[1] === 'create')).toBe(false)
    expect(calls.every(c => c.parent === undefined)).toBe(true)
    expect(calls.find(c => c.args[0] === 'run').args).toContain('GIT_AUTHOR_NAME=bot')
    await f.run('stop')
    expect((await f.calls()).some(c => c.args[0] === 'stop' && c.args[1] === 'child')).toBe(true)
    const waited = await f.run('wait', '--seconds', '1')
    expect(waited.result.status).toBe('idle')
    expect(waited.activity).toContain('Assistant: verified')
  })
  it('refuses directories outside the assigned root', async () => {
    const f = await fixture()
    await expect(f.run('ensure', '--directory', f.root, '--prompt-file', f.prompt)).rejects.toThrow('outside')
  })
  it('does not launch a duplicate after an uncertain creation outcome', async () => {
    const f = await fixture()
    await mkdir(join(f.state, 'paseo-bindings'))
    await writeFile(join(f.state, 'paseo-bindings', 'ticket-a.json'), JSON.stringify({ ticketId: 'ticket-a', home: f.root, projectId: 'risk', cwd: f.cwd, workspaceId: 'existing', label: 'probe', launchAttempted: 'earlier' }))
    await expect(f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)).rejects.toThrow('unknown')
    expect((await f.calls()).some(c => c.args[0] === 'run')).toBe(false)
  })
})

describe('Paseo role selection', () => {
  it('uses a live profile, includes role/task/boundaries and keeps an existing binding after profile changes', async () => {
    const f = await fixture()
    const profile = { id: 'entry', name: 'Orchestrator', provider: 'antigravity', model: 'model-a', mode: 'full-access', thinking: 'xhigh', options: { fast_mode: true }, notes: 'Coordinate the programmer and reviewer.' }
    const resolve = vi.spyOn(profiles, 'resolveProfile').mockResolvedValue(profile)
    const launch = vi.spyOn(profiles, 'launchProfileAgent').mockResolvedValue({ agentId: 'child', status: 'running' })
    const configPath = join(f.state, 'paseo.json')
    const config = JSON.parse(await readFile(configPath, 'utf8'))
    delete config.provider; delete config.mode; delete config.thinking
    await writeFile(configPath, JSON.stringify({ ...config, profile: 'entry', mcpUrl: 'http://localhost/mcp/agents' }))
    const first = await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    expect(first.binding.profile).toEqual(profile)
    expect(launch).toHaveBeenCalledOnce()
    const prompt = launch.mock.calls[0]![3] as string
    expect(prompt).toContain(profile.notes)
    expect(prompt).toContain('Read and report; no changes.')
    expect(prompt).toContain('Leave push, Issue/PR operations')
    expect(prompt).toContain('You may delegate')
    expect(prompt).toContain('do not silently switch')
    expect(launch.mock.calls[0]![0].env).toEqual({ GIT_AUTHOR_NAME: 'bot' })
    resolve.mockResolvedValue({ ...profile, model: 'model-b' })
    expect((await f.run('ensure')).reused).toBe(true)
    expect(resolve).toHaveBeenCalledOnce()
    await expect(f.run('send', '--request', '1', '--prompt-file', f.prompt, '--thinking', 'high')).rejects.toThrow('Profile controls')
    expect((await f.calls()).some(c => c.args[0] === 'run')).toBe(false)
  })
  it('does not start a fallback when the named profile cannot be resolved', async () => {
    const f = await fixture()
    const cfg = JSON.parse(await readFile(join(f.state, 'paseo.json'), 'utf8'))
    await writeFile(join(f.state, 'paseo.json'), JSON.stringify({ ...cfg, profile: 'missing', mcpUrl: 'http://localhost/mcp/agents' }))
    vi.spyOn(profiles, 'resolveProfile').mockRejectedValue(new Error('profile missing; no fallback'))
    await expect(f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)).rejects.toThrow('no fallback')
    expect((await f.calls()).some(c => c.args[0] === 'run')).toBe(false)
  })
})

it('waits for descendants and stops only the bound team', async () => {
  const f = await fixture()
  await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
  const path = join(f.state, 'paseo-bindings/ticket-a.json')
  const binding = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...binding, profile: { name: 'Orchestrator' } }))
  await writeFile(join(f.root, 'children.json'), JSON.stringify([
    { id: 'programmer', status: 'idle', labels: { 'paseo.parent-agent-id': 'child' } },
    { id: 'reviewer', status: 'running', labels: { 'paseo.parent-agent-id': 'programmer' } },
    { id: 'unrelated', status: 'running', labels: {} },
  ]))
  const result = await f.run('wait', '--seconds', '10')
  expect(result.result.status).toBe('idle')
  expect((await f.calls()).filter(c => c.args[0] === 'wait').map(c => c.args[1])).toEqual(['child', 'reviewer', 'child'])
  const stopped = await f.run('stop')
  expect(stopped.stoppedChildren).toEqual(['programmer', 'reviewer'])
  expect((await f.calls()).filter(c => c.args[0] === 'stop').map(c => c.args[1])).toEqual(['child', 'programmer', 'reviewer'])
})

describe('Paseo archive, observe, write barrier, and stateful SDK recovery', () => {
  it('keeps observe strictly read-only, rejects adopted/unknown/missing-mcpUrl/shared/terminal archives, and separates agentArchived from workspaceArchived', async () => {
    const f = await fixture()
    // Truly read-only observe: must NOT create paseo-bindings directory!
    const obs0 = await f.run('observe')
    expect(obs0.bound).toBe(false)
    await expect(readFile(join(f.state, 'paseo-bindings', 'ticket-a.json'))).rejects.toThrow()
    expect(await realpath(join(f.state, 'paseo-bindings')).then(() => true, () => false)).toBe(false)

    // Adopted workspace -> archive MUST refuse!
    await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    const obs1 = await f.run('observe')
    expect(obs1.bound).toBe(true)
    expect(obs1.ownership).toBe('adopted')
    await expect(f.run('archive')).rejects.toThrow('adopted')

    // Legacy binding without workspaceOwnership ('unknown') -> archive MUST refuse!
    const bindingFile = join(f.state, 'paseo-bindings', 'ticket-a.json')
    const saved = JSON.parse(await readFile(bindingFile, 'utf8'))
    const { workspaceOwnership: _drop, ...legacy } = saved
    await writeFile(bindingFile, JSON.stringify(legacy))
    await expect(f.run('archive')).rejects.toThrow('unknown')

    // Ownership = created, but NO mcpUrl -> archive MUST refuse (CLI cannot unarchive workspaces)!
    await writeFile(bindingFile, JSON.stringify({ ...saved, workspaceOwnership: 'created' }))
    await expect(f.run('archive')).rejects.toThrow('mcpUrl')

    // Enable mcpUrl now for reversible SDK archive/recovery tests
    const cfgPath = join(f.state, 'paseo.json')
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'))
    await writeFile(cfgPath, JSON.stringify({ ...cfg, mcpUrl: 'http://127.0.0.1:6767/mcp/agents' }))

    // Foreign agent sharing workspaceId OR operating inside a subdirectory of binding.cwd -> MUST refuse!
    await writeFile(join(f.root, 'children.json'), JSON.stringify([{ id: 'other-sub', status: 'running', cwd: join(f.cwd, 'subdir'), labels: {} }]))
    await expect(f.run('archive')).rejects.toThrow('shared Paseo workspace')
    await writeFile(join(f.root, 'children.json'), JSON.stringify([{ id: 'other-wks', status: 'running', workspaceId: 'existing', cwd: '/elsewhere', labels: {} }]))
    await expect(f.run('archive')).rejects.toThrow('shared Paseo workspace')
    await writeFile(join(f.root, 'children.json'), JSON.stringify([]))

    // Active terminal in workspace -> MUST refuse!
    const inspectSpy = vi.spyOn(profiles, 'inspectPaseoWorkspaceSdk').mockResolvedValueOnce({
      active: true, workspace: { id: 'existing' }, terminals: [{ id: 'term-1' }],
    })
    await expect(f.run('archive')).rejects.toThrow('active terminal')
    expect(inspectSpy).toHaveBeenCalledOnce()

    // `stop` on an already-archived single agent records ONLY agentArchived, NEVER workspaceArchived!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'closed', Archived: true }))
    const stopped = await f.run('stop')
    expect(stopped.agentArchived).toBe(true)
    const afterStop = JSON.parse(await readFile(bindingFile, 'utf8'))
    expect(afterStop.agentArchived).toBe(true)
    expect(afterStop.workspaceArchived).toBeUndefined()
  })

  it('enforces durable write barrier across archive->delete, blocks concurrent send/ensure, and verifies stateful workspace+agent recovery', async () => {
    const f = await fixture()
    const cfgPath = join(f.state, 'paseo.json')
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'))
    await writeFile(cfgPath, JSON.stringify({ ...cfg, mcpUrl: 'http://127.0.0.1:6767/mcp/agents' }))
    await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    const bindingFile = join(f.state, 'paseo-bindings', 'ticket-a.json')
    const saved = JSON.parse(await readFile(bindingFile, 'utf8'))
    await writeFile(bindingFile, JSON.stringify({ ...saved, workspaceOwnership: 'created' }))

    let workspaceActive = true
    const agentStatePath = join(f.root, 'agent-state.json')
    await writeFile(agentStatePath, JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: false }))

    vi.spyOn(profiles, 'inspectPaseoWorkspaceSdk').mockImplementation(async () => ({
      active: workspaceActive,
      workspace: workspaceActive ? { id: 'existing' } : null,
      terminals: [],
    }))
    const archSdk = vi.spyOn(profiles, 'archivePaseoWorkspaceSdk').mockImplementation(async () => {
      workspaceActive = false
      await writeFile(agentStatePath, JSON.stringify({ Cwd: f.cwd, Status: 'closed', Archived: true }))
      return { archived: true, alreadyArchived: false }
    })
    const recSdk = vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockImplementation(async () => {
      workspaceActive = true
      await writeFile(agentStatePath, JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: false }))
      return { workspaceRestored: true, workspaceActive: true, agentRefreshed: true }
    })

    // Archive with operation-id sets durable write barrier AND archives workspace + agent
    const arch = await f.run('archive', '--operation-id', 'op-reclaim-1')
    expect(arch.archived).toBe(true)
    expect(archSdk).toHaveBeenCalledOnce()

    // While write barrier is active, concurrent send OR ensure MUST be blocked immediately!
    await expect(f.run('send', '--request', 'race-1', '--prompt-file', f.prompt)).rejects.toThrow('write barrier')
    await expect(f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)).rejects.toThrow('write barrier')
    expect(recSdk).not.toHaveBeenCalled()

    // Directory deleted -> stop stays idempotent without ENOENT
    await rm(f.cwd, { recursive: true, force: true })
    const stopDeleted = await f.run('stop')
    expect(stopDeleted.directoryMissing).toBe(true)

    // Wrong operation-id cannot clear the barrier; matching operation-id releases it!
    const wrongRelease = await f.run('release-barrier', '--operation-id', 'other-op')
    expect(wrongRelease.released).toBe(false)
    const okRelease = await f.run('release-barrier', '--operation-id', 'op-reclaim-1')
    expect(okRelease.released).toBe(true)

    // Recreate directory -> send now triggers verified recovery and transitions agent back to idle!
    await mkdir(f.cwd, { recursive: true })
    const sent = await f.run('send', '--request', 'after-restore', '--prompt-file', f.prompt)
    expect(recSdk).toHaveBeenCalledOnce()
    expect(sent.binding.workspaceArchived).toBe(false)
    expect(sent.binding.agentArchived).toBe(false)
    expect(sent.binding.archived).toBe(false)
  })

  it('Round2 P0#3: blocks archive if binding exists while paseo.json is missing, and barriers unbound tickets against concurrent first ensure', async () => {
    const f = await fixture()
    // Case A: unbound ticket while paseo.json exists -> archive writes unboundBarrier stub that blocks concurrent first ensure!
    const archUnbound = await f.run('archive', '--operation-id', 'op-unbound-1')
    expect(archUnbound.barrierSet).toBe(true)
    expect(archUnbound.bound).toBe(false)
    await expect(f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)).rejects.toThrow('write barrier')
    // Mismatched operation-id via bridge MUST throw instead of silently ignoring mismatch!
    await expect(releasePaseoWriteBarrier(f.state, 'ticket-a', 'wrong-op')).rejects.toThrow('held by another operation')
    // Release matching operation-id unlinks stub cleanly, allowing ensure to succeed afterward!
    const rel = await f.run('release-barrier', '--operation-id', 'op-unbound-1')
    expect(rel.released).toBe(true)
    const ensured = await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    expect(ensured.binding.agentId).toBe('child')

    // Case B: existing binding + paseo.json removed -> archivePaseoWorkspace bridge MUST throw (fail closed)!
    await rm(join(f.state, 'paseo.json'))
    await expect(archivePaseoWorkspace(f.state, 'ticket-a', 'op-missing-cfg')).rejects.toThrow('paseo.json is missing')
  })

  it('Round3 P1#5: packaged scripts listed in package.json.files execute standalone observe cleanly without missing module errors', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8')) as { files: string[] }
    expect(pkg.files).toContain('scripts/paseo-agent.mjs')
    expect(pkg.files).toContain('scripts/paseo-profile.mjs')
    expect(pkg.files).toContain('scripts/paseo-workspace.mjs')

    const stage = await realpath(await mkdtemp(join(tmpdir(), 'paseo-pkg-smoke-')))
    roots.push(stage)
    await mkdir(join(stage, 'scripts'), { recursive: true })
    await mkdir(join(stage, 'empty-state'), { recursive: true })
    await symlink(join(process.cwd(), 'node_modules'), join(stage, 'node_modules'))
    for (const rel of pkg.files.filter(f => f.startsWith('scripts/paseo-'))) {
      await copyFile(join(process.cwd(), rel), join(stage, rel))
    }
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(stage, 'scripts/paseo-agent.mjs'), 'observe', '--state', join(stage, 'empty-state'), '--ticket', 'pkg-check',
    ])
    expect(JSON.parse(stdout)).toMatchObject({ bound: false, configured: false })
  })
})
