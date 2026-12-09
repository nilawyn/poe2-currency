import { createPublicKey, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { collectDiscordMarket, fitMarketRows, isDiscordId, marketEmojiNames, readEmojiIds, requestJson, savePublishedMarket } from './discord-currency-prices.mjs'

const panelSectionId = 'poe2-market-section'
const privateSectionId = 'poe2-market-private-section'
const discordApi = 'https://discord.com/api/v10'
const hourMs = 3_600_000
const signatureWindowMs = 5 * 60_000
const maxBodyBytes = 64 * 1024
const noMentions = { parse: [] }
const ephemeral = 1 << 6

function sectionButtons(sections, customId, selected) {
  const buttons = sections.map(({ type, name }) => ({
    type: 2, custom_id: `${customId}:${type}`, label: name, style: type === selected ? 1 : 2,
  }))
  const rowCount = Math.ceil(buttons.length / 5)
  return Array.from({ length: rowCount }, (_, index) => {
    const start = Math.ceil(index * buttons.length / rowCount)
    const end = Math.ceil((index + 1) * buttons.length / rowCount)
    return { type: 1, components: buttons.slice(start, end) }
  })
}

function botHeaders(token, contact) {
  const clientUrl = new URL(URL.canParse(contact) ? contact : `mailto:${contact}`).href
  return { Authorization: `Bot ${token}`, 'User-Agent': `DiscordBot (${clientUrl}, 1.0)` }
}

export async function resolveMarketEmojiIds({ channelId, token, contact, emojiIdsJson, fetch = globalThis.fetch }) {
  const configured = readEmojiIds(emojiIdsJson)
  const hasMirror = configured.mirror || configured.mirrorofkalandra
  const missing = marketEmojiNames.filter(name => !configured[name] && !(hasMirror && name.startsWith('mirror')))
  if (!missing.length) return configured
  const headers = botHeaders(token, contact)
  try {
    const channel = await requestJson(fetch, new URL(`${discordApi}/channels/${channelId}`), 'Discord (канал)', { headers })
    if (!isDiscordId(channel?.guild_id)) return configured
    const emojis = await requestJson(fetch, new URL(`${discordApi}/guilds/${channel.guild_id}/emojis`), 'Discord (эмодзи)', { headers })
    if (!Array.isArray(emojis)) return configured
    const found = emojis.filter(emoji => missing.includes(emoji?.name) && emoji.available !== false && isDiscordId(emoji.id))
    return { ...Object.fromEntries(found.map(({ name, id }) => [name, id])), ...configured }
  } catch (error) {
    console.warn(`Discord · эмодзи сервера: ${error.message}`)
    return configured
  }
}

export async function writeMarketPanel(market, { channelId, messageId, token, contact, fetch = globalThis.fetch }) {
  if (!isDiscordId(channelId) || (messageId && !isDiscordId(messageId))) {
    throw new Error('Проверь ID канала и сообщения приложения Discord.')
  }
  const url = new URL(`${discordApi}/channels/${channelId}/messages`)
  if (messageId) url.pathname += `/${messageId}`
  const card = { ...market.card, description: `${market.card.description}\n\n${market.checkedLine}` }
  const payload = { content: '', embeds: [card], components: sectionButtons(market.sections, panelSectionId), allowed_mentions: noMentions }
  if (!messageId) Object.assign(payload, { nonce: `m:${channelId}`, enforce_nonce: true })
  const message = await requestJson(fetch, url, 'Discord-приложение', {
    method: messageId ? 'PATCH' : 'POST',
    headers: { ...botHeaders(token, contact), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!isDiscordId(message?.id)) throw new Error('Discord-приложение: ответ без ID сообщения.')
  return message.id
}

function marketInteraction(body, headers, { publicKey, channelId, messageId, market, now = Date.now }) {
  const timestamp = headers['x-signature-timestamp']
  const signature = headers['x-signature-ed25519']
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)
    || Math.abs(now() - Number(timestamp) * 1000) > signatureWindowMs
    || typeof signature !== 'string' || !/^[\da-f]{128}$/i.test(signature)
    || !verify(null, Buffer.concat([Buffer.from(timestamp), body]), publicKey, Buffer.from(signature, 'hex'))) {
    return { status: 401, body: { error: 'Invalid signature' } }
  }
  let interaction
  try {
    interaction = JSON.parse(body.toString('utf8'))
  } catch {
    return { status: 400, body: { error: 'Invalid JSON' } }
  }
  if (interaction?.type === 1) return { status: 200, body: { type: 1 } }
  const data = interaction?.data
  const customId = typeof data?.custom_id === 'string' ? data.custom_id : ''
  const [scope, buttonType] = customId.split(':')
  // Previously opened private cards may still carry a select component.
  const selected = data?.component_type === 2 ? buttonType
    : data?.component_type === 3 && customId === scope && Array.isArray(data.values) && data.values.length === 1 ? data.values[0]
    : undefined
  const fromPanel = scope === panelSectionId && interaction.message?.id === messageId
  const fromDetail = scope === privateSectionId && (interaction.message?.flags & ephemeral) !== 0
  if (interaction?.type !== 3 || (interaction.channel_id ?? interaction.channel?.id) !== channelId
    || (!fromPanel && !fromDetail) || typeof selected !== 'string') {
    return { status: 400, body: { error: 'Unknown interaction' } }
  }
  const section = market?.sections.find(({ type }) => type === selected)
  if (!section) return { status: 200, body: { type: 4, data: {
    content: 'Котировки раздела пока недоступны. Попробуй чуть позже.', flags: ephemeral, allowed_mentions: noMentions,
  } } }
  const intro = [market.leagueLine, '', ...market.reference].join('\n')
  const rows = fitMarketRows(section.rows, 4_096 - intro.length - market.checkedLine.length - 4)
  const reply = {
    allowed_mentions: noMentions,
    components: sectionButtons(market.sections, privateSectionId, section.type),
    embeds: [{
      title: `PoE 2 · ${section.name}`,
      color: market.card.color,
      description: `${intro}\n\n${rows}\n\n${market.checkedLine}`,
    }],
  }
  return { status: 200, body: fromDetail ? { type: 7, data: reply } : { type: 4, data: { ...reply, flags: ephemeral } } }
}

export function createMarketServer(settings, getMarket) {
  return createServer({ headersTimeout: 5_000, requestTimeout: 10_000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/interactions') {
      response.writeHead(404).end()
      return
    }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBodyBytes) {
          response.writeHead(413, { Connection: 'close' }).end()
          return
        }
        chunks.push(chunk)
      }
      const { status, body } = marketInteraction(Buffer.concat(chunks, size), request.headers, { ...settings, market: getMarket() })
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    } catch {
      response.writeHead(500).end()
    }
  })
}

