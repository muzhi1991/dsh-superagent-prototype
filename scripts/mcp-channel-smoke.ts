/** Isolated transport integration fixture using the production MCP server, not the live Router. */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { McpStore } from '../src/sources/mcp-store.ts'
import { listenMcp } from '../src/sources/mcp-server.ts'
const dir = resolve(process.env.MCP_TEST_DIR ?? '.artifacts/mcp-channel-test')
mkdirSync(dir, { recursive: true, mode: 0o700 })
const credentials = join(dir, 'credentials.json')
if (!existsSync(credentials)) writeFileSync(credentials, JSON.stringify([{ id: 'integration', token: randomBytes(48).toString('base64url') }]), { mode: 0o600 })
const accounts = JSON.parse(readFileSync(credentials, 'utf8'))
const store = new McpStore(dir), scheduled = new Set<string>(), timers = new Set<ReturnType<typeof setTimeout>>()
const server = await listenMcp(store, { host: '127.0.0.1', port: Number(process.env.MCP_TEST_PORT ?? 3085), accounts, receive: async () => {
  for (const m of store.pending()) {
    if (scheduled.has(m.id)) continue
    scheduled.add(m.id)
    const timer = setTimeout(async () => {
      const reply = { id: `out:${m.id}`, text: `[isolated DSH channel fixture] ${m.text}` }
      store.put({ ...reply, conversationId: m.conversationId, from: 'superagent', bot: true, at: new Date().toISOString() })
      store.delivered(m.id, false)
      await server.notify(m.conversationId, reply)
      timers.delete(timer)
    }, m.text.startsWith('slow:') ? 5000 : 500)
    timers.add(timer)
  }
} })
console.log(JSON.stringify({ url: 'http://127.0.0.1:3085/mcp', credentials, mode: 'production transport with deterministic asynchronous reply fixture; no Router/LLM invocation' }))
let closing = false
async function close() { if (closing) return; closing = true; for (const timer of timers) clearTimeout(timer); await server.close(); store.close() }
process.on('SIGINT', () => { void close() }); process.on('SIGTERM', () => { void close() })
