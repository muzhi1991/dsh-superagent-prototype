import { test, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { classifySender, SettingsSchema } from '../src/policy.ts'
import { McpStore, mcpTrigger } from '../src/sources/mcp-store.ts'
import { listenMcp } from '../src/sources/mcp-server.ts'
test('MCP HTTP send, isolated resources, subscription, deduplication and restart persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-mcp-'))
  let store = new McpStore(dir)
  const accounts = [{ id: 'a', token: 'a'.repeat(32) }, { id: 'b', token: 'b'.repeat(32) }]
  const server = await listenMcp(store, { host: '127.0.0.1', port: 0, accounts, receive: async () => {} })
  const url = new URL(`http://127.0.0.1:${(server.address as { port: number }).port}/mcp`)
  const clients: Client[] = []
  try {
    const connect = async (token: string) => {
      const c = new Client({ name: 'test', version: '1' }); clients.push(c)
      await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return c
    }
    const a = await connect(accounts[0]!.token), b = await connect(accounts[1]!.token)
    const sent = await a.callTool({ name: 'message_send', arguments: { clientMessageId: 'first', text: 'hello' } })
    const value = JSON.parse((sent.content as { text: string }[])[0]!.text)
    await a.callTool({ name: 'message_send', arguments: { clientMessageId: 'first', text: 'hello' } })
    expect(store.page(value.conversationId).messages).toHaveLength(1)
    const settings = SettingsSchema.parse({ policy: { sources: { mcp: { allowed: [{ id: 'a' }], bots: [{ id: 'a' }] } } } })
    const intake = classifySender(settings, mcpTrigger(store.pending()[0]!))
    expect(intake).toMatchObject({ actor: { id: 'a' }, human: true })
    expect((await a.callTool({ name: 'message_send', arguments: { clientMessageId: 'first', text: 'changed' } })).isError).toBe(true)
    expect((await b.callTool({ name: 'read_messages', arguments: { conversationId: value.conversationId } })).isError).toBe(true)
    await expect(b.subscribeResource({ uri: value.resourceUri })).rejects.toThrow()
    const notification = new Promise<void>(resolve => a.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { resolve() }))
    await a.subscribeResource({ uri: value.resourceUri })
    store.put({ id: 'out:1', conversationId: value.conversationId, from: 'superagent', bot: true, text: 'reply', at: new Date().toISOString() })
    await server.notify(value.conversationId)
    await notification
    const read = await a.readResource({ uri: value.resourceUri })
    expect(JSON.parse(String('text' in read.contents[0]! ? read.contents[0].text : '')).messages).toHaveLength(2)
    expect(store.page(value.conversationId, 0, 1).hasMore).toBe(true)
    const cursor = store.page(value.conversationId, 0, 1).nextCursor
    expect(store.page(value.conversationId, cursor).messages[0]!.text).toBe('reply')
    store.close(); store = new McpStore(dir)
    expect(store.pending()).toHaveLength(1)
    store.delivered(intake.id, intake.human)
    expect(store.page(value.conversationId).messages.map(m => m.bot)).toEqual([false, true])
    expect(store.pending()).toHaveLength(0)
    expect(store.page(value.conversationId).messages).toHaveLength(2)
    expect((await fetch(url)).status).toBe(401)
  } finally { await Promise.all(clients.map(c => c.close())); await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
}, 15000)

test('settings credentials validate token strength and unique identities', async () => {
  const { McpConfig } = await import('../src/sources/mcp.ts')
  const account = { id: 'client', token: 'a'.repeat(64) }
  expect(McpConfig.parse({ accounts: [account] }).accounts).toEqual([account])
  for (const delegateTasks of [false, true]) {
    expect(McpConfig.parse({ accounts: [{ ...account, delegateTasks }] }).accounts).toEqual([account])
  }
  expect(McpConfig.parse({ accounts: [] }).accounts).toEqual([])
  expect(() => McpConfig.parse({ accounts: [{ ...account, token: 'short' }] })).toThrow()
  expect(() => McpConfig.parse({ accounts: [account, { ...account, token: 'b'.repeat(64) }] })).toThrow()
  expect(() => McpConfig.parse({ accounts: [account, { ...account, id: 'other' }] })).toThrow()
})

test('Claude channel replies use standalone SSE and stay with the originating session, in reverse order', async () => {
  const { z } = await import('zod')
  const dir = mkdtempSync(join(tmpdir(), 'channel-routing-')), store = new McpStore(dir)
  const token = 'c'.repeat(32)
  const server = await listenMcp(store, { host: '127.0.0.1', port: 0, accounts: [{ id: 'shared', token }, { id: 'outsider', token: 'd'.repeat(32) }], receive: async () => {} })
  const url = new URL(`http://127.0.0.1:${(server.address as { port: number }).port}/mcp`)
  const clients: Client[] = [], transports: StreamableHTTPClientTransport[] = []
  const channel = z.object({ method: z.literal('notifications/claude/channel'), params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }) })
  const received: string[][] = [[], []]
  try {
    for (let i = 0; i < 2; i++) {
      const c = new Client({ name: `agent-${i}`, version: '1' })
      c.setNotificationHandler(channel, n => { received[i]!.push(n.params.content) })
      const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } })
      clients.push(c); transports.push(transport); await c.connect(transport)
      expect(c.getServerCapabilities()?.experimental?.['claude/channel']).toEqual({})
      expect((await c.listTools()).tools.map(t => t.name)).toContain('message_send')
    }
    const send = async (index: number, args: object) => {
      const response = await clients[index]!.callTool({ name: 'message_send', arguments: args as Record<string, unknown> })
      return response
    }
    const a = JSON.parse(((await send(0, { clientMessageId: 'A', text: 'A' })).content as { text: string }[])[0]!.text)
    const b = JSON.parse(((await send(1, { clientMessageId: 'B', text: 'B' })).content as { text: string }[])[0]!.text)
    // Tool POSTs have completed. No resources/subscribe call is made: delivery uses the independent GET stream.
    await server.notify(b.conversationId, { id: 'reply-b', text: 'B completed first' })
    await server.notify(a.conversationId, { id: 'reply-a', text: 'A completed second' })
    await expect.poll(() => received).toEqual([['A completed second'], ['B completed first']])
    expect((await send(1, { conversationId: a.conversationId, clientMessageId: 'steal', text: 'steal' })).isError).toBe(true)
    const denied = await fetch(url, { headers: { authorization: `Bearer ${'d'.repeat(32)}`, 'mcp-session-id': transports[0]!.sessionId!, accept: 'text/event-stream' } })
    expect(denied.status).toBe(404)
    await transports[0]!.terminateSession(); await clients[0]!.close()
    await server.notify(a.conversationId, { id: 'offline', text: 'must not reach B' })
    expect(received[1]).toEqual(['B completed first'])
  } finally { await Promise.all(clients.map(c => c.close())); await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
}, 15000)
