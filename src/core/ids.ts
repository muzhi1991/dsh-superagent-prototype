/** Stable content-derived identifiers; equal inputs always produce the same id. */
import { createHash } from 'node:crypto'
export function key(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
}

/** One worker-to-router answer per ticket and original question, independent of wording. */
export const answerId = (ticket: string, trigger: string) => key('reported-answer', ticket, trigger)
