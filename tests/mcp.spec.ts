import { test, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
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
    expect(mcpTrigger(store.pending()[0]!).human).toBe(false)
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
    store.delivered(store.pending()[0]!.id)
    expect(store.pending()).toHaveLength(0)
    expect(store.page(value.conversationId).messages).toHaveLength(2)
    expect((await fetch(url)).status).toBe(401)
  } finally { await Promise.all(clients.map(c => c.close())); await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
}, 15000)

test('settings credentials validate token strength and unique identities', async () => {
  const { McpConfig } = await import('../src/sources/mcp.ts')
  const account = { id: 'client', token: 'a'.repeat(64), delegateTasks: true }
  expect(McpConfig.parse({ accounts: [account] }).accounts).toEqual([account])
  expect(McpConfig.parse({ accounts: [] }).accounts).toEqual([])
  expect(() => McpConfig.parse({ accounts: [{ ...account, token: 'short' }] })).toThrow()
  expect(() => McpConfig.parse({ accounts: [account, { ...account, token: 'b'.repeat(64) }] })).toThrow()
  expect(() => McpConfig.parse({ accounts: [account, { ...account, id: 'other' }] })).toThrow()
})
