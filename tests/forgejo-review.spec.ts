import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Commands } from '../src/infra/commands.ts'
import type { Deployment } from '../src/deployment.ts'
import { readGithub, pullChecks, ciSummary, githubThreadContext } from '../src/sources/github-read.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'
import { asForgejo } from '../src/sources/forgejo.ts'

afterEach(() => vi.unstubAllGlobals())
const comment = (id: number, review = 10, overrides = {}) => ({ id, user: { login: 'alice' }, body: `comment ${id}`,
  created_at: '2026-11-13T00:00:00Z', html_url: `https://forge.example/a/b/pulls/1#issuecomment-${id}`,
  pull_request_review_id: review, path: 'a.ts', position: 3, original_position: 0, extra_lines_count: 0,
  commit_id: 'abc', resolver: null, ...overrides })
async function withApi(handler: (url: URL) => unknown, run: (commands: Commands) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'forge-review-')), file = join(dir, 'credentials.json')
  try {
    await writeFile(file, JSON.stringify({ url: 'https://forge.example', login: 'bot', token: 'x'.repeat(40) }), { mode: 0o600 })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(handler(new URL(url)))))
    await run(new Commands(() => ({ repository: 'a/b', forgejo: { credentialsFile: file } } as Deployment), {}, new AbortController().signal))
  } finally { await rm(dir, { recursive: true, force: true }) }
}
it('reads every reply across review pages, keeps separate reviews and old/new sides apart, and exposes the same context to assessments', async () => {
  const replies = Array.from({ length: 51 }, (_, i) => comment(i + 1))
  await withApi(url => {
    if (url.pathname.endsWith('/reviews')) return url.searchParams.get('page') === '2'
      ? [{ id: 11 }] : [{ id: 10 }, ...Array.from({ length: 49 }, (_, i) => ({ id: 100 + i }))]
    if (url.pathname.endsWith('/10/comments')) return [...replies, comment(60, 10, { position: 0, original_position: 3 }), comment(61, 10, { path: 'b.ts' })]
    if (url.pathname.endsWith('/11/comments')) return [comment(70, 11)]
    return []
  }, async commands => {
    const result = await readGithub(commands, 'github/pulls/1/thread/51') as { messages: { id: string; reply_to?: string }[] }
    expect(result.messages).toHaveLength(51)
    expect(result.messages[50]).toMatchObject({ id: '51', reply_to: '1' })
    const all = await readGithub(commands, 'github/pulls/1/threads') as { comments_count: number; threads: unknown[] }
    expect(all.comments_count).toBe(54); expect(all.threads).toHaveLength(4)
    const trigger = asForgejo(commentTrigger(comment(51), { number: 1, isPr: true }, 'inline', 'bot'))
    const context = await githubThreadContext.read(commands, trigger, 'thread', undefined, {})
    expect(context.messages).toHaveLength(51)
    expect(context.messages[50]?.reply_to).toBe(comment(1).html_url)
    await expect(readGithub(commands, 'github/pulls/1/thread/999')).rejects.toThrow('No review comment')
  })
})
it('groups multi-line conversations by display line and preserves resolution and side metadata', async () => {
  await withApi(url => url.pathname.endsWith('/reviews') ? [{ id: 10 }] : [
    comment(1, 10, { position: 3, extra_lines_count: 2, resolver: { login: 'bob' } }),
    comment(2, 10, { position: 5 }),
    comment(3, 10, { position: 0, original_position: 3, extra_lines_count: 2 }),
    comment(4, 10, { position: 0, original_position: 5 }),
  ], async commands => {
    const result = await readGithub(commands, 'github/pulls/1/thread/2') as { messages: unknown[] }
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]).toMatchObject({ side: 'new', line: 3, extra_lines_count: 2, resolver: { login: 'bob' } })
    const old = await readGithub(commands, 'github/pulls/1/thread/4') as { messages: unknown[] }
    expect(old.messages).toHaveLength(2)
    expect(old.messages[0]).toMatchObject({ side: 'old', line: 3 })
  })
})
it('fails on malformed comments instead of claiming an incomplete thread is complete', async () => {
  await withApi(url => url.pathname.endsWith('/reviews') ? [{ id: 10 }] : [comment(1), { id: 2 }], async commands => {
    await expect(readGithub(commands, 'github/pulls/1/thread/1')).rejects.toThrow()
  })
})
it('normalizes actual Forgejo status fields and does not report an empty CI list as passed', async () => {
  await withApi(() => ({ state: 'failure', statuses: [{ context: 'build', status: 'failure' }] }), async commands => {
    const result = await pullChecks(commands, 'abc')
    expect(result.statuses).toEqual([{ context: 'build', state: 'failure' }])
    expect(ciSummary(result, 'PR', 'checks')).toContain('CI failed 1/1')
    expect(ciSummary({ head: 'abc', checks: [], statuses: [] }, 'PR', 'checks')).toContain('no reported checks')
  })
})
it('reads Actions without embedding event payloads, returns pagination and supports plain text logs', async () => {
  await withApi(() => ({ total_count: 2, workflow_runs: [{ id: 300, index_in_repo: 300, title: 'build', workflow_id: 'ci.yml',
    commit_sha: 'abc', status: 'success', html_url: 'https://forge.example/run', event_payload: 'huge internal payload' }] }), async commands => {
    const result = await readGithub(commands, 'github/actions/runs?page=1&limit=1') as any
    expect(result.workflow_runs[0].event_payload).toBeUndefined()
    expect(result.next_resource).toBe('forgejo/actions/runs?page=2&limit=1')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('step succeeded\n')))
    expect(await readGithub(commands, 'github/actions/jobs/300/logs?step=1')).toEqual({ content: 'step succeeded\n', format: 'text' })
    await expect(readGithub(commands, 'github/actions/runs/300/rerun')).rejects.toThrow()
    await expect(readGithub(commands, 'github/actions/jobs/300/logs?token=bad')).rejects.toThrow()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })))
    await expect(readGithub(commands, 'github/actions/jobs/300/logs')).rejects.toMatchObject({ code: 404 })
  })
})
