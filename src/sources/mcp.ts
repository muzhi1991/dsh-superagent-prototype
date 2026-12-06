import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { sourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { McpStore, mcpTrigger } from './mcp-store.ts'
import { listenMcp } from './mcp-server.ts'
const McpAccount = z.object({
  id: z.string().trim().min(1).max(128),
  token: z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/),
  delegateTasks: z.boolean().optional(), // Read and discard the retired option from existing credentials.
}).strict().transform(({ id, token }) => ({ id, token }))
export const McpAccounts = z.array(McpAccount).max(100).refine(a => new Set(a.map(x => x.id)).size === a.length && new Set(a.map(x => x.token)).size === a.length, 'Account IDs and tokens must be unique')
export const McpConfig = z.object({ host: z.string().default('127.0.0.1'), port: z.number().int().min(1024).max(65535).default(3084), accounts: McpAccounts.default([]), credentialsFile: z.string().optional() }).strict()
export const name = 'dsh-superagent-mcp'
export const inject = ['orchestrator']
export function apply(ctx: Context) {
  let store: McpStore | undefined, listener: Awaited<ReturnType<typeof listenMcp>> | undefined
  const kind: SourceKind<z.infer<typeof McpConfig>> = {
    kind: 'mcp', title: { zh: 'MCP 消息渠道', en: 'MCP messaging' }, description: { zh: '接收 MCP 客户端的消息，支持回复读取与订阅。', en: 'Receive MCP messages and let clients read and subscribe to replies.' },
    policy: { schema: z.object({ allowed: z.array(z.object({ id: z.string() })).default([]), bots: z.array(z.object({ id: z.string() })).default([]) }),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '代表我发消息的客户端', en: 'Clients acting on my behalf' }, columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Identity' } }] },
        { key: 'bots', type: 'rows', label: { zh: '允许的外部 Agent', en: 'Allowed external agents' }, columns: [{ key: 'id', type: 'text', label: { zh: '凭据主体 ID', en: 'Credential principal ID' } }] }],
      explicit: { zh: '名单中的客户端按人工输入处理，可交办任务和回应人工确认。身份 ID 区分大小写。', en: 'Allowlisted client IDs are case-sensitive. Their messages can assign work and answer requests for human confirmation.' } },
    schema: McpConfig, health: ['mcp'], fields: [
      { key: 'host', type: 'text', label: { zh: '监听地址', en: 'Listen address' } },
      { key: 'port', type: 'number', min: 1024, max: 65535, label: { zh: '端口', en: 'Port' } },
      { key: 'accounts', type: 'credentials', label: { zh: '客户端凭据', en: 'Client credentials' } },
    ],
    channel: { link: () => ({ url: '', label: { zh: 'MCP', en: 'MCP' } }), send: async (_host, m) => {
      if (!store) throw new Error('MCP storage unavailable')
      const id = m.channel.address.conversation!
      const message = store.put({ id: `out:${m.id}`, conversationId: id, at: new Date().toISOString(), from: 'superagent', bot: true, text: m.text,
        ...(m.ticketId && { ticketId: m.ticketId }),
        ...(m.triggerId && store.hasMessage(id, m.triggerId) && { inReplyToMessageId: m.triggerId }) })
      await listener?.notify(id, message); return 'sent'
    } },
    threadContext: { messageId: t => t.id, read: async (_commands, trigger, _part, cursor) => {
      if (!store) throw new Error('MCP storage unavailable')
      const page = store.page(String(trigger.meta.conversationId), cursor ? Number(cursor) : 0, 50)
      return { messages: page.messages.map(m => ({ id: m.id, from: m.from, at: m.at, text: m.text, ...m.bot ? { bot: true as const } : {} })), body: page,
        ...(page.hasMore ? { next: String(page.nextCursor) } : {}) }
    } },
  }
  ctx.effect(() => ctx.orchestrator.sources.register(kind))
  const source = sourceContext(ctx.orchestrator, kind)
  ctx.effect(() => {
    const abort = new AbortController(); let signature = '', chain = Promise.resolve()
    const drain = () => { chain = chain.catch(() => {}).then(async () => {
      if (!source.config('mcp') || !source.configured()) return
      for (const message of store?.pending() ?? []) {
        await source.receive(mcpTrigger(message))
        // A retry after a crash must keep the classification recorded at first intake.
        store!.delivered(message.id, source.triggers.get(message.id)?.human === true)
      }
    }); return chain }
    const run = async () => {
      await source.ready; store = new McpStore(source.deployment.stateDir)
      while (!abort.signal.aborted) {
        const config = source.config<z.infer<typeof McpConfig>>('mcp')
        const next = JSON.stringify(config ?? null)
        try {
          if (next !== signature) {
            await listener?.close(); listener = undefined
            if (config?.accounts.length) {
              listener = await listenMcp(store, { ...config, accounts: config.accounts, receive: drain })
            }
            signature = next
          }
          await drain()
          source.report('mcp', { state: listener ? 'ready' : 'paused', detail: listener ? 'MCP connected; durable resource subscriptions available' : 'Add a client token in MCP settings' })
        } catch { source.report('mcp', { state: 'error', detail: 'MCP failed; check client tokens, listen address and intake' }) }
        await delay(2000, undefined, { signal: abort.signal }).catch(() => {})
      }
    }
    const running = run()
    return async () => { abort.abort(); await running; await listener?.close(); listener = undefined; await chain.catch(() => {}); store?.close(); store = undefined }
  })
}
