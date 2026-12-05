import type {} from 'pinia-plugin-synced'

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

/** The watcher sends at most one notice in two minutes. */
export const DEFAULT_COOLDOWN_MS = 2 * 60 * 1000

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

  const lastProactiveAt = ref<number | null>(null)
  const lastDecision = ref<ProactiveDecision | null>(null)
  /** When the owner wrote last. A notice is not owner speech, so it does not count. */
  const lastOwnerSeenAt = ref<number | null>(null)
  /** The description that produced the last notice. */
  const lastDescription = ref('')

  /** Reads when the owner wrote last in the active session. */
  function lastOwnerMessageAt() {
    const sessionId = chatSession.activeSessionId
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

  /** Decides whether the watcher can report this description now. */
  function evaluate(description: string, nowMs = Date.now()) {
    const ownerAt = lastOwnerMessageAt()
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
  function claim(description: string, nowMs = Date.now()): VisionNotice | null {
    if (evaluate(description, nowMs) !== 'notify')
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
   * Reports a description and delivers the notice in the leader window.
   *
   * The devtools window can run the ticker, but the owner chats in the main window.
   * A synchronized action runs in the leader, so the notice lands in the chat that
   * the owner sees, not in a session of the devtools window.
   */
  async function reportScreenChange(description: string, nowMs = Date.now()) {
    const notice = claim(description, nowMs)
    if (!notice)
      return lastDecision.value

    await useChatStore().notifyConversation(chatSession.activeSessionId, notice)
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
    reportScreenChange,
    reset,
  }
}, {
  synced: {
    actions: ['reportScreenChange'],
  },
})
