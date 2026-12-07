import { describe, expect, it } from 'vitest'

import {
  decideProactive,
  describeChanged,
  describeSimilarity,
  isProactiveNoticeSource,
  PROACTIVE_IDLE_SOURCE,
  PROACTIVE_VISION_SOURCE,
  toProactiveNotice,
  VISION_CHANGE_THRESHOLD,
} from './proactive-vision'

describe('describeSimilarity', () => {
  it('returns 1 for the same token set', () => {
    expect(describeSimilarity('A browser shows a menu', 'menu shows a browser')).toBeCloseTo(1)
  })

  it('returns 0 when no token is shared', () => {
    expect(describeSimilarity('browser menu', 'game character')).toBe(0)
  })

  it('returns 0 for an empty description', () => {
    expect(describeSimilarity('', 'browser menu')).toBe(0)
    expect(describeSimilarity('browser menu', '')).toBe(0)
  })

  it('ignores punctuation and single characters', () => {
    expect(describeSimilarity('Editor, with a file.', 'editor with file')).toBeCloseTo(1)
  })

  it('measures a partial overlap between 0 and 1', () => {
    const similarity = describeSimilarity('browser menu with settings', 'browser menu with chat')
    expect(similarity).toBeGreaterThan(0)
    expect(similarity).toBeLessThan(1)
  })
})

describe('describeChanged', () => {
  it('treats an empty description as a change', () => {
    expect(describeChanged('', 'browser menu')).toBe(true)
    expect(describeChanged('browser menu', '')).toBe(true)
  })

  it('reports the same scene as unchanged', () => {
    expect(describeChanged('a browser menu', 'a browser menu')).toBe(false)
  })

  it('reports a different scene as changed', () => {
    expect(describeChanged('a browser menu', 'a game character speaks')).toBe(true)
  })

  it('uses the given threshold', () => {
    const previous = 'browser menu with settings'
    const next = 'browser menu with chat'
    const similarity = describeSimilarity(previous, next)
    expect(describeChanged(previous, next, similarity + 0.01)).toBe(true)
    expect(describeChanged(previous, next, similarity - 0.01)).toBe(false)
    expect(VISION_CHANGE_THRESHOLD).toBeGreaterThan(0)
  })
})

describe('decideProactive', () => {
  const base = {
    enabled: true,
    nowMs: 1_000_000,
    lastOwnerMessageAt: 0,
    lastProactiveAt: null,
    idleMs: 180_000,
    cooldownMs: 120_000,
    changed: true,
  }

  it('sends when the owner is idle, no cooldown runs, and the scene changed', () => {
    expect(decideProactive(base)).toBe('notify')
  })

  it('stays off when the watcher is disabled', () => {
    expect(decideProactive({ ...base, enabled: false })).toBe('disabled')
  })

  it('stays quiet while the owner writes', () => {
    expect(decideProactive({ ...base, nowMs: 179_999 })).toBe('not-idle')
  })

  it('stays quiet while the cooldown runs', () => {
    expect(decideProactive({ ...base, lastProactiveAt: 1_000_000 - 119_999 })).toBe('cooldown')
  })

  it('stays quiet when the scene did not change', () => {
    expect(decideProactive({ ...base, changed: false })).toBe('unchanged')
  })

  it('sends when the cooldown passed', () => {
    expect(decideProactive({ ...base, lastProactiveAt: 1_000_000 - 120_000 })).toBe('notify')
  })

  it('treats a session without owner messages as idle', () => {
    expect(decideProactive({ ...base, lastOwnerMessageAt: null })).toBe('notify')
  })

  it('checks idleness before the cooldown and the scene', () => {
    expect(decideProactive({ ...base, nowMs: 10, lastProactiveAt: 5, changed: false })).toBe('not-idle')
  })

  it('checks the cooldown before the scene', () => {
    expect(decideProactive({ ...base, lastProactiveAt: 999_999, changed: false })).toBe('cooldown')
  })
})

describe('toProactiveNotice', () => {
  it('keeps the translated text and the given source', () => {
    const notice = toProactiveNotice(PROACTIVE_VISION_SOURCE, 'Der Bildschirm zeigt jetzt: ein Menü.')

    expect(notice.source).toBe(PROACTIVE_VISION_SOURCE)
    expect(notice.text).toContain('Der Bildschirm zeigt jetzt')
  })
})

describe('isProactiveNoticeSource', () => {
  it('marks both proactive sources as hidden', () => {
    expect(isProactiveNoticeSource(PROACTIVE_VISION_SOURCE)).toBe(true)
    expect(isProactiveNoticeSource(PROACTIVE_IDLE_SOURCE)).toBe(true)
  })

  it('leaves other notices visible', () => {
    expect(isProactiveNoticeSource('recipe:Research')).toBe(false)
    expect(isProactiveNoticeSource(undefined)).toBe(false)
  })
})
