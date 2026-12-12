/**
 * The conversation binding of a Discord channel.
 *
 * Every binding owns one persistent conversation in AIRI. The version starts a
 * new conversation without deleting the old one, so an experiment can begin with
 * a short history. Raise the version to start over again.
 */
export const DISCORD_SESSION_VERSION = 2

export function discordChannelBinding(channelId: string) {
  return `discord:channel:${channelId}:v${DISCORD_SESSION_VERSION}`
}
