import type { ProactiveDecision, VisionNotice } from '../../libs/proactive-vision'

import { useLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { decideProactive, describeChanged, toVisionNotice } from '../../libs/proactive-vision'
import { useChatStore } from '../chat'
import { useChatSessionStore } from '../chat/session-store'

/** The owner counts as idle after three minutes without a message. */
export const DEFAULT_IDLE_MS = 3 * 60 * 1000

/** The watcher sends at most one notice in five minutes. */
export const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000

/** The cooldown that the first release stored. It moved to {@link DEFAULT_COOLDOWN_MS}. */
const LEGACY_COOLDOWN_MS = 2 * 60 * 1000

/**
 * Lets the character talk about a screen change without a message from the owner.
 *
 * The caller reports the description of the latest screen capture. When the owner
 * is idle, the cooldown passed, and the screen changed, the store sends a notice to
 * the chat. The character agent decides then whether it replies or stays quiet.
 */
export const useProactiveVisionStore = defineStore('proactive-vision', () => {
  const chatSession = useChatSessionStore()
  const { t } = useI18n()

  const enabled = useLocalStorageManualReset('settings/proactive-vision/enabled', false)
  const idleMs = useLocalStorageManualReset('settings/proactive-vision/idle-ms', DEFAULT_IDLE_MS)
  const cooldownMs = useLocalStorageManualReset('settings/proactive-vision/cooldown-ms', DEFAULT_COOLDOWN_MS)

  // A stored two-minute cooldown is the old default, not a choice of the owner.
  if (cooldownMs.value === LEGACY_COOLDOWN_MS)
    cooldownMs.value = DEFAULT_COOLDOWN_MS

  const lastProactiveAt = ref<number | null>(null)
  const lastDecision = ref<ProactiveDecision | null>(null)
  /** When the owner wrote last. A notice is not owner speech, so it does not count. */
  const lastOwnerSeenAt = ref<number | null>(null)
  /** The description that produced the last notice. */
  const lastDescription = ref('')

  /** Reads when the owner wrote last in one session. A notice is not owner speech. */
  function lastOwnerMessageAt(sessionId: string | null) {
    if (!sessionId)
      return null

    const messages = chatSession.getSessionMessages(sessionId)
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role === 'user' && !message.notice)
        return message.createdAt ?? null
    }

    return null
  }

  /**
   * Decides whether the watcher can report this description now.
   *
   * The idle time comes from the session that receives the notice, not from the
   * selection of the devtools window.
   */
  function evaluate(description: string, nowMs = Date.now(), sessionId = ownerSessionId()) {
    const ownerAt = lastOwnerMessageAt(sessionId)
    lastOwnerSeenAt.value = ownerAt

    const decision = decideProactive({
      enabled: enabled.value,
      nowMs,
      lastOwnerMessageAt: ownerAt,
      lastProactiveAt: lastProactiveAt.value,
      idleMs: idleMs.value,
      cooldownMs: cooldownMs.value,
      changed: describeChanged(lastDescription.value, description),
    })

    lastDecision.value = decision
    return decision
  }

  /**
   * Returns the notice to deliver, or `null` when the watcher must stay quiet.
   *
   * A returned notice starts the cooldown and becomes the new comparison baseline.
   */
  function claim(description: string, nowMs = Date.now(), sessionId = ownerSessionId()): VisionNotice | null {
    if (evaluate(description, nowMs, sessionId) !== 'notify')
      return null

    lastProactiveAt.value = nowMs
    lastDescription.value = description

    return toVisionNotice(t('stage.chat.notice.vision-screen-changed', { description }))
  }

  function reset() {
    lastProactiveAt.value = null
    lastDescription.value = ''
    lastDecision.value = null
  }

  /**
   * Picks the chat that the owner reads: the owner session that changed last.
   *
   * The devtools window runs the ticker, so its own selection can point at another
   * chat. Session metadata is synchronized, so the newest owner session is the one
   * the owner has open.
   */
  function ownerSessionId() {
    const metas = chatSession.sessionMetas
    let newestId: string | null = null
    let newestAt = -1

    for (const [id, meta] of Object.entries(metas)) {
      if (meta.bindings?.length)
        continue
      const updatedAt = meta.updatedAt ?? 0
      if (updatedAt > newestAt) {
        newestAt = updatedAt
        newestId = id
      }
    }

    return newestId ?? chatSession.activeSessionId
  }

  /**
   * Reports a description and delivers the notice to the owner's chat.
   *
   * The notice goes to the newest owner session, because the ticker runs in the
   * devtools window and that window can select another chat.
   */
  async function reportScreenChange(description: string, nowMs = Date.now()) {
    const sessionId = ownerSessionId()
    if (!sessionId)
      return lastDecision.value

    const notice = claim(description, nowMs, sessionId)
    if (!notice)
      return lastDecision.value

    await useChatStore().notifyConversation(sessionId, notice)
    return 'notify'
  }

  return {
    enabled,
    idleMs,
    cooldownMs,

    lastProactiveAt,
    lastDescription,
    lastDecision,
    lastOwnerSeenAt,

    evaluate,
    claim,
    ownerSessionId,
    reportScreenChange,
    reset,
  }
})
