import type { PollInfo, PollOption } from '../shared/types'
import type { Core } from './media'

/**
 * Loads poll details for messages, including vote counts and the viewer's own
 * votes. Anonymous polls hide who voted, but counts are always shown.
 */
export async function loadPolls(
  core: Core,
  pollIds: string[],
  viewerId: string,
  now = Date.now(),
): Promise<Map<string, PollInfo>> {
  const map = new Map<string, PollInfo>()
  const unique = [...new Set(pollIds)]
  if (unique.length === 0) return map
  const polls = await core.db.query<{
    id: string
    question: string
    anonymous: boolean
    quiz: boolean
    multiple_choice: boolean
    closed: boolean
    closes_at: number | null
  }>(
    `SELECT id, question, anonymous, quiz, multiple_choice, closed, closes_at
     FROM polls WHERE id = ANY($1::text[])`,
    [unique],
  )
  if (polls.length === 0) return map
  const ids = polls.map((poll) => poll.id)
  const options = await core.db.query<{
    id: string
    poll_id: string
    text: string
    position: number
    is_correct: boolean
  }>(
    `SELECT id, poll_id, text, position, is_correct FROM poll_options
     WHERE poll_id = ANY($1::text[]) ORDER BY position ASC`,
    [ids],
  )
  const votes = await core.db.query<{
    poll_id: string
    option_id: string
    user_id: string
  }>(
    'SELECT poll_id, option_id, user_id FROM poll_votes WHERE poll_id = ANY($1::text[])',
    [ids],
  )
  for (const poll of polls) {
    const closed = Boolean(poll.closed) || (poll.closes_at !== null && poll.closes_at <= now)
    const pollVotes = votes.filter((vote) => vote.poll_id === poll.id)
    const myVotes = pollVotes.filter((vote) => vote.user_id === viewerId)
    const list: PollOption[] = options
      .filter((option) => option.poll_id === poll.id)
      .map((option) => ({
        id: option.id,
        text: option.text,
        votes: pollVotes.filter((vote) => vote.option_id === option.id).length,
        voted: myVotes.some((vote) => vote.option_id === option.id),
      }))
    const correct = poll.quiz
      ? (options.find((option) => option.poll_id === poll.id && option.is_correct)?.id ?? null)
      : null
    const revealCorrect = poll.quiz && (closed || myVotes.length > 0)
    map.set(poll.id, {
      id: poll.id,
      question: poll.question,
      anonymous: Boolean(poll.anonymous),
      quiz: Boolean(poll.quiz),
      multipleChoice: Boolean(poll.multiple_choice),
      closed,
      closesAt: poll.closes_at ?? null,
      totalVotes: pollVotes.length,
      options: list,
      correctOptionId: revealCorrect ? correct : null,
    })
  }
  return map
}
