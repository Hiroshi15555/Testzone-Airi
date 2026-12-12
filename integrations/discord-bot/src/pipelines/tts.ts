import type { Buffer } from 'node:buffer'

import type { PipelineType } from '@huggingface/transformers'

import { env } from 'node:process'

import wavefile from 'wavefile'

import { useLogg } from '@guiiai/logg'
import { pipeline } from '@huggingface/transformers'
import { toWav } from '@proj-airi/audio'
import { createOpenAI } from '@xsai-ext/providers/create'
import { generateTranscription } from '@xsai/generate-transcription'

export class WhisperLargeV3Pipeline {
  static task: PipelineType = 'automatic-speech-recognition'
  /**
   * The base model with int8 weights keeps a spoken reply short. The medium
   * model needed about 30 seconds per sentence on a CPU, and the small model
   * still took about 10 seconds for a long sentence.
   */
  static model = 'Xenova/whisper-base.en'
  static instance = null

  static async getInstance(progress_callback = null) {
    if (this.instance === null) {
      this.instance = await pipeline(this.task, this.model, { dtype: 'q8', progress_callback })
    }

    return this.instance
  }
}

export function textFromResult(result: Array<{ text: string }> | { text: string }) {
  if (Array.isArray(result)) {
    const arrayResult = result as { text: string }[]
    if (arrayResult.length === 0) {
      return ''
    }

    return result[0].text
  }
  else {
    if ('text' in result) {
      return result.text
    }
    else {
      return ''
    }
  }
}

export async function transcribe(pcmBuffer: Buffer) {
  const log = useLogg('Memory:Transcribe').useGlobalConfig()

  const pcmConvertedWav = toWav(pcmBuffer.buffer, 48000, 2)
  log.withFields({ from: pcmBuffer.byteLength, to: pcmConvertedWav.byteLength }).log('Audio data received')

  const transcriber = await WhisperLargeV3Pipeline.getInstance() as (audio: Float32Array | Float64Array) => Promise<Array<{ text: string }> | { text: string }>
  log.log('Transcribing audio')

  const wav = new wavefile.WaveFile(new Uint8Array(pcmConvertedWav))
  wav.toBitDepth('32f') // Pipeline expects input as a Float32Array
  wav.toSampleRate(16000) // Whisper expects audio with a sampling rate of 16000
  const audioData = wav.getSamples()

  const result = await transcriber(audioData)
  const text = textFromResult(result)
  if (!text) {
    log.log('No transcription result')
    return ''
  }

  log.withField('result', text).log('Transcription result')
  return text
}

/**
 * Transcribes a WAV buffer with the local Whisper model.
 *
 * The caller uses this when no remote transcription endpoint is configured, so a
 * voice channel works without an API key. The model downloads on first use.
 */
export async function localTranscribe(wavBuffer: Buffer) {
  const log = useLogg('Local:Transcribe').useGlobalConfig()

  const transcriber = await WhisperLargeV3Pipeline.getInstance() as unknown as (audio: Float32Array | Float64Array) => Promise<Array<{ text: string }> | { text: string }>

  const wav = new wavefile.WaveFile(new Uint8Array(wavBuffer))
  wav.toBitDepth('32f')
  wav.toSampleRate(16000)

  const audioData = wav.getSamples()
  const result = await transcriber(audioData)
  const text = textFromResult(result)

  log.withField('result', text).log('Local transcription result')
  return text
}

export async function openaiTranscribe(wavBuffer: Buffer) {
  const log = useLogg('Remote:Transcribe').useGlobalConfig()

  log.log('Transcribing audio...')

  const wavFile = new Blob([wavBuffer], { type: 'audio/wav' })
  const openai = createOpenAI(env.OPENAI_STT_API_KEY, env.OPENAI_STT_API_BASE_URL)

  try {
    const result = await generateTranscription({
      ...openai.transcription(env.OPENAI_STT_MODEL),
      file: wavFile,
    })

    log.withField('result', result.text).log('Transcription result')
    return result.text
  }
  catch (err) {
    log.withError(err).error('Failed to transcribe audio')
  }

  return ''
}