function parsePublicKey(value) {
  if (typeof value !== 'string' || !/^[\da-f]{64}$/i.test(value)) {
    throw new Error('Укажи DISCORD_PUBLIC_KEY из настроек Discord-приложения.')
  }
  // Discord provides the raw Ed25519 key. Node's SPKI format wraps those 32 bytes.
  const key = Buffer.from(`302a300506032b6570032100${value}`, 'hex')
  return createPublicKey({ key, format: 'der', type: 'spki' })
}

async function main(env, publish) {
  const token = env.DISCORD_BOT_TOKEN
  const channelId = env.DISCORD_MARKET_CHANNEL_ID
  const messageId = env.DISCORD_MARKET_MESSAGE_ID
  if (!token || !isDiscordId(channelId)) throw new Error('Укажи DISCORD_BOT_TOKEN и DISCORD_MARKET_CHANNEL_ID.')
  if (!env.POE_NINJA_CONTACT) throw new Error('Укажи POE_NINJA_CONTACT (URL профиля или адрес для связи).')
  if (publish ? Boolean(messageId) : !isDiscordId(messageId)) {
    throw new Error(publish ? 'Карточка уже задана через DISCORD_MARKET_MESSAGE_ID.'
      : 'Укажи DISCORD_MARKET_MESSAGE_ID после первой публикации с --publish.')
  }
  const historyPath = env.DISCORD_MARKET_HISTORY_PATH || '.tmp/discord-app-market-history.json'
  let market
  async function refresh() {
    const contact = env.POE_NINJA_CONTACT
    const emojiIds = await resolveMarketEmojiIds({ token, channelId, contact, emojiIdsJson: env.DISCORD_EMOJI_IDS })
    const next = await collectDiscordMarket({ contact, emojiIdsJson: JSON.stringify(emojiIds), historyPath })
    const id = await writeMarketPanel(next, { token, channelId, messageId, contact })
    market = next
    await savePublishedMarket(historyPath, next)
    return id
  }
  if (publish) {
    console.log(`DISCORD_MARKET_MESSAGE_ID=${await refresh()}`)
    return
  }

  const port = Number(env.PORT || 3000)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Укажи корректный PORT для сервера Discord.')
  const publicKey = parsePublicKey(env.DISCORD_PUBLIC_KEY)
  const server = createMarketServer({ publicKey, channelId, messageId }, () => market)
  async function refreshOnSchedule() {
    const started = Date.now()
    try {
      await refresh()
    } catch (error) {
      console.error(`Discord · обновление котировок: ${error.message}`)
    } finally {
      setTimeout(refreshOnSchedule, Math.max(0, hourMs - (Date.now() - started)))
    }
  }
  server.listen(port, '0.0.0.0', () => {
    console.log(`Discord: обработчик /interactions слушает порт ${port}.`)
    void refreshOnSchedule()
  })
}

if (import.meta.main) {
  try {
    await main(process.env, process.argv.includes('--publish'))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
