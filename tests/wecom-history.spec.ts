/** Local WeCom history remains conversation-scoped and survives process restarts. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WecomHistory, readWecom } from '../src/sources/wecom-history.ts'
import { WecomConfig, wecomTrigger } from '../src/sources/wecom.ts'
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function setup() { const dir = mkdtempSync(join(tmpdir(), 'wecom-history-')); dirs.push(dir); return { dir, history: new WecomHistory(dir) } }
const config = WecomConfig.parse({})
const msg = (id: string, extra = {}) => ({ msgid: id, aibotid: 'bot', chattype: 'group', chatid: 'chat', from: { userid: 'alice' },
  create_time: 1770000000, msgtype: 'text', text: { content: id }, ...extra })
const download = vi.fn(async () => ({ buffer: Buffer.from('attachment'), filename: '../../secret.txt' }))
it('retains ignored chat messages and successful bot messages, deduplicates and isolates bot/chat/type across restarts', async () => {
  const { dir, history } = setup()
  const original = msg('original'), anchor = wecomTrigger(original, 'bot', config)!
  await history.receive(original, 'bot', download)
  await history.receive(original, 'bot', download)
  await history.receive(msg('another', { chatid: 'other' }), 'bot', download)
  await history.receive(msg('dm', { chattype: 'single', from: { userid: 'chat' } }), 'bot', download)
  await history.receive(msg('other-bot', { aibotid: 'other' }), 'other', download)
  const a = history.get(anchor.id)!
  history.put({ ...a, id: 'reply', from: 'bot', bot: true, text: 'reply' })
  history.close()
  const read = readWecom(dir, anchor, `wecom/${anchor.id}/thread`)
  expect(read.messages.map(m => m.id)).toEqual([anchor.id, 'reply'])
  expect(read.messages[1]).toMatchObject({ bot: true, from: 'bot' })
  expect(statSync(join(dir, 'wecom-history/messages.sqlite')).mode & 0o777).toBe(0o600)
})
it('paginates equal timestamps without gaps and rejects a cursor from a different conversation', async () => {
  const { dir, history } = setup()
  const ids: string[] = []
  for (let n = 0; n < 45; n++) { const m = msg(String(n)); await history.receive(m, 'bot', download); ids.push(wecomTrigger(m, 'bot', config)!.id) }
  await history.receive(msg('foreign', { chatid: 'other' }), 'bot', download)
  const seen: string[] = []; let cursor: string | undefined
  do { const p = history.page(ids[0]!, cursor); seen.push(...p.messages.map(m => m.id)); cursor = p.next } while (cursor)
  expect(new Set(seen).size).toBe(45); expect(seen).toHaveLength(45)
  expect(() => history.page(ids[0]!, '46')).toThrow('conversation')
  history.close()
  const anchor = wecomTrigger(msg('0'), 'bot', config)!
  expect(() => readWecom(dir, anchor, 'wecom/other/thread')).toThrow('Invalid')
})
it('saves mixed/quoted attachments safely, redacts URL/key, retries failed downloads without losing text', async () => {
  const { dir, history } = setup()
  const m = msg('file', { msgtype: 'mixed', text: undefined, mixed: { msg_item: [
    { msgtype: 'text', text: { content: 'see image' } }, { msgtype: 'image', image: { url: 'https://example/image', aeskey: 'secret-key' } },
  ] }, quote: { file: { url: 'https://example/file' }, text: { content: 'quoted text' } } })
  const anchor = wecomTrigger(m, 'bot', config)!
  await history.receive(m, 'bot', async () => { throw new Error('network failure with private URL') })
  expect(history.get(anchor.id)?.attachments.map(a => a.status)).toEqual(['failed', 'failed'])
  await history.receive(m, 'bot', download)
  const saved = history.get(anchor.id)!
  expect(saved.text).toBe('see image'); expect(saved.quote).toBe('quoted text')
  for (const file of saved.attachments) {
    expect(file.status).toBe('saved'); expect(file.path!.startsWith(join(dir, 'wecom-history/files/'))).toBe(true)
    expect(readFileSync(file.path!, 'utf8')).toBe('attachment'); expect(statSync(file.path!).mode & 0o777).toBe(0o600)
  }
  expect(JSON.stringify(saved)).not.toContain('secret-key'); expect(JSON.stringify(saved)).not.toContain('https://')
  history.close()
  expect(readWecom(dir, anchor, `wecom/${anchor.id}/parent`)).toMatchObject({ status: 'unavailable', messages: [], quoted_text: 'quoted text' })
})
it('records receipt time when platform timestamp is absent and supports media-only triggers', async () => {
  const { history } = setup()
  const m = msg('image', { text: undefined, create_time: undefined, msgtype: 'image', image: { url: 'https://example/img' } })
  await history.receive(m, 'bot', download)
  const trigger = wecomTrigger(m, 'bot', config)!
  expect(trigger.text).toContain('attachments')
  expect(history.get(trigger.id)).toMatchObject({ timeSource: 'receipt', from: 'alice', text: '[image message]' })
  history.close()
})
