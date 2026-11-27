/** Forgejo conversations share a review, file and signed display line, not a GitHub reply ID. */
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import { CommentSchema, type GithubComment } from './github-trigger.ts'

export const ForgejoReviewComment = CommentSchema.extend({
  pull_request_review_id: z.number().int().positive(), path: z.string(),
  position: z.number().int().nonnegative(), original_position: z.number().int().nonnegative(),
  extra_lines_count: z.number().int().nonnegative().default(0),
  resolver: z.looseObject({ login: z.string() }).nullish(),
})
export type ReviewComment = z.infer<typeof ForgejoReviewComment>
export function reviewLocation(comment: ReviewComment) {
  const side = comment.position > 0 ? 'new' : 'old'
  const start = comment.position || comment.original_position
  return { side, start, end: start + comment.extra_lines_count }
}
export function conversationKey(comment: ReviewComment): string {
  const { side, end } = reviewLocation(comment)
  // Match Forgejo's CodeConversations grouping without merging separate reviews on the same line.
  return JSON.stringify([comment.pull_request_review_id, comment.path, side, end])
}
export function normalizeReviewComment(comment: ReviewComment): GithubComment {
  return { ...comment, line: reviewLocation(comment).start }
}
export async function forgejoReviewComments(commands: Commands, number: number): Promise<ReviewComment[]> {
  // Strict validation: a malformed page must fail rather than silently omit a reply.
  const reviews = (await commands.api(z.array(z.array(z.looseObject({ id: z.number() }))),
    `pulls/${number}/reviews`, '--paginate', '--slurp')).flat()
  const comments = new Map<number, ReviewComment>()
  for (const review of reviews) {
    const pages = await commands.api(z.array(z.array(ForgejoReviewComment)),
      `pulls/${number}/reviews/${review.id}/comments`, '--paginate', '--slurp')
    for (const comment of pages.flat()) comments.set(comment.id, comment)
  }
  return [...comments.values()].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id - b.id)
}
export function forgejoConversations(comments: ReviewComment[]): ReviewComment[][] {
  const groups = new Map<string, ReviewComment[]>()
  for (const comment of comments) {
    const key = conversationKey(comment), group = groups.get(key) ?? []
    group.push(comment); groups.set(key, group)
  }
  return [...groups.values()]
}
