/**
 * Splits a reply that is still being written into finished sentences.
 *
 * The caller speaks the finished sentences and keeps the rest, so a long reply
 * reaches the listener before the model writes its last word.
 */
export function takeSentences(text: string): { sentences: string[], rest: string } {
  const sentences: string[] = []
  let consumed = 0

  for (const match of text.matchAll(/[^.!?…]+[.!?…]+/g)) {
    const sentence = match[0].trim()
    if (sentence.length > 1)
      sentences.push(sentence)

    consumed = (match.index ?? 0) + match[0].length
  }

  return { sentences, rest: text.slice(consumed) }
}
