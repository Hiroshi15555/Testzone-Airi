/**
 * Splits a reply that is still being written into blocks that are worth speaking.
 *
 * One block holds complete sentences until it reaches `minLength`, because a
 * speaker that gets "Anyway." on its own makes a pause before every short
 * sentence. The rest stays unsaid until more text arrives.
 */
export function takeSentences(text: string, minLength = 60): { sentences: string[], rest: string } {
  const complete: string[] = []
  let consumed = 0

  for (const match of text.matchAll(/[^.!?…]+[.!?…]+/g)) {
    const sentence = match[0].trim()
    if (sentence.length > 1)
      complete.push(sentence)

    consumed = (match.index ?? 0) + match[0].length
  }

  const sentences: string[] = []
  let pending = ''

  for (const sentence of complete) {
    pending = pending ? `${pending} ${sentence}` : sentence
    if (pending.length >= minLength) {
      sentences.push(pending)
      pending = ''
    }
  }

  const tail = text.slice(consumed).trim()
  const rest = [pending, tail].filter(Boolean).join(' ')

  return { sentences, rest }
}
