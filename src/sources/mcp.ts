import type { Context } from '@deepseek-ai/cordis'
import { readFile, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { sourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { McpStore, mcpTrigger } from './mcp-store.ts'
import { listenMcp } from './mcp-server.ts'
export const McpConfig = z.object({ host: z.string().default('127.0.0.1'), port: z.number().int().min(1024).max(65535).default(3084), credentialsFile: z.string().refine(s => !s || s.startsWith('/')).default('') }).strict()
export const name = 'dsh-superagent-mcp'
export const inject = ['orchestrator']
export function apply(ctx: Context) {
  let store: McpStore | undefined, listener: Awaited<ReturnType<typeof listenMcp>> | undefined
  const kind: SourceKind<z.infer<typeof McpConfig>> = {
    kind: 'mcp', title: { zh: 'MCP 消息渠道', en: 'MCP messaging' }, description: { zh: '通用消息接收、回复读取与资源订阅。外部消息不授予人工确认权限。', en: 'Messages, durable replies and resource subscriptions. External agents cannot grant human approval.' },
    policy: { schema: z.object({ allowed: z.array(z.object({ id: z.string() })).default([]), bots: z.array(z.object({ id: z.string() })).default([]) }),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '受信任任务代理', en: 'Trusted task delegates' }, columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Identity' } }] },
        { key: 'bots', type: 'rows', label: { zh: '允许的外部 Agent', en: 'Allowed external agents' }, columns: [{ key: 'id', type: 'text', label: { zh: '凭据主体 ID', en: 'Credential principal ID' } }] }],
      explicit: { zh: '外部 Agent 消息按现有机器人策略受理，不能批准人工操作。', en: 'External messages follow bot admission policy, never human approval.' } },
    schema: McpConfig, health: ['mcp'], fields: [
      { key: 'host', type: 'text', label: { zh: '监听地址', en: 'Listen address' } },
      { key: 'port', type: 'number', min: 1024, max: 65535, label: { zh: '端口', en: 'Port' } },
      { key: 'credentialsFile', type: 'text', label: { zh: '私有凭据文件', en: 'Private credentials file' } },
    ],
    channel: { link: () => ({ url: '', label: { zh: 'MCP', en: 'MCP' } }), send: async (_host, m) => {
      if (!store) throw new Error('MCP storage unavailable')
      const id = m.channel.address.conversation!
      store.put({ id: `out:${m.id}`, conversationId: id, at: new Date().toISOString(), from: 'superagent', bot: true, text: m.text })
      await listener?.notify(id); return 'sent'
    } },
    threadContext: { messageId: t => t.id, read: async (_commands, trigger, _part, cursor) => {
      if (!store) throw new Error('MCP storage unavailable')
      const page = store.page(String(trigger.meta.conversationId), cursor ? Number(cursor) : 0, 50)
      return { messages: page.messages.map(m => ({ id: m.id, from: m.from, at: m.at, text: m.text, bot: true as const })), body: page,
        ...(page.hasMore ? { next: String(page.nextCursor) } : {}) }
    } },
  }
  ctx.effect(() => ctx.orchestrator.sources.register(kind))
  const source = sourceContext(ctx.orchestrator, kind)
  ctx.effect(() => {
    const abort = new AbortController(); let signature = '', chain = Promise.resolve()
    const drain = () => { chain = chain.catch(() => {}).then(async () => {
      if (!source.config('mcp') || !source.configured()) return
      for (const message of store?.pending() ?? []) { await source.receive(mcpTrigger(message)); store!.delivered(message.id) }
    }); return chain }
    const run = async () => {
      await source.ready; store = new McpStore(source.deployment.stateDir)
      while (!abort.signal.aborted) {
        const config = source.config<z.infer<typeof McpConfig>>('mcp')
        const next = JSON.stringify(config ?? null)
        try {
          if (next !== signature) {
            await listener?.close(); listener = undefined
            if (config?.credentialsFile) {
              if ((await stat(config.credentialsFile)).mode & 0o077) throw new Error('Credentials file must be private')
              const accounts = z.array(z.object({ id: z.string().min(1), token: z.string().min(32), delegateTasks: z.boolean().default(false) }).strict()).min(1).parse(JSON.parse(await readFile(config.credentialsFile, 'utf8')))
              if (new Set(accounts.map(a => a.id)).size !== accounts.length || new Set(accounts.map(a => a.token)).size !== accounts.length) throw new Error('Duplicate account')
              listener = await listenMcp(store, { ...config, accounts, receive: drain })
            }
            signature = next
          }
          await drain()
          source.report('mcp', { state: listener ? 'ready' : 'paused', detail: listener ? 'MCP connected; durable resource subscriptions available' : 'Configure and enable MCP credentials' })
        } catch { source.report('mcp', { state: 'error', detail: 'MCP failed; check private credentials, listen address and intake' }) }
        await delay(2000, undefined, { signal: abort.signal }).catch(() => {})
      }
    }
    const running = run()
    return async () => { abort.abort(); await running; await listener?.close(); listener = undefined; await chain.catch(() => {}); store?.close(); store = undefined }
  })
}
