import { createPublicKey, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { collectDiscordMarket, isDiscordId, requestJson, savePublishedMarket } from './discord-currency-prices.mjs'

const selectId = 'poe2-market-section'
const privateSelectId = 'poe2-market-private-section'
const hourMs = 3_600_000
const signatureWindowMs = 5 * 60_000
const maxBodyBytes = 64 * 1024
const noMentions = { parse: [] }
const ephemeral = 1 << 6

function sectionMenu(sections, customId, selected) {
  return [{ type: 1, components: [{
    type: 3,
    custom_id: customId,
    placeholder: 'Выбрать раздел рынка',
    options: sections.map(({ type, name }) => ({ label: name, value: type, default: type === selected })),
  }] }]
}

export async function writeMarketPanel(market, { channelId, messageId, token, fetch = globalThis.fetch }) {
  if (!isDiscordId(channelId) || (messageId && !isDiscordId(messageId))) {
    throw new Error('Проверь ID канала и сообщения приложения Discord.')
  }
  const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`)
  if (messageId) url.pathname += `/${messageId}`
  const card = { ...market.card, description: `${market.card.description}\n\n${market.checkedLine}` }
  const payload = { content: '', embeds: [card], components: sectionMenu(market.sections, selectId), allowed_mentions: noMentions }
  if (!messageId) Object.assign(payload, { nonce: `m:${channelId}`, enforce_nonce: true })
  const message = await requestJson(fetch, url, 'Discord-приложение', {
    method: messageId ? 'PATCH' : 'POST',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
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
  const fromPanel = data?.custom_id === selectId && interaction.message?.id === messageId
  const fromDetail = data?.custom_id === privateSelectId && (interaction.message?.flags & ephemeral) !== 0
  if (interaction?.type !== 3 || (interaction.channel_id ?? interaction.channel?.id) !== channelId
    || (!fromPanel && !fromDetail) || data.component_type !== 3
    || !Array.isArray(data.values) || data.values.length !== 1) {
    return { status: 400, body: { error: 'Unknown interaction' } }
  }
  const section = market?.sections.find(({ type }) => type === data.values[0])
  if (!section) return { status: 200, body: { type: 4, data: {
    content: 'Котировки раздела пока недоступны. Попробуй чуть позже.', flags: ephemeral, allowed_mentions: noMentions,
  } } }
  const reply = {
    allowed_mentions: noMentions,
    components: sectionMenu(market.sections, privateSelectId, section.type),
    embeds: [{
      title: `PoE 2 · ${section.name}`,
      color: market.card.color,
      description: [market.leagueLine, '', ...market.reference, '', ...section.rows, '', market.checkedLine].join('\n'),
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
    const next = await collectDiscordMarket({ contact: env.POE_NINJA_CONTACT, emojiIdsJson: env.DISCORD_EMOJI_IDS, historyPath })
    const id = await writeMarketPanel(next, { token, channelId, messageId })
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
