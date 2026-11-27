/** Read-only v17 Actions resources. Mutation remains a separately authorized Worker operation. */
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'

const Run = z.object({
  id: z.number(), index_in_repo: z.number(), title: z.string(), workflow_id: z.string(),
  commit_sha: z.string(), status: z.string(), html_url: z.string(),
  started: z.string().optional(), stopped: z.string().optional(), trigger_event: z.string().optional(),
})
export async function readForgejoActions(commands: Commands, resource: string): Promise<unknown> {
  const path = resource.replace(/^github\//, '')
  const url = new URL(path, 'https://scope.invalid/')
  if (!/^\/actions\/(runs(?:\/[1-9]\d*(?:\/jobs|\/artifacts)?)?|jobs\/[1-9]\d*(?:\/logs)?)$/.test(url.pathname)) {
    throw new Error('Use forgejo/actions/runs, runs/<id>[/jobs|/artifacts], or jobs/<id>[/logs]')
  }
  const logs = url.pathname.endsWith('/logs')
  const allowed = logs ? ['attempt', 'step', 'q', 'qi', 'format'] : url.pathname === '/actions/runs'
    ? ['page', 'limit', 'head_sha', 'ref', 'workflow_id', 'event', 'status', 'run_number'] : []
  for (const key of url.searchParams.keys()) if (!allowed.includes(key)) throw new Error(`Unsupported Actions parameter: ${key}`)
  if (url.pathname === '/actions/runs') {
    if (!url.searchParams.has('page')) url.searchParams.set('page', '1')
    if (!url.searchParams.has('limit')) url.searchParams.set('limit', '20')
  }
  if (url.hash) throw new Error('Actions resources do not accept fragments')
  if (logs) {
    if (url.searchParams.has('format') && !['text', 'ndjson'].includes(url.searchParams.get('format')!)) throw new Error('Log format must be text or ndjson')
    // Commands.raw API is JSON-oriented; this endpoint explicitly serves text.
    return { content: await commands.forgejoText(`${url.pathname.slice(1)}${url.search}`),
      format: url.searchParams.get('format') ?? 'text' }
  }
  const value = JSON.parse(await commands.api(`${url.pathname.slice(1)}${url.search}`))
  if (url.pathname === '/actions/runs') {
    const result = z.object({ workflow_runs: z.array(Run), total_count: z.number() }).parse(value)
    const page = Number(url.searchParams.get('page')), limit = Number(url.searchParams.get('limit'))
    if (result.workflow_runs.length && page * limit < result.total_count) {
      url.searchParams.set('page', String(page + 1))
      return { ...result, next_resource: `forgejo${url.pathname}${url.search}` }
    }
    return result
  }
  if (/^\/actions\/runs\/\d+$/.test(url.pathname)) return Run.parse(value)
  return value
}
