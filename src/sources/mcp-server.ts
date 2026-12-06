import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { digest, McpStore } from './mcp-store.ts'
export const resourceUri = (id: string) => `superagent://conversations/${id}/messages`
export async function listenMcp(store: McpStore, options: { host: string; port: number; accounts: { id: string; token: string }[]; receive: () => Promise<void> }) {
  const recipients = new Map<string, StreamableHTTPServerTransport>()
  const rates = new Map<string, { at: number; count: number }>()
  const sessions = new Map<string, { owner: string; transport: StreamableHTTPServerTransport; server: McpServer; subscriptions: Set<string> }>()
  const authenticate = (value: string) => options.accounts.find(a => {
    const expected = Buffer.from(`Bearer ${a.token}`), actual = Buffer.from(value)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  })?.id
  const idFromUri = (owner: string, uri: string) => {
    const match = /^superagent:\/\/conversations\/([a-f0-9]{64})\/messages$/.exec(uri)
    if (!match) throw new Error('Invalid resource URI')
    store.authorize(owner, match[1]!); return match[1]!
  }
  const http = createServer(async (req, res) => {
    try {
      if (req.url !== '/mcp') { res.writeHead(404).end(); return }
      // This endpoint is for authenticated MCP clients, not ambient browser requests.
      if (req.headers.origin) { res.writeHead(403).end(); return }
      const owner = authenticate(req.headers.authorization ?? '')
      if (!owner) { res.writeHead(401).end(); return }
      const now = Date.now(), rate = rates.get(owner)
      if (!rate || now - rate.at > 60000) rates.set(owner, { at: now, count: 1 })
      else if (++rate.count > 120) { res.writeHead(429).end(); return }
      let body: unknown
      if (req.method === 'POST') {
        const chunks: Buffer[] = []; let size = 0
        for await (const chunk of req) { size += chunk.length; if (size > 131072) { res.writeHead(413).end(); return }; chunks.push(chunk) }
        body = JSON.parse(Buffer.concat(chunks).toString())
      }
      const sessionId = req.headers['mcp-session-id']
      if (sessionId) {
        const entry = sessions.get(String(sessionId))
        if (!entry || entry.owner !== owner) { res.writeHead(404).end(); return }
        await entry.transport.handleRequest(req, res, body); return
      }
      if (req.method !== 'POST') { res.writeHead(400).end(); return }
      if (sessions.size >= 100) { res.writeHead(429).end(); return }
    const ticketGuidance = 'Pass a ticketId from a Superagent reply (meta.ticket_id or history ticketId) only when the conversation makes clear that your message follows up that exact ticket. If unsure or starting a new topic, omit ticketId and let the Router decide.'
    const server = new McpServer({ name: 'dsh-superagent-channel', version: '1.0.0' }, {
      capabilities: { resources: { subscribe: true }, experimental: { 'claude/channel': {} } },
      instructions: 'Send requests with message_send. Asynchronous replies arrive as notifications/claude/channel on this authenticated connection. '
        + 'Use meta.conversation_id as conversationId for follow-ups. ' + ticketGuidance
        + ' Reuse clientMessageId only for identical retries. Do not automatically acknowledge replies.',
    })
      const subscriptions = new Set<string>()
      const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })
      server.registerTool('message_send', { description: 'Send a message to Superagent. Returns durable acceptance, not a completed task. Reuse clientMessageId on retries.', inputSchema: {
        conversationId: z.string().regex(/^[a-f0-9]{64}$/).optional(), clientMessageId: z.string().min(1).max(128), text: z.string().min(1).max(32768),
        ticketId: z.string().max(128).optional().describe(ticketGuidance),
      } }, async ({ conversationId, clientMessageId, text, ticketId }) => {
        const id = conversationId ?? store.open(owner, clientMessageId)
        store.authorize(owner, id)
        const recipient = recipients.get(id)
        if (recipient && recipient !== transport) throw new Error('Conversation belongs to another live MCP session')
        const messageId = digest(owner, id, clientMessageId)
        store.put({ id: messageId, conversationId: id, at: new Date().toISOString(), from: owner, bot: true, text, clientMessageId,
          ...(ticketId !== undefined && { requestedTicketId: ticketId }) }, true)
        recipients.set(id, transport)
        // Intake is retried by the source loop if it is temporarily unavailable.
        void options.receive().catch(() => {})
        return result({ conversationId: id, messageId, resourceUri: resourceUri(id), status: 'accepted' })
      })
      server.registerTool('read_messages', { description: 'Read durable conversation messages after a sequence cursor; paginate while hasMore.', inputSchema: {
        conversationId: z.string(), after: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(50),
      } }, async ({ conversationId, after, limit }) => { store.authorize(owner, conversationId); return result(store.page(conversationId, after, limit)) })
      server.registerResource('conversation_messages', new ResourceTemplate('superagent://conversations/{conversationId}/messages', { list: undefined }),
        { description: 'Conversation messages; use read_messages for subsequent pages.', mimeType: 'application/json' }, async uri => {
          const id = idFromUri(owner, uri.href)
          return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(store.page(id)) }] }
        })
      server.server.setRequestHandler(SubscribeRequestSchema, async ({ params }) => { idFromUri(owner, params.uri); subscriptions.add(params.uri); return {} })
      server.server.setRequestHandler(UnsubscribeRequestSchema, async ({ params }) => { subscriptions.delete(params.uri); return {} })
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: id => { sessions.set(id, { owner, transport, server, subscriptions }) } })
      await server.connect(transport)
      transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); for (const [id, target] of recipients) if (target === transport) recipients.delete(id) }
      await transport.handleRequest(req, res, body)
      if (!transport.sessionId) await server.close()
    } catch { if (!res.headersSent) res.writeHead(400).end('Invalid MCP request'); else res.end() }
  })
  await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(options.port, options.host, resolve) })
  return {
    address: http.address(),
    async notify(id: string, message?: { id: string; text: string; ticketId?: string; inReplyToMessageId?: string }) {
      const uri = resourceUri(id), recipient = recipients.get(id)
      const notifications = [...sessions.values()].filter(s => s.subscriptions.has(uri)).map(s => s.server.server.sendResourceUpdated({ uri }))
      if (message && recipient?.sessionId) {
        const session = sessions.get(recipient.sessionId)
        if (session) notifications.push(session.server.server.notification({ method: 'notifications/claude/channel', params: {
          content: message.text, meta: {
            conversation_id: id, message_id: message.id, resource_uri: uri,
            ...(message.ticketId && { ticket_id: message.ticketId }),
            ...(message.inReplyToMessageId && { in_reply_to_message_id: message.inReplyToMessageId }),
          },
        } }))
      }
      await Promise.allSettled(notifications)
    },
    async close() { await Promise.allSettled([...sessions.values()].map(s => s.server.close())); http.closeAllConnections(); await new Promise<void>((resolve, reject) => http.close(e => e ? reject(e) : resolve())) },
  }
}
