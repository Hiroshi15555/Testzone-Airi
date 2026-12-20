import type { Message } from '@xsai/shared-chat'

import process from 'node:process'

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import { generateText } from '@xsai/generate-text'

export interface LLMConfig {
  baseURL: string
  apiKey: string
  model: string
}

export interface LLMCallOptions {
  messages: Message[]
  responseFormat?: { type: 'json_object' }
  reasoning?: { effort: 'low' | 'medium' | 'high' }
  abortSignal?: AbortSignal
  timeoutMs?: number
}

export interface LLMResult {
  text: string
  reasoning?: string
  // FIXME unsafe type
  usage: any
}

/**
 * Lightweight LLM agent for text generation using xsai
 */
export class LLMAgent {
  constructor(private config: LLMConfig) { }

  private isCerebrasBaseURL(baseURL: string): boolean {
    const normalized = baseURL.toLowerCase()
    return normalized.includes('cerebras.ai') || normalized.includes('cerebras.com')
  }

  private createLinkedAbortController(parentSignal?: AbortSignal): {
    controller: AbortController
    dispose: () => void
  } {
    const controller = new AbortController()
    if (!parentSignal) {
      return {
        controller,
        dispose: () => {},
      }
    }

    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason)
      return {
        controller,
        dispose: () => {},
      }
    }

    const onAbort = () => {
      controller.abort(parentSignal.reason)
    }
    parentSignal.addEventListener('abort', onAbort, { once: true })
    return {
      controller,
      dispose: () => parentSignal.removeEventListener('abort', onAbort),
    }
  }

  /**
   * Call LLM with the given messages
   */
  async callLLM(options: LLMCallOptions): Promise<LLMResult> {
    const shouldSendReasoning = !this.isCerebrasBaseURL(this.config.baseURL)
    const { controller, dispose } = this.createLinkedAbortController(options.abortSignal)
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : null
    const timeoutError = timeoutMs
      ? Object.assign(new Error(`LLM provider call timeout after ${timeoutMs}ms`), { name: 'TimeoutError' })
      : null
    const timeoutHandle = timeoutMs
      ? setTimeout(() => {
          if (!controller.signal.aborted)
            controller.abort(timeoutError)
        }, timeoutMs)
      : undefined

    try {
      // Thinking mode costs several seconds and many tokens per decision. The env
      // switch LLM_THINKING_MODE chooses between enabled and disabled.
      const deepSeekThinking = this.config.baseURL.toLowerCase().includes('deepseek')
        ? process.env.LLM_THINKING_MODE?.trim()
        : undefined

      const response = await generateText({
        baseURL: this.config.baseURL,
        apiKey: this.config.apiKey,
        model: this.config.model,
        messages: options.messages,
        headers: { 'Accept-Encoding': 'identity' },
        abortSignal: controller.signal,
        ...(deepSeekThinking === 'enabled' || deepSeekThinking === 'disabled'
          ? { thinking: { type: deepSeekThinking } }
          : {}),
        ...(options.responseFormat && { responseFormat: options.responseFormat }),
        ...(shouldSendReasoning && {
          // Enable reasoning with configurable effort (default: low)
          reasoning: options.reasoning ?? { effort: 'low' },
        }),
      } as Parameters<typeof generateText>[0])

      this.logUsage(response.usage as TokenUsage | undefined)

      return {
        text: response.text ?? '',
        reasoning: (response as any).reasoningText,
        usage: response.usage,
      }
    }
    finally {
      if (timeoutHandle)
        clearTimeout(timeoutHandle)
      dispose()
    }
  }

  /**
   * Appends one line with the token count of a call to the file that
   * LLM_USAGE_LOG names. Without that variable nothing is written.
   */
  private logUsage(usage: TokenUsage | undefined) {
    const file = process.env.LLM_USAGE_LOG?.trim()
    if (!file || !usage)
      return

    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${JSON.stringify({
        at: new Date().toISOString(),
        model: this.config.model,
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        totalTokens: usage.totalTokens ?? 0,
      })}\n`)
    }
    catch {}
  }
}

interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}
