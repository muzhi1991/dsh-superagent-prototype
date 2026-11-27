/** WeCom consumes only delivered bot messages. No group-history or implicit conversation access. */
import type { Context } from '@deepseek-ai/cordis'
import { WSClient } from '@wecom/aibot-node-sdk'
import { readFile, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, type Trigger } from '../core/index.ts'
import { WecomHistory, WecomMessage, wecomText, readWecom } from './wecom-history.ts'
import { KV } from '../kv.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const WecomConfig = z.object({ credentialsFile: z.string().refine(s => !s || s.startsWith('/')).default(''), directMessages: z.boolean().default(true), chats: z.array(z.string()).default([]) }).strict()
export function wecomTrigger(input: unknown, botId: string, config: z.infer<typeof WecomConfig>): Trigger | undefined {
  const m = WecomMessage.parse(input)
  if (m.aibotid !== botId || m.from.userid === botId) return
  const direct = m.chattype === 'single', chat = direct ? m.from.userid : m.chatid
  if (!chat || (direct ? !config.directMessages : config.chats.length > 0 && !config.chats.includes(chat))) return
  const text = wecomText(m) || `[${m.msgtype} message; read the WeCom message resource for saved attachments]`
  const id = key('wecom', botId, m.msgid), thread = `${chat}:${m.msgid}`
  return { id, source: 'wecom', threads: [{ source: 'wecom', id: thread }], actor: { source: 'wecom', id: m.from.userid }, human: true,
    addressed: direct ? 'direct' : 'mention', at: new Date(m.create_time ? m.create_time * 1000 : Date.now()).toISOString(),
    text: text + (m.quote?.text?.content ? `\n\n[Quoted text supplied in this message; not independently retrieved history]\n${m.quote.text.content}` : ''),
    channel: { source: 'wecom', thread: `wecom:${thread}`, address: { chat, direct: String(direct) } },
    meta: { direct, chat, messageId: m.msgid, botId } }
}
export function wecomKind(send: NonNullable<SourceKind['channel']>['send']): SourceKind<z.infer<typeof WecomConfig>> {
  return {
    kind: 'wecom', title: { zh: '企业微信', en: 'WeCom' }, description: { zh: '只接收机器人实际收到的私聊和群内 @ 消息；保存已收到的聊天历史和附件。', en: 'Only bot-delivered direct messages and group mentions; retains delivered history and attachments.' },
    schema: WecomConfig, health: ['wecom'], fields: [
      { key: 'credentialsFile', type: 'text', label: { zh: '私有机器人凭据文件', en: 'Private bot credentials file' } },
      { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Receive direct messages' } },
    ],
    scope: ({ meta }, config) => (meta.direct === true ? config.directMessages : !config.chats.length || config.chats.includes(String(meta.chat))) ? { listened: true, observed: false, row: meta.direct === true ? 'direct' : 'group' } : { listened: false, reason: 'chat_not_allowed' },
    policy: { schema: z.object({ allowed: z.array(z.object({ id: z.string(), name: z.string().optional() })).default([]) }),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '可交办任务的成员', en: 'Allowed senders' }, columns: [{ key: 'id', type: 'text', label: { zh: '成员标识', en: 'Member identity' } }, { key: 'name', type: 'text', optional: true, label: { zh: '姓名', en: 'Name' } }] }],
      explicit: { zh: '白名单成员发给机器人的消息交给 Router 判断，不保证创建任务。', en: 'Messages from allowed people are routed, not automatically accepted.' },
      rows: () => ['direct','group'].map(id => ({ id, label: id, note: { zh: '仅实际收到的消息', en: 'Delivered messages only' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } })),
    },
    channel: { send, allowed: (address, config) => address.direct === 'true' ? config.directMessages : !config.chats.length || config.chats.includes(address.chat ?? ''),
      link: () => ({ url: '', label: { zh: '企业微信', en: 'WeCom' } }) },
    threadContext: { messageId: t => t.id, read: async (commands, trigger, part, cursor) => {
      const body = readWecom(commands.deployment.stateDir, trigger, `wecom/${trigger.id}/${part}${cursor ? `/${cursor}` : ''}`)
      return { messages: body.messages, body, status: body.status,
        next: 'next_resource' in body ? body.next_resource?.split('/').at(-1) : undefined }
    } },
  }
}
export const name = 'dsh-superagent-wecom'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  let client: WSClient | undefined, source: SourceContext, history: WecomHistory | undefined, activeBot = ''
  const kind = wecomKind(async (_host, message) => {
    if (!client?.isConnected) throw new Error('WeCom is disconnected')
    if (Buffer.byteLength(message.text, 'utf8') > 20480) throw new Error('WeCom reply exceeds 20480 bytes')
    const botId = activeBot
    if (!source.state.get(KV.wecom.sent(message.id))) {
      await client.sendMessage(message.channel.address.chat!, { msgtype: 'markdown', markdown: { content: message.text } })
      source.state.set(KV.wecom.sent(message.id), true)
    }
    const now = new Date().toISOString()
    history?.put({ id: `out:${message.id}`, botId, chat: message.channel.address.chat!,
      direct: message.channel.address.direct === 'true', from: botId, at: now, receivedAt: now,
      timeSource: 'receipt', text: message.text, bot: true, attachments: [] })
    return 'sent'
  })
  ctx.effect(() => ctx.orchestrator.sources.register(kind))
  source = sourceContext(ctx.orchestrator, kind)
  ctx.effect(() => {
    const controller = new AbortController(); let current = '', chain = Promise.resolve()
    const run = async () => {
      await source.ready
      history = new WecomHistory(source.deployment.stateDir)
      while (!controller.signal.aborted) {
        const config = source.config<z.infer<typeof WecomConfig>>('wecom')
        const signature = config ? JSON.stringify(config) : ''
        if (signature !== current) {
          client?.disconnect(); client = undefined; current = ''
          if (config?.credentialsFile) {
            try {
              if ((await stat(config.credentialsFile)).mode & 0o077) throw new Error('WeCom credentials must have mode 0600')
              const account = z.object({ botId: z.string(), secret: z.string() }).parse(JSON.parse(await readFile(config.credentialsFile, 'utf8')))
              activeBot = account.botId
              client = new WSClient({ ...account, maxReconnectAttempts: -1, logger: { debug() {}, info() {}, warn() {}, error() {} } })
              client.on('authenticated', () => source.report('wecom', { state: 'ready', detail: 'Connected; only bot-delivered messages are visible' }))
              client.on('error', () => source.report('wecom', { state: 'error', detail: 'WeCom connection error; reconnecting' }))
              client.on('disconnected', () => source.report('wecom', { state: 'error', detail: 'WeCom disconnected' }))
              const connection = client
              client.on('message', frame => {
                // Start persistence/download immediately: WeCom attachment URLs expire in five minutes.
                const archived = history!.receive(frame.body, account.botId, (url, aeskey) => connection.downloadFile(url, aeskey))
                  .then(() => undefined, () => new Error('Cannot archive delivered message'))
                chain = chain.then(async () => {
                  const latest = source.config<z.infer<typeof WecomConfig>>('wecom')
                  const error = await archived
                  if (error) throw error
                  if (controller.signal.aborted || !latest) return
                  const trigger = wecomTrigger(frame.body, account.botId, latest)
                  if (trigger) await source.receive(trigger)
                }).catch(() => source.report('wecom', { state: 'error', detail: 'A delivered message could not be recorded' }))
              })
              client.connect(); current = signature
            } catch { source.report('wecom', { state: 'error', detail: 'Cannot initialize WeCom; check private credentials file' }) }
          } else source.report('wecom', { state: 'paused', detail: 'Disabled' })
        }
        await delay(3000, undefined, { signal: controller.signal }).catch(() => {})
      }
    }
    const running = run()
    return async () => { controller.abort(); client?.disconnect(); await running; await chain; history?.close() }
  })
}
