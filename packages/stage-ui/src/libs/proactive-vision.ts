/** Tokens shorter than this carry no meaning for a scene comparison. */
const MIN_TOKEN_LENGTH = 2

/** Descriptions that share less token ratio than this count as a different scene. */
export const VISION_CHANGE_THRESHOLD = 0.5

/**
 * Splits a description into lowercase tokens.
 *
 * Punctuation separates tokens. Single characters are dropped, because an article
 * or a stray letter must not decide whether the scene changed.
 */
export function tokenizeDescription(description: string) {
  return new Set(
    description
      .toLowerCase()
      .split(/[^a-z0-9\u00C0-\u024F]+/i)
      .filter(token => token.length >= MIN_TOKEN_LENGTH),
  )
}

/**
 * Measures how much two descriptions share.
 *
 * Returns the Jaccard ratio of their tokens: `0` for no shared token and `1` for
 * the same token set. An empty description returns `0`.
 */
export function describeSimilarity(previous: string, next: string) {
  const left = tokenizeDescription(previous)
  const right = tokenizeDescription(next)
  if (left.size === 0 || right.size === 0)
    return 0

  let shared = 0
  for (const token of left) {
    if (right.has(token))
      shared += 1
  }

  return shared / (left.size + right.size - shared)
}

/**
 * Tells whether a new description describes a different scene.
 *
 * An empty description on either side counts as a change, because the watcher has
 * no description to compare.
 */
export function describeChanged(previous: string, next: string, threshold = VISION_CHANGE_THRESHOLD) {
  if (!previous.trim() || !next.trim())
    return true

  return describeSimilarity(previous, next) < threshold
}

/** Why the watcher sent or skipped a proactive event. */
export type ProactiveDecision = 'notify' | 'disabled' | 'not-idle' | 'cooldown' | 'unchanged'

/** Everything that decides one proactive event. */
export interface ProactiveDecisionInput {
  /** The owner turned the watcher on. */
  enabled: boolean
  nowMs: number
  /** When the owner wrote last. `null` means the session has no owner message. */
  lastOwnerMessageAt: number | null
  /** When the watcher sent its last proactive event. `null` means never. */
  lastProactiveAt: number | null
  /** The owner counts as idle after this time without a message. */
  idleMs: number
  /** The watcher waits this long after its last proactive event. */
  cooldownMs: number
  /** The new description differs from the description of the last event. */
  changed: boolean
}

/**
 * Decides whether the watcher can send a proactive event now.
 *
 * The checks run in this order: enabled, idle, cooldown, changed scene. A skipped
 * description stays available, so the watcher can report it after the cooldown.
 */
export function decideProactive(input: ProactiveDecisionInput): ProactiveDecision {
  if (!input.enabled)
    return 'disabled'

  if (input.lastOwnerMessageAt !== null && input.nowMs - input.lastOwnerMessageAt < input.idleMs)
    return 'not-idle'

  if (input.lastProactiveAt !== null && input.nowMs - input.lastProactiveAt < input.cooldownMs)
    return 'cooldown'

  if (!input.changed)
    return 'unchanged'

  return 'notify'
}

/** The source label that the chat shows on the notice. */
export const PROACTIVE_VISION_SOURCE = 'vision:proactive'

/** A notice for the chat. The owner did not write it, so the chat shows it as a pill. */
export interface VisionNotice {
  source: string
  text: string
}

/**
 * Builds the chat notice for a changed screen.
 *
 * The text states what the screen shows and asks for a German reply. The chat hides
 * this notice, so the owner reads only the answer. The character agent decides then
 * whether it replies or stays quiet.
 */
export function toVisionNotice(description: string): VisionNotice {
  return {
    source: PROACTIVE_VISION_SOURCE,
    text: `Der Bildschirm zeigt jetzt: ${description}. Antworte auf Deutsch, wenn es gerade passt.`,
  }
}
