/** Durable MCP conversations; transport sessions are ephemeral. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Trigger } from '../core/index.ts'
export interface Message {
  id: string; conversationId: string; sequence: number; at: string; from: string; bot: boolean; text: string; clientMessageId?: string
  ticketId?: string; inReplyToMessageId?: string
}
type StoredMessage = Message & { requestedTicketId?: string }
export const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
/** Owns durable conversations, ordered messages and the retryable intake queue. */
export class McpStore {
  readonly db: DatabaseSync
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true }); this.db = new DatabaseSync(join(dir, 'mcp-messages.sqlite'))
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,conversation TEXT NOT NULL,body TEXT NOT NULL,pending INTEGER NOT NULL DEFAULT 0);`)
  }
  close() { this.db.close() }
  authorize(owner: string, id: string) {
    if (this.db.prepare('SELECT owner FROM conversations WHERE id=?').get(id)?.owner !== owner) throw new Error('Unknown conversation')
  }
  open(owner: string, clientKey: string) {
    const id = digest(owner, clientKey)
    this.db.prepare('INSERT OR IGNORE INTO conversations VALUES (?,?)').run(id, owner)
    return id
  }
  put(message: Omit<StoredMessage, 'sequence'>, pending = false): Omit<StoredMessage, 'sequence'> {
    const existing = this.db.prepare('SELECT body FROM messages WHERE id=?').get(message.id)
    if (existing) {
      const old = JSON.parse(String(existing.body)) as StoredMessage
      if (old.text !== message.text || old.conversationId !== message.conversationId || old.from !== message.from
        || old.requestedTicketId !== message.requestedTicketId) throw new Error('Message ID conflict')
      return old
    }
    this.db.prepare('INSERT INTO messages(id,conversation,body,pending) VALUES (?,?,?,?)').run(message.id, message.conversationId, JSON.stringify(message), Number(pending))
    return message
  }
  hasMessage(conversationId: string, id: string) {
    return !!this.db.prepare('SELECT 1 FROM messages WHERE conversation=? AND id=?').get(conversationId, id)
  }
  page(id: string, after = 0, limit = 50) {
    const rows = this.db.prepare("SELECT seq,json_remove(body,'$.delegated','$.requestedTicketId') AS body FROM messages WHERE conversation=? AND seq>? ORDER BY seq LIMIT ?").all(id, after, limit + 1)
    const messages = rows.slice(0, limit).map(r => ({ ...JSON.parse(String(r.body)), sequence: Number(r.seq) }) as Message)
    return { messages, nextCursor: messages.at(-1)?.sequence ?? after, hasMore: rows.length > limit }
  }
  pending(): StoredMessage[] { return this.db.prepare('SELECT seq,body FROM messages WHERE pending=1 ORDER BY seq').all().map(r => ({ ...JSON.parse(String(r.body)), sequence: Number(r.seq) })) }
  delivered(id: string, human: boolean) {
    this.db.prepare("UPDATE messages SET pending=0,body=json_set(json_remove(body,'$.delegated'),'$.bot',json(?)) WHERE id=?")
      .run(human ? 'false' : 'true', id)
  }
}
export function mcpTrigger(m: StoredMessage): Trigger {
  return { id: m.id, source: 'mcp', threads: [{ source: 'mcp', id: m.conversationId }], actor: { source: 'mcp', id: m.from }, human: !m.bot, replyable: true,
    routing: { mode: 'explicit', ...(m.requestedTicketId && { ticketId: m.requestedTicketId }) },
    addressed: 'direct', at: m.at, text: m.text, meta: { conversationId: m.conversationId },
    channel: { source: 'mcp', thread: `mcp:${m.conversationId}`, address: { conversation: m.conversationId } } }
}
