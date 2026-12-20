import type { MineflayerPlugin } from '../libs/mineflayer'
import type { CognitiveEngineOptions, MineflayerWithAgents } from './types'

import { config } from '../composables/config'
import { DebugService } from '../debug'
import { McpReplServer } from '../debug/mcp-repl-server'
import { ChatMessageHandler } from '../libs/mineflayer'
import { createAgentContainer } from './container'

/** Minecraft shows chat lines up to 256 characters. */
const MINECRAFT_CHAT_LIMIT = 240

/**
 * Posts an AIRI reply into the world chat.
 *
 * Newlines become spaces and a long reply is cut at a word boundary, because a
 * Minecraft chat line holds 256 characters.
 */
async function sendToMinecraftChat(bot: { bot: { chat: (message: string) => void } }, content: string) {
  const text = content.replace(/\s+/g, ' ').trim()
  const parts: string[] = []
  let rest = text

  while (rest.length > MINECRAFT_CHAT_LIMIT) {
    let cut = rest.lastIndexOf(' ', MINECRAFT_CHAT_LIMIT)
    if (cut < 60)
      cut = MINECRAFT_CHAT_LIMIT
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest)
    parts.push(rest)

  for (const part of parts) {
    bot.bot.chat(part)
    await new Promise(resolve => setTimeout(resolve, 400))
  }
}

export function CognitiveEngine(options: CognitiveEngineOptions): MineflayerPlugin {
  let container: ReturnType<typeof createAgentContainer>
  let spawnHandler: (() => void) | null = null
  let mcpReplServer: McpReplServer | null = null
  let started = false

  return {
    async created(bot) {
      // Create container and get required services
      container = createAgentContainer(options.airiClient)

      const { perceptionPipeline, brain, reflexManager, taskExecutor, airiBridge, minecraftContextService, logger } = await container.resolve(
        'perceptionPipeline',
        'brain',
        'reflexManager',
        'taskExecutor',
        'airiBridge',
        'minecraftContextService',
        'logger',
      )
      const debugService = DebugService.getInstance()

      airiBridge.init()
      minecraftContextService.init()

      if (config.debug.mcp) {
        mcpReplServer = new McpReplServer(brain)
        mcpReplServer.start()
      }

      debugService.onCommand('request_repl_state', () => {
        debugService.emit('debug:repl_state', brain.getReplState())
      })

      debugService.onCommand('request_conversation', () => {
        brain.broadcastConversationState()
      })

      debugService.onCommand('execute_repl', async (command) => {
        if (command.type !== 'execute_repl')
          return

        const code = command.payload?.code
        if (typeof code !== 'string') {
          debugService.emit('debug:repl_result', {
            source: 'manual',
            code: '',
            logs: [],
            actions: [],
            error: 'Invalid REPL request: code must be a string',
            durationMs: 0,
            timestamp: Date.now(),
          })
          return
        }

        const result = await brain.executeDebugRepl(code)
        debugService.emit('debug:repl_result', result)
      })

      // Initialize task executor with mineflayer instance
      taskExecutor.setMineflayer(bot)
      await taskExecutor.initialize()

      // Type conversion
      const botWithAgents = bot as unknown as MineflayerWithAgents
      botWithAgents.reflexManager = reflexManager

      const startCognitive = async () => {
        if (started)
          return
        started = true

        // Initialize layers
        reflexManager.init(botWithAgents)
        brain.init(botWithAgents)

        // The container builds a service on its first resolve, so the rule engine starts here, before perception.
        await container.resolve('ruleEngine')

        // Initialize perception pipeline (raw events + detectors)
        perceptionPipeline.init(botWithAgents)

        bot.onTick('tick', () => {
          // Empty listener
        })

        // NOTICE: EventBus trace forwarding disabled - trace logs removed to reduce noise
        // All events from EventBus were being forwarded to DebugService as trace events,
        // causing thousands of 'raw:sighted:entity_moved' entries in the logs.
        // Conscious layer (LLM) events are still logged separately.

        // Set message handling via EventBus
        const chatHandler = new ChatMessageHandler(bot.username)
        bot.bot.on('chat', (username, message) => {
          if (chatHandler.isBotMessage(username)) {
            // The bot's own chat line — it must not react to its own messages.
            return
          }

          if (message.trim().toLowerCase() === '!pause') {
            const paused = brain.togglePaused()
            bot.bot.chat(`[debug] Cognitive engine ${paused ? 'paused' : 'resumed'} (by ${username}).`)
            return
          }

          // Player chat is answered by AIRI herself. The line goes to the AIRI chat
          // as a message in a session bound to this player, and her reply comes back
          // as output:gen-ai:chat:message. The cognitive brain stays for actions.
          const payload = {
            text: message,
            textRaw: message,
            overrides: {
              messagePrefix: `(From Minecraft player ${username} in the shared world): `,
              binding: `minecraft:player:${username}`,
            },
            // A marker for the answer, like the discord context of the Discord bot.
            minecraft: { username },
          }
          options.airiClient.send({ type: 'input:text', data: payload })
        })

        // AIRI answers the player chat. Her message is posted into the world chat.
        options.airiClient.onEvent('output:gen-ai:chat:message', (event) => {
          const data = event.data as {
            'message'?: { content?: string }
            'gen-ai:chat'?: { input?: { data?: { minecraft?: { username?: string } } } }
          }
          const content = data.message?.content?.trim()
          if (!content || !data['gen-ai:chat']?.input?.data?.minecraft)
            return

          void sendToMinecraftChat(bot, content)
        })
      }

      if (bot.bot.entity) {
        await startCognitive()
      }
      else {
        spawnHandler = () => {
          void startCognitive().catch(error => logger.errorWithError('Failed to start the cognitive engine', error))
        }
        bot.bot.once('spawn', spawnHandler)
      }
    },

    async beforeCleanup(bot) {
      if (mcpReplServer) {
        mcpReplServer.stop()
        mcpReplServer = null
      }

      if (container) {
        const { minecraftContextService, airiBridge, brain, taskExecutor, perceptionPipeline, ruleEngine, reflexManager } = await container.resolve(
          'minecraftContextService',
          'airiBridge',
          'brain',
          'taskExecutor',
          'perceptionPipeline',
          'ruleEngine',
          'reflexManager',
        )
        minecraftContextService.destroy()
        airiBridge.destroy()
        brain.destroy()
        await taskExecutor.destroy()
        perceptionPipeline.destroy()
        ruleEngine.destroy()
        reflexManager.destroy()
      }

      if (spawnHandler) {
        bot.bot.off('spawn', spawnHandler)
        spawnHandler = null
      }
      started = false

      bot.bot.removeAllListeners('chat')
    },
  }
}
