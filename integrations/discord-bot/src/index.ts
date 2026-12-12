import process, { env } from 'node:process'

import { Format, LogLevel, setGlobalFormat, setGlobalLogLevel, useLogg } from '@guiiai/logg'

import { DiscordAdapter } from './adapters/airi-adapter'
import { WhisperLargeV3Pipeline } from './pipelines/tts'

setGlobalFormat(Format.Pretty)
setGlobalLogLevel(LogLevel.Log)
const log = useLogg('Bot').useGlobalConfig()

// Create a new client instance
async function main() {
  // Create Discord adapter with configuration
  const adapter = new DiscordAdapter({
    discordToken: env.DISCORD_TOKEN || '', // Fallback to env, but will be updated via WebSocket
    airiToken: env.AIRI_TOKEN || 'abcd',
    airiUrl: env.AIRI_URL || 'ws://localhost:6121/ws',
  })

  await adapter.start()

  // The speech model loads now, so the first spoken sentence does not wait for it.
  void WhisperLargeV3Pipeline.getInstance().catch(error => log.withError(error).warn('Speech model failed to load'))

  // Set up process shutdown hooks
  async function gracefulShutdown(signal: string) {
    log.log(`Received ${signal}, shutting down...`)
    await adapter.stop()
    process.exit(0)
  }

  process.on('SIGINT', async () => {
    await gracefulShutdown('SIGINT')
  })

  process.on('SIGTERM', async () => {
    await gracefulShutdown('SIGTERM')
  })
}

main().catch(err => log.withError(err).error('An error occurred'))
