import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { archivePaseoWorkspace, hasActivePaseoBinding, releasePaseoWriteBarrier } from '../src/executor/paseo.ts'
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
if(args[0]==='workspace'&&args[1]==='ls') { if(fs.existsSync(${JSON.stringify(join(root, 'daemon-down.flag'))})){console.error('daemon unreachable');process.exit(1);} result=fs.existsSync(${JSON.stringify(join(root, 'ws-empty.flag'))})?[]:[{workspaceId:'existing',project:'Risk',cwd:${JSON.stringify(cwd)}}]; }
if(args[0]==='project') result=[{projectId:'risk',name:'Risk'}];
if(args[0]==='ls') { if(fs.existsSync(${JSON.stringify(join(root, 'daemon-down.flag'))})){console.error('daemon unreachable');process.exit(1);} const flip=${JSON.stringify(join(root, 'ls-flip-running.json'))}; if(fs.existsSync(flip)){const st=JSON.parse(fs.readFileSync(flip,'utf8')); st.count=(st.count||0)+1; fs.writeFileSync(flip,JSON.stringify(st)); result=st.count>=2?[{id:st.agentId,status:'running',labels:{}}]:[];} else { const f=${JSON.stringify(join(root, 'children.json'))}; result=fs.existsSync(f)?JSON.parse(fs.readFileSync(f)):[]; } const label=args.indexOf('--label'); if(label>=0){const [key,value]=args[label+1].split('=');result=result.filter(a=>a.labels?.[key]===value);} }
if(args[0]==='run') result={agentId:fs.existsSync(${JSON.stringify(join(root, 'next-agent.txt'))})?fs.readFileSync(${JSON.stringify(join(root, 'next-agent.txt'))},'utf8').trim():'child',status:'running'};
if(args[0]==='inspect') { const sf=${JSON.stringify(join(root, 'agent-state.json'))}; if(fs.existsSync(sf)){const parsed=JSON.parse(fs.readFileSync(sf));if(parsed.error){console.error(parsed.error);process.exit(1);}result=parsed;}else result={Cwd:${JSON.stringify(cwd)},Status:'idle',Archived:false}; }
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
    await writeFile(configPath, JSON.stringify({ ...config, ownsDelivery: true, profile: 'entry', mcpUrl: 'http://localhost/mcp/agents' }))
    const first = await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    expect(first.binding.profile).toEqual(profile)
    expect(launch).toHaveBeenCalledOnce()
    const prompt = launch.mock.calls[0]![3] as string
    expect(prompt).toContain(profile.notes)
    expect(prompt).toContain('Read and report; no changes.')
    expect(prompt).toContain('remote CI through its terminal result')
    expect(prompt).toContain('Do not merge')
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

  it('Phase 2: reset-binding refuses healthy/running/unreachable states, rotates creationGeneration+label when missing, preserves requests, and spawns successor with continuation note', async () => {
    const f = await fixture()
    const bindingFile = join(f.state, 'paseo-bindings', 'ticket-a.json')
    await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    const initial = JSON.parse(await readFile(bindingFile, 'utf8'))
    await writeFile(bindingFile, JSON.stringify({
      ...initial,
      workspaceOwnership: 'created',
      requests: {
        'req-done': { status: 'sent' },
        'req-unknown': 'dispatching; inspect history before any retry',
      },
    }))

    // 1. Healthy idle agent -> MUST refuse reset!
    await expect(f.run('reset-binding')).rejects.toThrow('healthy and idle')

    // 2. Running agent -> MUST refuse reset!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'running', Archived: false }))
    await expect(f.run('reset-binding')).rejects.toThrow('running')

    // 3. Daemon unreachable -> observe does NOT mark agentMissing, and reset-binding MUST refuse!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ error: 'agent not found' }))
    await writeFile(join(f.root, 'daemon-down.flag'), '1')
    const obsDown = await f.run('observe')
    expect(obsDown.agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('unreachable')
    await rm(join(f.root, 'daemon-down.flag'))

    // 3b. Transient inspect timeout (even while daemon workspace ls works!) MUST NOT mark agentMissing or allow reset!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ error: 'ETIMEDOUT: inspect timed out' }))
    const obsTimeout = await f.run('observe')
    expect(obsTimeout.agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('transient')

    // 3c. Missing parent agentId, NO profile set, yet a running child agent exists -> MUST refuse observe & reset!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ error: 'agent not found' }))
    await writeFile(join(f.root, 'children.json'), JSON.stringify([
      { id: 'orphan-child', status: 'running', labels: { 'paseo.parent-agent-id': 'child' } },
    ]))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('child agent orphan-child')

    // 3d. Missing old agentId, yet another agent still holds the old superagent-binding label -> MUST refuse!
    await writeFile(join(f.root, 'children.json'), JSON.stringify([
      { id: 'other-holder', status: 'idle', labels: { 'superagent-binding': 'superagent-ticket-a' } },
    ]))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('still holds binding label')

    // 3e. P1 #2: Idle parent with cwdMismatch AND a running child -> BOTH observe AND reset-binding MUST refuse identically!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.root, Status: 'idle', Archived: false }))
    await writeFile(join(f.root, 'children.json'), JSON.stringify([
      { id: 'cwd-mismatch-child', status: 'running', labels: { 'paseo.parent-agent-id': 'child' } },
    ]))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('child agent cwd-mismatch-child')

    // 3f. Round 4 P1 #2: Root agent was `idle` on `inspect` (with cwdMismatch), then fresher global list shows SAME root ID is now `running` -> MUST refuse!
    await writeFile(join(f.root, 'children.json'), JSON.stringify([
      { id: 'child', status: 'running', labels: { 'superagent-binding': 'superagent-ticket-a' } },
    ]))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('while bound agent child is running')
    await writeFile(join(f.root, 'children.json'), JSON.stringify([]))
    // Once the root is not running and no running child exists, observe AND reset-binding agree on eligibility.
    expect((await f.run('observe')).agentMissing).toBe(true)
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ error: 'agent not found' }))

    // 4. Write barrier active -> MUST refuse reset!
    const withBarrier = JSON.parse(await readFile(bindingFile, 'utf8'))
    await writeFile(bindingFile, JSON.stringify({ ...withBarrier, writeBarrier: { operationId: 'reclaim-1', setAt: new Date().toISOString() } }))
    await expect(f.run('reset-binding')).rejects.toThrow('write barrier')
    await writeFile(bindingFile, JSON.stringify(withBarrier))

    // 5. Daemon alive + agent permanently missing -> observe sets agentMissing + uncertainRequests, reset succeeds!
    const obsMissing = await f.run('observe')
    expect(obsMissing.agentMissing).toBe(true)
    expect(obsMissing.uncertainRequests).toEqual(['req-unknown'])

    const reset = await f.run('reset-binding')
    expect(reset.reset).toBe(true)
    expect(reset.reason).toBe('agent_missing')
    expect(reset.creationGeneration).toBe(1)
    expect(reset.label).toBe('superagent-ticket-a-g1')
    expect(reset.reusedWorkspace).toBe(true)
    expect(reset.uncertainRequests).toEqual(['req-unknown'])

    // 5b. Shutdown stop between reset-binding and first successor ensure MUST NOT mark binding cancelled!
    expect(hasActivePaseoBinding(f.state, 'ticket-a')).toBe(false)
    const stoppedBeforeLaunch = await f.run('stop')
    expect(stoppedBeforeLaunch.awaitingSuccessor).toBe(true)
    const rotated = JSON.parse(await readFile(bindingFile, 'utf8'))
    expect(rotated.cancelled).toBeUndefined()
    expect(rotated.agentId).toBeUndefined()
    expect(rotated.baseLabel).toBe('superagent-ticket-a')
    expect(rotated.creationGeneration).toBe(1)
    expect(rotated.previousBindings).toHaveLength(1)
    expect(rotated.previousBindings[0]).toMatchObject({ agentId: 'child', label: 'superagent-ticket-a', reason: 'agent_missing' })
    // Deduplication request history is preserved intact (never resent!)
    expect(rotated.requests).toEqual({
      'req-done': { status: 'sent' },
      'req-unknown': 'dispatching; inspect history before any retry',
    })

    // 6. Next `ensure` launches successor agent under `-g1` label with continuation note in delegationPrompt!
    await rm(join(f.root, 'agent-state.json'))
    await writeFile(join(f.root, 'next-agent.txt'), 'successor-1')
    const ensured = await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    expect(ensured.binding.agentId).toBe('successor-1')
    const runCalls = (await f.calls()).filter(c => c.args[0] === 'run')
    expect(runCalls).toHaveLength(2)
    expect(runCalls[1].args).toContain('superagent-binding=superagent-ticket-a-g1')
    expect(runCalls[1].args.at(-1)).toContain('successor Paseo agent generation 1')
  })

  it('Phase 2 Round 3 P1 #3 + #4: persists unrecoverable_state across real check/SDK failures and supports reset -> reclaim -> restore -> ensure', async () => {
    const f = await fixture()
    const configPath = join(f.state, 'paseo.json')
    const cfg = JSON.parse(await readFile(configPath, 'utf8'))
    await writeFile(configPath, JSON.stringify({ ...cfg, mcpUrl: 'http://127.0.0.1:41999/mcp/agents' }))
    const bindingFile = join(f.state, 'paseo-bindings', 'ticket-a.json')

    await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    const initial = JSON.parse(await readFile(bindingFile, 'utf8'))
    await writeFile(bindingFile, JSON.stringify({
      ...initial,
      workspaceOwnership: 'created',
      workspaceArchived: true,
      agentArchived: true,
      archived: true,
    }))
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: true }))
    vi.spyOn(profiles, 'inspectPaseoWorkspaceSdk').mockResolvedValue({ active: false, workspace: null, terminals: [] })

    // 1. Transient SDK failure during `send` MUST NOT persist unrecoverable_state or unlock reset!
    vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockRejectedValueOnce(new Error('Paseo connect timed out after 500ms'))
    await expect(f.run('send', '--request', 'req-transient', '--prompt-file', f.prompt)).rejects.toThrow('timed out')
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).recoveryFailedKind).toBeUndefined()
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('still exists in Paseo')

    // 2. Round 4 P1 #3: Paseo 0.18.2 `unavailable` reason classification & live recoverability re-check!
    expect(profiles.isPermanentWorkspaceRecoveryFailure({ kind: 'unavailable', reason: 'workspace_not_found' })).toBe(true)
    expect(profiles.isPermanentWorkspaceRecoveryFailure({ kind: 'unavailable', reason: 'project_not_found' })).toBe(true)
    expect(profiles.isPermanentWorkspaceRecoveryFailure({ kind: 'unavailable', reason: 'workspace_not_archived' })).toBe(false)
    expect(profiles.isPermanentWorkspaceRecoveryFailure({ kind: 'unavailable', reason: 'workspace_directory_missing' })).toBe(false)
    expect(profiles.isPermanentWorkspaceRecoveryFailure({ kind: 'unavailable', reason: 'project_directory_missing' })).toBe(false)
    expect(profiles.isPermanentWorkspaceRecoveryFailure({ kind: 'recoverable' })).toBe(false)

    // Temporary unavailable reason (`project_directory_missing`) throws normal Error -> MUST NOT persist `unrecoverable_state`!
    vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockRejectedValueOnce(
      new Error('Paseo workspace existing is not recoverable (kind=unavailable, reason=project_directory_missing)'),
    )
    await expect(f.run('send', '--request', 'req-temp-unavail', '--prompt-file', f.prompt)).rejects.toThrow('project_directory_missing')
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).recoveryFailedKind).toBeUndefined()
    expect((await f.run('observe')).agentMissing).toBeUndefined()

    // Permanent unavailable reason (`workspace_not_found`) persists `unrecoverable_state` + `target: 'workspace'`
    vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockRejectedValueOnce(
      new profiles.PaseoUnrecoverableStateError('Paseo workspace existing is not recoverable (kind=unavailable, reason=workspace_not_found)', 'workspace_not_found'),
    )
    await expect(f.run('send', '--request', 'req-unavail', '--prompt-file', f.prompt)).rejects.toThrow('not recoverable')
    const afterPermUnavail = JSON.parse(await readFile(bindingFile, 'utf8'))
    expect(afterPermUnavail.recoveryFailedKind).toBe('unrecoverable_state')
    expect(afterPermUnavail.recoveryFailedTarget).toBe('workspace')

    // Round 5 P1 #3: Missing `mcpUrl` MUST NEVER bypass workspace-recovery live verification;
    // AND when `workspace ls` already reports the workspace active, reset MUST be refused even without `mcpUrl`!
    const cfgWithoutMcp = { ...cfg }
    delete cfgWithoutMcp.mcpUrl
    await writeFile(configPath, JSON.stringify(cfgWithoutMcp))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('active again')

    await writeFile(join(f.root, 'ws-empty.flag'), '1')
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('without mcpUrl')

    // Restore mcpUrl and active workspace list; now test live recoverability re-check with SDK!
    await writeFile(configPath, JSON.stringify({ ...cfg, mcpUrl: 'http://127.0.0.1:41999/mcp/agents' }))
    // Even WITH mcpUrl, if `workspace ls` reports `existing` active -> immediately refuses!
    await rm(join(f.root, 'ws-empty.flag'))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('active again')

    // Hide `existing` from active `workspace ls` (simulating archived workspace) so SDK `inspectWorkspaceRecoverySdk` runs:
    await writeFile(join(f.root, 'ws-empty.flag'), '1')
    const recoveryInspectSpy = vi.spyOn(profiles, 'inspectWorkspaceRecoverySdk')
    recoveryInspectSpy.mockResolvedValue({ active: false, recovery: { kind: 'recoverable', workspaceId: 'existing', workspaceName: 'x', action: 'unarchive', branch: null } })
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('recoverable')

    recoveryInspectSpy.mockResolvedValue({ active: false, recovery: { kind: 'unavailable', workspaceId: 'existing', reason: 'project_directory_missing', message: 'mount offline' } })
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('temporarily unavailable')

    // Only when live check STILL confirms a permanent reason (`workspace_not_found`) does observe unlock reset!
    recoveryInspectSpy.mockResolvedValue({ active: false, recovery: { kind: 'unavailable', workspaceId: 'existing', reason: 'workspace_not_found', message: 'gone' } })
    expect((await f.run('observe')).agentMissing).toBe(true)
    await rm(join(f.root, 'ws-empty.flag'))

    // Round 5 P1 #4: Explicit Paseo daemon `lacks persistence` error from `refreshAgent` persists `target: 'agent'`,
    // while generic refresh errors / timeouts remain retryable and NEVER persist `unrecoverable_state`!
    expect(profiles.isPermanentAgentRefreshFailure(new Error('Agent ag_1 cannot be refreshed because it lacks persistence'))).toBe(true)
    expect(profiles.isPermanentAgentRefreshFailure(new Error('Paseo refreshAgent timed out after 500ms'))).toBe(false)
    expect(profiles.isPermanentAgentRefreshFailure(new Error('Provider temporarily unavailable'))).toBe(false)

    const resetBeforePersist = JSON.parse(await readFile(bindingFile, 'utf8'))
    delete resetBeforePersist.recoveryFailed
    delete resetBeforePersist.recoveryFailedKind
    delete resetBeforePersist.recoveryFailedTarget
    await writeFile(bindingFile, JSON.stringify(resetBeforePersist))
    vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockRejectedValueOnce(new Error('Provider temporarily unavailable'))
    await expect(f.run('send', '--request', 'req-retryable-refresh', '--prompt-file', f.prompt)).rejects.toThrow('Provider temporarily unavailable')
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).recoveryFailedKind).toBeUndefined()

    // Round 6 P1 #4: Reproduce Paseo 0.18.2's exact sequence: `refreshAgent` clears `Archived: false` (leaving `Status: 'idle'`)
    // BEFORE throwing `lacks persistence`! Observe & reset-binding MUST still recognize `agent_lacks_persistence` and unlock reset!
    vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockImplementationOnce(async () => {
      await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: false }))
      throw new profiles.PaseoUnrecoverableStateError('Agent child cannot be refreshed because it lacks persistence', 'agent_lacks_persistence', 'agent')
    })
    await expect(f.run('send', '--request', 'req-lacks-persist', '--prompt-file', f.prompt)).rejects.toThrow('lacks persistence')
    const afterLacksPersist = JSON.parse(await readFile(bindingFile, 'utf8'))
    expect(afterLacksPersist.recoveryFailedKind).toBe('unrecoverable_state')
    expect(afterLacksPersist.recoveryFailedTarget).toBe('agent')
    expect(afterLacksPersist.recoveryFailedReason).toBe('agent_lacks_persistence')
    // Even though live `inspect` now sees `Archived: false, Status: 'idle'`, `observe` MUST mark `agentMissing: true`!
    expect((await f.run('observe')).agentMissing).toBe(true)
    // Contrast: removing `recoveryFailedReason` on an unarchived `idle` agent MUST revert to refusing as healthy idle!
    await writeFile(bindingFile, JSON.stringify({ ...afterLacksPersist, recoveryFailedReason: undefined }))
    expect((await f.run('observe')).agentMissing).toBeUndefined()
    await expect(f.run('reset-binding')).rejects.toThrow('healthy and idle')
    // Restore archived state before testing the `check` contract below
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: true }))

    // Reset recoveryFailedKind and test real `check` contract: SDK returns workspaceActive=true,
    // yet live `inspect` STILL reports Archived: true -> MUST reach unrecoverable_state branch (`target: 'agent'`) and unlock reset!
    const resetBeforeCheck = JSON.parse(await readFile(bindingFile, 'utf8'))
    delete resetBeforeCheck.recoveryFailed
    delete resetBeforeCheck.recoveryFailedKind
    delete resetBeforeCheck.recoveryFailedTarget
    await writeFile(bindingFile, JSON.stringify(resetBeforeCheck))
    vi.spyOn(profiles, 'recoverPaseoBindingSdk').mockResolvedValueOnce({ workspaceRestored: true, workspaceActive: true, agentRefreshed: true })
    await expect(f.run('send', '--request', 'req-still-archived', '--prompt-file', f.prompt)).rejects.toThrow('could not be unarchived/reloaded')
    const afterAgentUnrec = JSON.parse(await readFile(bindingFile, 'utf8'))
    expect(afterAgentUnrec.recoveryFailedKind).toBe('unrecoverable_state')
    expect(afterAgentUnrec.recoveryFailedTarget).toBe('agent')
    expect((await f.run('observe')).agentMissing).toBe(true)

    // 3. Operator resets binding (keeping owned active workspace `existing`) -> gen 1 awaiting successor
    const reset = await f.run('reset-binding')
    expect(reset.reset).toBe(true)
    expect(reset.reason).toBe('recovery_failed')
    expect(reset.reusedWorkspace).toBe(true)
    expect(reset.creationGeneration).toBe(1)

    // 4. P1 #4: Before successor launches, ended ticket is reclaimed (`archive`) and later restored (`release-barrier`)!
    vi.spyOn(profiles, 'inspectPaseoWorkspaceSdk').mockResolvedValue({ active: true, workspace: { id: 'existing' }, terminals: [] })
    vi.spyOn(profiles, 'archivePaseoWorkspaceSdk').mockResolvedValue({ archived: true, alreadyArchived: false })
    const archived = await f.run('archive', '--operation-id', 'op-reclaim-after-reset')
    expect(archived.archived).toBe(true)
    const afterArchive = JSON.parse(await readFile(bindingFile, 'utf8'))
    expect(afterArchive.workspaceArchived).toBe(true)
    expect(afterArchive.cancelled).toBeUndefined()
    expect(afterArchive.agentId).toBeUndefined()

    const released = await f.run('release-barrier', '--operation-id', 'op-reclaim-after-reset')
    expect(released.released).toBe(true)

    // 5. Next `ensure` MUST unarchive the kept workspace via SDK and launch generation-1 successor ONCE!
    const recoverSpy = vi.spyOn(profiles, 'recoverPaseoBindingSdk')
    recoverSpy.mockClear()
    recoverSpy.mockResolvedValueOnce({
      workspaceRestored: true,
      workspaceActive: true,
      agentRefreshed: false,
    })
    await rm(join(f.root, 'agent-state.json'))
    await writeFile(join(f.root, 'next-agent.txt'), 'successor-after-reclaim')
    const ensured = await f.run('ensure', '--directory', f.cwd, '--prompt-file', f.prompt)
    expect(recoverSpy).toHaveBeenCalledOnce()
    expect(ensured.binding.agentId).toBe('successor-after-reclaim')
    expect(ensured.binding.workspaceId).toBe('existing')
    expect(ensured.binding.workspaceArchived).toBe(false)
    expect(ensured.binding.archived).toBe(false)
    const runCalls = (await f.calls()).filter(c => c.args[0] === 'run')
    expect(runCalls).toHaveLength(2)
    expect(runCalls[1].args).toContain('superagent-binding=superagent-ticket-a-g1')
    expect(runCalls[1].args).toContain('--workspace')
    expect(runCalls[1].args).toContain('existing')

    // 6. Round 4 P1 #4: `archive --refuse-running true` (auto-reclaim) refuses running root OR running child WITHOUT calling `stop`,
    //    setting `writeBarrier`, or archiving; manual `archive` (without `--refuse-running`) preserves stop+archive semantics.
    const archiveSdkSpy = vi.spyOn(profiles, 'archivePaseoWorkspaceSdk')
    archiveSdkSpy.mockClear()
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'running', Archived: false }))
    const callsBeforeRefuse = (await f.calls()).length
    await expect(f.run('archive', '--operation-id', 'op-auto-running-root', '--refuse-running', 'true')).rejects.toThrow('Refusing auto-reclaim archive')
    const callsAfterRoot = (await f.calls()).slice(callsBeforeRefuse)
    expect(callsAfterRoot.some(c => c.args[0] === 'stop')).toBe(false)
    expect(archiveSdkSpy).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).writeBarrier).toBeUndefined()

    // Idle root + running child -> ALSO refuses under `--refuse-running true` without calling `stop`!
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: false }))
    await writeFile(join(f.root, 'children.json'), JSON.stringify([
      { id: 'auto-child', status: 'running', labels: { 'paseo.parent-agent-id': 'successor-after-reclaim' } },
    ]))
    const callsBeforeChild = (await f.calls()).length
    await expect(f.run('archive', '--operation-id', 'op-auto-running-child', '--refuse-running', 'true')).rejects.toThrow('child Paseo agent auto-child')
    const callsAfterChild = (await f.calls()).slice(callsBeforeChild)
    expect(callsAfterChild.some(c => c.args[0] === 'stop')).toBe(false)
    expect(archiveSdkSpy).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).writeBarrier).toBeUndefined()

    // Round 5 P1 #5: Root agent is `idle` during initial `ls` & both `check()`s, then post-barrier `ls` reports
    // the root agent itself is `running` -> MUST refuse with ZERO archive SDK calls & ZERO stop calls, and barrier releases cleanly!
    await writeFile(join(f.root, 'children.json'), JSON.stringify([]))
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'idle', Archived: false }))
    await writeFile(join(f.root, 'ls-flip-running.json'), JSON.stringify({ agentId: 'successor-after-reclaim', count: 0 }))
    const callsBeforePostBarrier = (await f.calls()).length
    await expect(f.run('archive', '--operation-id', 'op-post-barrier-root', '--refuse-running', 'true')).rejects.toThrow(
      'Refusing auto-reclaim archive while bound Paseo agent successor-after-reclaim is running',
    )
    const callsAfterPostBarrier = (await f.calls()).slice(callsBeforePostBarrier)
    expect(callsAfterPostBarrier.some(c => c.args[0] === 'stop')).toBe(false)
    expect(archiveSdkSpy).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).writeBarrier?.operationId).toBe('op-post-barrier-root')
    expect((await f.run('release-barrier', '--operation-id', 'op-post-barrier-root')).released).toBe(true)
    expect(JSON.parse(await readFile(bindingFile, 'utf8')).writeBarrier).toBeUndefined()
    await rm(join(f.root, 'ls-flip-running.json'))

    // Manual archive (no `--refuse-running`) on a running root STILL stops and archives as before.
    await writeFile(join(f.root, 'children.json'), JSON.stringify([]))
    await writeFile(join(f.root, 'agent-state.json'), JSON.stringify({ Cwd: f.cwd, Status: 'running', Archived: false }))
    const callsBeforeManual = (await f.calls()).length
    const manualArchive = await f.run('archive', '--operation-id', 'op-manual-running-root')
    expect(manualArchive.archived).toBe(true)
    const callsAfterManual = (await f.calls()).slice(callsBeforeManual)
    expect(callsAfterManual.some(c => c.args[0] === 'stop' && c.args[1] === 'successor-after-reclaim')).toBe(true)
    expect(archiveSdkSpy).toHaveBeenCalledOnce()
  })
})
