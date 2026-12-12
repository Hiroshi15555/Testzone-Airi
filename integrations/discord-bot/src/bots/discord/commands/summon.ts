import type { AudioPlayer, VoiceConnection, VoiceConnectionState } from '@discordjs/voice'
import type { Logg } from '@guiiai/logg'
import type { Client as AiriClient } from '@proj-airi/server-sdk'
import type { Discord } from '@proj-airi/server-shared/types'
import type {
  BaseGuildVoiceChannel,
  CacheType,
  ChatInputCommandInteraction,
  Client as DiscordClient,
  GuildMember,
} from 'discord.js'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { env } from 'node:process'
import { pipeline, Readable } from 'node:stream'

import {
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnections,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
} from '@discordjs/voice'
import { useLogg } from '@guiiai/logg'

import { DECODE_SAMPLE_RATE } from '../../../constants/audio'
import { discordChannelBinding } from '../../../constants/session'
import { localTranscribe, openaiTranscribe } from '../../../pipelines/tts'
import { convertOpusToWav } from '../../../utils/audio'
import { AudioMonitor } from '../../../utils/audio-monitor'
import { OpusDecoder } from '../../../utils/opus'
import { takeSentences } from '../../../utils/sentence'

/**
 * The monitor buffers less audio than real time, so the byte count only tells a
 * click from a sentence. Under 0.2 seconds of 48 kHz mono PCM is a click.
 */
const MIN_SPEECH_BYTES = 16_000

/**
 * Short texts that Whisper writes for noise. They start a turn without saying
 * anything, so they are dropped before the request.
 */
const NOISE_TRANSCRIPTS = new Set(['you', 'the', 'a', 'and', 'bye', 'thank you', 'thanks', 'hmm', 'uh', 'um', 'oh', 'so'])

function isValidTranscription(text: string): boolean {
  if (!text || text.includes('[BLANK_AUDIO]'))
    return false

  const cleaned = text.trim().replaceAll(/[.!?,â€¦]/g, '').toLowerCase()
  if (cleaned.length < 2 || NOISE_TRANSCRIPTS.has(cleaned))
    return false

  return true
}

async function setSelfVoice(logger: Logg, me?: GuildMember | null) {
  if (me?.voice && me.permissions.has('DeafenMembers')) {
    try {
      await me.voice.setDeaf(false)
      await me.voice.setMute(false)
    }
    catch (error) {
      logger.withError(error).log('Failed to modify voice state') // Continue anyway
    }
  }
}

// eliza/packages/client-discord/src/voice.ts at develop Â· elizaOS/eliza
// https://github.com/elizaOS/eliza/blob/develop/packages/client-discord/src/voice.ts

export class VoiceManager extends EventEmitter {
  private logger = useLogg('VoiceManager').useGlobalConfig()
  private processingVoice: boolean = false
  private transcriptionTimeout: NodeJS.Timeout | null = null
  private userStates: Map<
    string,
    {
      buffers: Buffer[]
      totalLength: number
      lastActive: number
      transcriptionText: string
    }
  > = new Map()

  private activeAudioPlayer: AudioPlayer | null = null
  /** Replies play one after another, so a new reply never cuts the running one. */
  private speechQueue: Promise<void> = Promise.resolve()
  /** Raised by an interruption. A reply of an older number does not play. */
  private speechGeneration = 0
  /** The text of a reply that the model still writes, for each voice channel. */
  private streamedReplies: Map<string, string> = new Map()
  /** Channels whose running reply the owner interrupted. */
  private cancelledReplies: Set<string> = new Set()
  private client: DiscordClient
  private airiClient: AiriClient
  private streams: Map<string, Readable> = new Map()
  private connections: Map<string, VoiceConnection> = new Map()
  private activeMonitors: Map<
    string,
    { channel: BaseGuildVoiceChannel, monitor: AudioMonitor }
  > = new Map()

  // Track event listeners for cleanup
  private connectionListeners: Map<string, {
    stateChange: (oldState: any, newState: any) => Promise<void>
    error: (error: Error) => void
    speakingStart: (userId: string) => void
    speakingEnd: (userId: string) => void
  }> = new Map()

