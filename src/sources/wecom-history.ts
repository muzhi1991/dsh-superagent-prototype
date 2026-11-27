/** Durable archive of messages actually delivered to this bot, independent of task admission. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { key, type Trigger } from '../core/index.ts'

const media = z.object({ url: z.string(), aeskey: z.string().optional() })
const content = { text: z.object({ content: z.string() }).optional(), voice: z.object({ content: z.string() }).optional(),
  image: media.optional(), file: media.optional(), video: media.optional(),
  mixed: z.object({ msg_item: z.array(z.object({ msgtype: z.string(), text: z.object({ content: z.string() }).optional(), image: media.optional() })) }).optional() }
export const WecomMessage = z.object({ msgid: z.string().min(1), aibotid: z.string().min(1), chattype: z.enum(['single', 'group']),
  chatid: z.string().optional(), from: z.object({ userid: z.string().min(1) }), create_time: z.number().optional(), msgtype: z.string(),
  ...content, quote: z.object(content).optional() })
type Message = z.infer<typeof WecomMessage>
export const wecomText = (m: Pick<Message, 'text' | 'voice' | 'mixed'>): string => m.text?.content ?? m.voice?.content ?? m.mixed?.msg_item.flatMap(i => i.text?.content ?? []).join('\n') ?? ''
export interface Attachment { type: string; quoted?: true; name?: string; path?: string; bytes?: number; status: 'pending' | 'saved' | 'failed' }
export interface ArchivedMessage { id: string; botId: string; chat: string; direct: boolean; from: string; at: string; receivedAt: string;
  timeSource: 'platform' | 'receipt' | 'retained' | 'unknown'; importedAt?: string; text: string; bot?: true; attachments: Attachment[]; quote?: string }
/** Owns one profile-local SQLite connection; readers open briefly and the listener retains its connection. */
export class WecomHistory {
  readonly db: DatabaseSync
  readonly directory: string
  constructor(stateDir: string) {
    this.directory = join(stateDir, 'wecom-history')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    chmodSync(this.directory, 0o700)
    const path = join(this.directory, 'messages.sqlite')
    this.db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        scope TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_scope ON messages(scope, at, seq);`)
  }
  close(): void { this.db.close() }
  put(message: ArchivedMessage): void {
    this.db.prepare('INSERT OR IGNORE INTO messages(id,scope,at,body) VALUES (?,?,?,?)')
      .run(message.id, JSON.stringify([message.botId, message.direct, message.chat]), message.at, JSON.stringify(message))
  }
  get(id: string): ArchivedMessage | undefined {
    const row = this.db.prepare('SELECT body FROM messages WHERE id=?').get(id)
    return row ? JSON.parse(String(row.body)) as ArchivedMessage : undefined
  }
  /** Cursor is a sequence number validated inside the anchor's own conversation. */
  page(id: string, cursor?: string): { messages: ArchivedMessage[]; next?: string } {
    const anchor = this.db.prepare('SELECT scope FROM messages WHERE id=?').get(id)
    if (!anchor) return { messages: [] }
    let before: { at: string; seq: number } | undefined
    if (cursor) {
      if (!/^[1-9]\d*$/.test(cursor)) throw new Error('Invalid WeCom cursor')
      const row = this.db.prepare('SELECT at,seq FROM messages WHERE scope=? AND seq=?').get(anchor.scope!, cursor)
      if (!row) throw new Error('Cursor does not belong to this conversation')
      before = { at: String(row.at), seq: Number(row.seq) }
    }
    const rows = before
      ? this.db.prepare('SELECT seq,body FROM messages WHERE scope=? AND (at<? OR (at=? AND seq<?)) ORDER BY at DESC,seq DESC LIMIT 21').all(anchor.scope!, before.at, before.at, before.seq)
      : this.db.prepare('SELECT seq,body FROM messages WHERE scope=? ORDER BY at DESC,seq DESC LIMIT 21').all(anchor.scope!)
    return { messages: rows.slice(0, 20).reverse().map(r => JSON.parse(String(r.body)) as ArchivedMessage),
      ...(rows.length > 20 ? { next: String(rows[19]!.seq) } : {}) }
  }
  async receive(input: unknown, botId: string, download: (url: string, aeskey?: string) => Promise<{ buffer: Buffer; filename?: string }>): Promise<void> {
    const m = WecomMessage.parse(input)
    if (m.aibotid !== botId) return
    const direct = m.chattype === 'single', chat = direct ? m.from.userid : m.chatid
    if (!chat) return
    const id = key('wecom', botId, m.msgid), receivedAt = new Date().toISOString()
    const parts = (v: Pick<Message, 'image' | 'file' | 'video' | 'mixed'>, quoted = false) => [
      ...(['image', 'file', 'video'] as const).flatMap(type => v[type] ? [{ type, ...v[type]!, quoted }] : []),
      ...(v.mixed?.msg_item.flatMap(i => i.image ? [{ type: 'image', ...i.image, quoted }] : []) ?? []),
    ]
    const files = [...parts(m), ...(m.quote ? parts(m.quote, true) : [])]
    const entry: ArchivedMessage = this.get(id) ?? { id, botId, chat, direct, from: m.from.userid, receivedAt,
      at: m.create_time ? new Date(m.create_time * 1000).toISOString() : receivedAt, timeSource: m.create_time ? 'platform' : 'receipt',
      text: wecomText(m) || `[${m.msgtype} message]`, ...(m.from.userid === botId ? { bot: true } : {}),
      ...(m.quote ? { quote: wecomText(m.quote) } : {}),
      attachments: files.map(f => ({ type: f.type, ...(f.quoted ? { quoted: true } : {}), status: 'pending' })) }
    this.put(entry) // Persist even if admission or a later download fails. No tokens/URLs/AES keys retained.
    await Promise.all(files.map(async (file, index) => {
      const attachment = entry.attachments[index]
      if (!attachment || attachment.status === 'saved') return
      try {
        const { buffer, filename } = await download(file.url, file.aeskey)
        if (buffer.length > 50 * 1024 * 1024) throw new Error('Attachment exceeds 50 MiB')
        const name = basename((filename || `${file.type}.bin`).replaceAll('\\', '/')).replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) || 'attachment.bin'
        const dir = join(this.directory, 'files', createHash('sha256').update(id).digest('hex'))
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const path = join(dir, `${index}-${name}`)
        writeFileSync(path, buffer, { mode: 0o600 })
        Object.assign(attachment, { name, path, bytes: buffer.length, status: 'saved' })
      } catch { attachment.status = 'failed' }
    }))
    this.db.prepare('UPDATE messages SET body=? WHERE id=?').run(JSON.stringify(entry), id)
  }
}
/** Caller must first authorize access to the anchor trigger, exactly as for Feishu. */
export function readWecom(stateDir: string, trigger: Trigger, resource: string) {
  const match = /^wecom\/([^/]+)\/(message|root|parent|thread|around)(?:\/([1-9]\d*))?$/.exec(resource)
  if (!match || match[1] !== trigger.id || trigger.source !== 'wecom' || (match[3] && !['thread', 'around'].includes(match[2]!))) throw new Error('Invalid WeCom resource')
  const history = new WecomHistory(stateDir)
  try {
    const fallback = { id: trigger.id, from: trigger.actor.id, at: trigger.at, text: trigger.text }
    const message = history.get(trigger.id)
    const coverage = 'Local delivered messages and successful bot replies only; not complete group history. thread/around list this conversation newest page first, each page chronological.'
    if (match[2] === 'message') return { status: 'ok', message: message ?? fallback, messages: [message ?? fallback], coverage }
    if (match[2] === 'parent' || match[2] === 'root') return { status: 'unavailable', messages: [], quoted_text: message?.quote,
      limitation: 'WeCom supplies quoted content without a reliable parent/root message ID; no reply tree is inferred.' }
    const page = history.page(trigger.id, match[3])
    return { status: 'ok', messages: message ? page.messages : [fallback], coverage,
      ...(page.next ? { next_resource: `wecom/${trigger.id}/${match[2]}/${page.next}` } : {}) }
  } finally { history.close() }
}