  constructor(client: DiscordClient, airiClient: AiriClient) {
    super()
    this.client = client
    this.airiClient = airiClient
  }

  handleVoiceConnectionStateChange(channel: BaseGuildVoiceChannel, connection: VoiceConnection): (oldState: VoiceConnectionState, newState: VoiceConnectionState) => Promise<void> {
    return async (oldState, newState) => {
      this.logger.withFields({ old: oldState.status, new: newState.status }).log(
        `Voice connection state changed from ${oldState.status} to ${newState.status}`,
      )

      if (newState.status === VoiceConnectionStatus.Destroyed) {
        this.connections.delete(channel.id)
      }
      else if (!this.connections.has(channel.id) && (newState.status === VoiceConnectionStatus.Ready || newState.status === VoiceConnectionStatus.Signalling)) {
        this.connections.set(channel.id, connection)
      }
      else if (newState.status === VoiceConnectionStatus.Disconnected) {
        this.logger.log('Handling disconnection...')

        try {
        // Try to reconnect if disconnected
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ])
          // Seems to be reconnecting to a new channel
          this.logger.log('Reconnecting to channel...')
        }
        catch (e) {
        // Seems to be a real disconnect, destroy and cleanup
          this.logger.log(`Disconnection confirmed - cleaning up...${e}`)
          connection.destroy()
          this.connections.delete(channel.id)
        }
      }
    }
  }

  handleVoiceConnectionError(error: unknown) {
    this.logger.withError(error).log('Voice connection error')
    // Don't immediately destroy - let the state change handler deal with it
    this.logger.log('Connection error - will attempt to recover...')
  }

  handleAudioReceiveStreamStart(channel: BaseGuildVoiceChannel): (userId: string) => Promise<void> {
    return async (userId) => {
      let user = channel.members.get(userId)
      if (!user) {
        try {
          user = await channel.guild.members.fetch(userId)
        }
        catch (error) {
          this.logger.withError(error).error('Failed to fetch user')
        }
      }
      if (user && !user?.user.bot) {
        this.logger.log(`User speaking: ${user.displayName}`)
        this.monitorMember(user as GuildMember, channel.id)
        this.streams.get(userId)?.emit('speakingStarted')
      }
    }
  }

  handleAudioReceiveStreamEnd(channel: BaseGuildVoiceChannel): (userId: string) => void {
    return async (userId: string) => {
      const user = channel.members.get(userId)
      if (!user?.user.bot) {
        this.logger.log(`User stopped speaking: ${user.displayName}`)
        this.streams.get(userId)?.emit('speakingStopped')
      }
    }
  }

  async joinChannel(interaction: ChatInputCommandInteraction<CacheType>, channel: BaseGuildVoiceChannel) {
    const oldConnection = this.getVoiceConnection(
      channel.guildId as string,
    )
    if (oldConnection) {
      try {
        oldConnection.destroy()
        // Remove all associated streams and monitors
        this.streams.clear()
        this.activeMonitors.clear()
      }
      catch (error) {
        this.logger.withError(error).log('Error leaving voice channel')
      }
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator as any,
      selfDeaf: false,
      selfMute: false,
      group: this.client.user.id,
    })

    try {
      // Wait for either Ready or Signalling state
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Ready, 20_000),
        entersState(connection, VoiceConnectionStatus.Signalling, 20_000),
      ])

      // Log connection success
      this.logger.withField('state', connection.state.status).log('Voice connection established in state')
      await interaction.reply(`Joined: ${channel.name}.`)

      // Set up ongoing state change monitoring
      connection.on('stateChange', this.handleVoiceConnectionStateChange(channel, connection))
      connection.on('error', this.handleVoiceConnectionError)

      // Store the connection
      this.connections.set(channel.id, connection)

      connection.receiver.speaking.on('start', this.handleAudioReceiveStreamStart(channel))
      connection.receiver.speaking.on('end', this.handleAudioReceiveStreamEnd(channel))

      // Continue with voice state modifications
      await setSelfVoice(this.logger, channel.guild.members.me)
    }
    catch (error) {
      this.logger.log('Failed to establish voice connection:', error)

      connection.destroy()
      this.connections.delete(channel.id)
      throw error
    }
  }

  private getVoiceConnection(guildId: string) {
    const connections = getVoiceConnections(this.client.user.id)
    if (!connections) {
      this.logger.warn('No voice connections found')
      return
    }
    const connection = [...connections.values()].find(
      connection => connection.joinConfig.guildId === guildId,
    )
    if (!connection) {
      this.logger.warn('No voice connection found for guild')
    }

    return connection
  }

  private async monitorMember(
    member: GuildMember,
    channelId: string,
  ) {
    const userId = member?.id
    const connection = this.getVoiceConnection(member?.guild?.id)
    const receiveStream = connection?.receiver.subscribe(userId, {
      autoDestroy: true,
      emitClose: true,
    })
    if (!receiveStream) {
      this.logger.warn('No voice data received')
      return
    }

    const opusDecoder = new OpusDecoder(DECODE_SAMPLE_RATE, 1)
    const volumeBuffer: number[] = []
    const VOLUME_WINDOW_SIZE = 30
    const SPEAKING_THRESHOLD = 0.05

    const dataHandler = (pcmData: Buffer) => {
      // Monitor the audio volume while the agent is speaking.
      // If the average volume of the user's audio exceeds the defined threshold, it indicates active speaking.
      // When active speaking is detected, stop the agent's current audio playback to avoid overlap.

      if (this.activeAudioPlayer) {
        const samples = new Int16Array(pcmData.buffer, pcmData.byteOffset, pcmData.length / 2)
        const maxAmplitude = Math.max(...samples.map(Math.abs)) / 32768
        volumeBuffer.push(maxAmplitude)

        if (volumeBuffer.length > VOLUME_WINDOW_SIZE) {
          volumeBuffer.shift()
        }

        const avgVolume
          = volumeBuffer.reduce((sum, v) => sum + v, 0) / VOLUME_WINDOW_SIZE

        if (avgVolume > SPEAKING_THRESHOLD) {
          volumeBuffer.length = 0
          this.cleanupAudioPlayer(this.activeAudioPlayer)
          this.processingVoice = false
        }
      }
    }

    this.streams.set(userId, opusDecoder)
    this.connections.set(userId, connection as VoiceConnection)

    const errorHandler = err => this.logger.withError(err).error('Opus decoding error')
    const streamCloseHandler = () => {
      this.logger.withField('displayName', member?.displayName).log('Voice stream closed')

      this.streams.delete(userId)
      this.connections.delete(userId)
    }
    const closeHandler = () => {
      this.logger.withField('displayName', member?.displayName).log('Opus decoder closed')

      opusDecoder.removeListener('data', dataHandler)
      opusDecoder.removeListener('error', errorHandler)
      opusDecoder.removeListener('close', closeHandler)
      receiveStream?.removeListener('close', streamCloseHandler)
    }

    opusDecoder.on('data', dataHandler)
    opusDecoder.on('error', errorHandler)
    opusDecoder.on('close', closeHandler)
    receiveStream?.on('close', streamCloseHandler)

    pipeline(receiveStream, opusDecoder, (err) => {
      if (!err)
        return

      // A decode error ends this listener only. The bot keeps running and the next
      // speech of the user starts a new monitor.
      this.logger.withError(err).error('Opus decoding pipeline error')
    })

    this.logger.log(`Monitoring user: ${member.displayName}`)
    await this.handleUserStream(userId, member, member.guild.id, channelId, opusDecoder)
  }

  leaveChannel(channel: BaseGuildVoiceChannel) {
    const connection = this.connections.get(channel.id)

    if (connection) {
      // Remove event listeners to prevent memory leaks
      const listeners = this.connectionListeners.get(channel.id)
      if (listeners) {
        connection.off('stateChange', listeners.stateChange)
        connection.off('error', listeners.error)
        connection.receiver.speaking.off('start', listeners.speakingStart)
        connection.receiver.speaking.off('end', listeners.speakingEnd)
        this.connectionListeners.delete(channel.id)
      }

      connection.destroy()
      this.connections.delete(channel.id)
    }

    // Stop monitoring all members in this channel
    for (const [memberId, monitorInfo] of this.activeMonitors) {
      if (monitorInfo.channel.id === channel.id && memberId !== this.client.user?.id) {
        this.stopMonitoringMember(memberId)
      }
    }

    this.logger.log(`Left voice channel: ${channel.name} (${channel.id})`)
  }

  stopMonitoringMember(memberId: string) {
    const monitorInfo = this.activeMonitors.get(memberId)
    if (!monitorInfo) {
      return
    }

    monitorInfo.monitor.stop()
    this.activeMonitors.delete(memberId)
    this.streams.delete(memberId)
    this.logger.log(`Stopped monitoring user ${memberId}`)
  }

  async debouncedProcessTranscription(
    userId: string,
    member: GuildMember,
    guildId: string,
    channelId: string,
  ) {
    const DEBOUNCE_TRANSCRIPTION_THRESHOLD = 1500 // wait for 1.5 seconds of silence

    if (this.activeAudioPlayer?.state?.status === 'idle') {
      this.logger.log('Cleaning up idle audio player.')
      this.cleanupAudioPlayer(this.activeAudioPlayer)
    }
    if (this.activeAudioPlayer || this.processingVoice) {
      const state = this.userStates.get(userId)
      if (state) {
        state.buffers.length = 0
        state.totalLength = 0
      }
      return
    }
    if (this.transcriptionTimeout) {
      clearTimeout(this.transcriptionTimeout)
    }

    this.transcriptionTimeout = setTimeout(async () => {
      this.processingVoice = true
      try {
        await this.processTranscription(userId, member, guildId, channelId)
        // Clean all users' previous buffers
        this.userStates.forEach((state, _) => {
          state.buffers.length = 0
          state.totalLength = 0
        })
      }
      finally {
        this.processingVoice = false
      }
    }, DEBOUNCE_TRANSCRIPTION_THRESHOLD)
  }

  private async handleUserStream(
    userId: string,
    member: GuildMember,
    guildId: string,
    channelId: string,
    audioStream: Readable,
  ) {
    this.logger.log(`Starting audio monitor for user: ${userId}`)

    if (!this.userStates.has(userId)) {
      this.userStates.set(userId, {
        buffers: [],
        totalLength: 0,
        lastActive: Date.now(),
        transcriptionText: '',
      })
    }

    const state = this.userStates.get(userId)

    const processBuffer = async (buffer: Buffer) => {
      try {
        state!.buffers.push(buffer)
        state!.totalLength += buffer.length
        state!.lastActive = Date.now()

        this.debouncedProcessTranscription(userId, member, guildId, channelId)
      }
      catch (error) {
        this.logger.withError(error).withField('userId', userId).error('Error processing buffer')
      }
    }

    const _ = new AudioMonitor(
      audioStream,
      10000000,
      () => {
        if (this.transcriptionTimeout)
          clearTimeout(this.transcriptionTimeout)
      },
      async (buffer) => {
        if (!buffer) {
          this.logger.error('Received empty buffer')
          return
        }

        await processBuffer(buffer)
      },
    )
  }

  private async processTranscription(
    userId: string,
    member: GuildMember,
    guildId: string,
    channelId: string,
  ) {
    const state = this.userStates.get(userId)
    if (!state || state.buffers.length === 0)
      return

    try {
      const inputBuffer = Buffer.concat(state.buffers, state.totalLength)

      state.buffers.length = 0 // Clear the buffers
      state.totalLength = 0

      // A cough, a click, or a single word is noise for the conversation. Each
      // segment starts a full turn, so very short ones would queue up replies.
      if (inputBuffer.length < MIN_SPEECH_BYTES) {
        this.logger.withField('bytes', inputBuffer.length).log('Ignoring a short speech segment')
        return
      }

      // Convert Opus to WAV
      const wavBuffer = await convertOpusToWav(inputBuffer)
      // A configured endpoint wins. Without one the local Whisper model runs, so a
      // voice channel needs no API key.
      const result = env.OPENAI_STT_API_KEY?.trim()
        ? await openaiTranscribe(wavBuffer)
        : await localTranscribe(wavBuffer)
      const transcriptionText = result

      if (transcriptionText && isValidTranscription(transcriptionText)) {
        state.transcriptionText += transcriptionText

        // A real sentence interrupts the running answer, the way a person stops
        // talking. A click or a cough never reaches this point.
        this.stopSpeaking(channelId)

        const discordContext = {
          channelId,
          guildId,
          guildMember: member,
        } satisfies Discord

        this.airiClient.send({
          type: 'input:text:voice',
          data: { transcription: transcriptionText, discord: discordContext },
        })

        // A voice channel is its own scene. Without a binding, the reply joins the owner's private session.
        this.airiClient.send({
          type: 'input:text',
          data: { text: transcriptionText, discord: discordContext, overrides: { binding: discordChannelBinding(channelId) } },
        })
      }
      if (state.transcriptionText.length) {
        this.cleanupAudioPlayer(this.activeAudioPlayer)
        const finalText = state.transcriptionText
        state.transcriptionText = ''

        this.logger.withField('transcription', finalText).log('Transcription complete')
      }
    }
    catch (error) {
      this.logger.withError(error).withField('userId', userId).error('Error processing transcription')
    }
  }

  async playAudioStream(userId: string, audioStream: Readable) {
    const connection = this.connections.get(userId)
    if (connection == null) {
      this.logger.log(`No connection for user ${userId}`)
      return
    }

    this.cleanupAudioPlayer(this.activeAudioPlayer)
    const audioPlayer = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    })

    this.activeAudioPlayer = audioPlayer
    connection.subscribe(audioPlayer)

    const audioStartTime = Date.now()
    const resource = createAudioResource(audioStream, {
      inputType: StreamType.Arbitrary,
    })

    audioPlayer.on('error', error => this.logger.withError(error).log('Audio player error'))
    audioPlayer.on('stateChange', (oldState: { status: string }, newState: { status: string }) => {
      this.logger.withFields({ from: oldState.status, to: newState.status }).log('Audio player state')

      if (newState.status === 'idle') {
        const idleTime = Date.now()
        this.logger.withField('elapsed', idleTime - audioStartTime).log(`Audio playback done`)
      }
    })

    audioPlayer.play(resource)

    // The queue waits for the end of the audio, not only for its start. A speaker
    // that returns at once would cut every sentence with the next one.
    await new Promise<void>((resolve) => {
      audioPlayer.once('idle', () => resolve())
      audioPlayer.once('error', () => resolve())
    })
  }

  /** Tells whether the bot sits in this voice channel. */
  hasConnection(channelId: string) {
    return this.connections.has(channelId)
  }

  /**
   * Speaks a text into a voice channel.
   *
   * The text goes to the local TTS bridge of this setup, so a voice reply uses the
   * same voice as a chat reply. Without a bridge the call returns false and the
   * caller keeps the text only.
   *
   * Replies queue up. A second reply waits for the first, because one player for
   * the channel would cut the sentence that is still playing.
   */
  async speak(channelId: string, text: string) {
    if (!this.connections.has(channelId))
      return false

    const generation = this.speechGeneration

    // The audio loads now, so the next sentence is ready while this one plays. The
    // order of the queue stays the order of the call.
    const audioPromise = this.requestAudio(text)

    const play = async () => {
      const audio = await audioPromise
      if (!audio || generation !== this.speechGeneration)
        return

      await this.playAudioStream(channelId, Readable.from(audio))
    }

    this.speechQueue = this.speechQueue.catch(() => undefined).then(play)
    await this.speechQueue

    return true
  }

  /** Loads the spoken audio of a text. It returns null when the bridge fails. */
  private async requestAudio(text: string): Promise<Buffer | null> {
    const url = env.AIRI_TTS_URL?.trim() || 'http://127.0.0.1:5050/v1/audio/speech'
    const voice = env.AIRI_TTS_VOICE?.trim() || 'Ava'

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'tts-1', input: text, voice }),
      })

      if (!response.ok) {
        this.logger.withField('status', response.status).log('TTS bridge returned no audio')
        return null
      }

      // The audio is buffered, because ffmpeg reads a plain stream more reliably
      // than a web stream from fetch.
      const audio = Buffer.from(await response.arrayBuffer())
      if (audio.length === 0) {
        this.logger.log('TTS bridge returned an empty file')
        return null
      }

      this.logger.withField('length', text.length).withField('bytes', audio.length).log('Speaking in the voice channel')
      return audio
    }
    catch (error) {
      this.logger.withError(error as Error).log('TTS request failed')
      return null
    }
  }

  /** Stops the running sentence and drops the queued ones. */
  stopSpeaking(channelId: string) {
    const hadReply = this.streamedReplies.has(channelId) || this.activeAudioPlayer !== null

    this.speechGeneration += 1
    this.speechQueue = Promise.resolve()
    this.streamedReplies.delete(channelId)

    if (this.activeAudioPlayer)
      this.cleanupAudioPlayer(this.activeAudioPlayer)

    // Nothing was spoken, so nothing can be interrupted. Marking a reply here would
    // mute the answer that starts next.
    if (!hadReply)
      return

    this.cancelledReplies.add(channelId)

    // A turn that never reports its end must not mute the next reply forever.
    const timer = setTimeout(() => this.cancelledReplies.delete(channelId), 15_000)
    timer.unref?.()
  }

  /** Speaks the finished sentences of a reply that the model still writes. */
  streamReply(channelId: string, literal: string) {
    if (!this.connections.has(channelId))
      return

    // The model keeps writing after an interruption. Its remaining text stays
    // unsaid until the next reply starts.
    if (this.cancelledReplies.has(channelId))
      return

    const pending = `${this.streamedReplies.get(channelId) ?? ''}${literal}`
    const { sentences, rest } = takeSentences(pending)
    this.streamedReplies.set(channelId, rest)

    for (const sentence of sentences)
      void this.speak(channelId, sentence)
  }

  /**
   * Speaks the rest of a reply when the turn ends.
   *
   * Without streamed text the whole reply is spoken, so a channel that gets no
   * stream events keeps its voice.
   */
  finishReply(channelId: string, text: string) {
    // An interrupted reply stays unsaid. Speaking it now would repeat the answer
    // that the owner already stopped.
    if (this.cancelledReplies.delete(channelId))
      return

    const streamed = this.streamedReplies.get(channelId)
    this.streamedReplies.delete(channelId)

    // No stream at all: the whole reply is still unsaid.
    if (streamed === undefined) {
      void this.speak(channelId, text)
      return
    }

    // The stream spoke every block already. Speaking the reply again would repeat it.
    const rest = streamed.trim()
    if (rest.length > 1)
      void this.speak(channelId, rest)
  }

  cleanupAudioPlayer(audioPlayer: AudioPlayer) {
    if (!audioPlayer)
      return

    audioPlayer.stop()
    audioPlayer.removeAllListeners()
    if (audioPlayer === this.activeAudioPlayer) {
      this.activeAudioPlayer = null
    }
  }

  async handleJoinChannelCommand(interaction: ChatInputCommandInteraction<CacheType>) {
    try {
      const currVoiceChannel = (interaction.member as GuildMember).voice.channel
      if (!currVoiceChannel) {
        return await interaction.reply('Please join a voice channel first.')
      }

      await this.joinChannel(interaction, currVoiceChannel)
    }
    catch (error) {
      this.logger.withError(error).log('Error joining voice channel')
    }
  }

  async handleLeaveChannelCommand(interaction: any) {
    const connection = this.getVoiceConnection(interaction.guildId as any)

    if (!connection) {
      await interaction.reply('Not currently in a voice channel.')
      return
    }

    try {
      connection.destroy()
      await interaction.reply('Left the voice channel.')
    }
    catch (error) {
      this.logger.withError(error).log('Error leaving voice channel')

      await interaction.reply('Failed to leave the voice channel.')
    }
  }
}
