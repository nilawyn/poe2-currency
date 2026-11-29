const economy = 'https://poe.ninja/poe2/api/economy'
const marketPage = 'https://poe.ninja/poe2/economy'
const divineIconUrl = 'https://cdn.poe2db.tw/image/Art/2DItems/Currency/CurrencyModValues.webp'
const quoteUnits = { divine: 'Divine', chaos: 'Chaos', exalted: 'Exalted' }
const emojiNames = ['mirror', ...Object.keys(quoteUnits)]
const currencies = [
  ['annul', 'Orb of Annulment'],
  ['vaal', 'Vaal Orb'],
  ['chance', 'Orb of Chance'],
  ['greater-jewellers-orb', "Greater Jeweller's Orb"],
  ['perfect-jewellers-orb', "Perfect Jeweller's Orb"],
]
const numberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
const formatAmount = value => value < 0.01 ? '< 0,01' : numberFormat.format(value)
const isPrice = value => Number.isFinite(value) && value > 0
const isMessageId = value => typeof value === 'string' && /^\d{17,20}$/.test(value)
const isDiscordId = value => typeof value === 'string' && /^\d{17,20}$/.test(value)

function readEmojiIds(json) {
  if (!json) return {}
  let ids
  try {
    ids = JSON.parse(json)
  } catch {
    throw new Error('DISCORD_EMOJI_IDS: ожидается JSON с ID эмодзи.')
  }
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)
    || !Object.entries(ids).every(([name, id]) => emojiNames.includes(name) && isDiscordId(id))) {
    throw new Error('DISCORD_EMOJI_IDS: используй ключи mirror, divine, chaos, exalted и числовые ID в кавычках.')
  }
  return ids
}

async function requestJson(fetch, url, service, options) {
  let response
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  } catch {
    // The original error may expose the Discord webhook token in its URL.
    throw new Error(`${service}: ошибка соединения или истекло время ожидания.`)
  }
  if (!response.ok) {
    throw new Error(`${service}: HTTP ${response.status}.`)
  }
  return response.json().catch(() => { throw new Error(`${service}: некорректный JSON.`) })
}

function prices(overview) {
function prices(overview, quote) {
  const core = overview?.core
  if (typeof core?.primary !== 'string' || !core.primary || !Array.isArray(overview.lines) || !overview.lines.length) {
    throw new Error('poe.ninja: отсутствует обзор цен.')
  }
  const values = new Map(overview.lines.filter(line => isPrice(line?.primaryValue)).map(line => [line.id, line.primaryValue]))
  // core.rates gives units of the target currency per one unit of core.primary.
  function unitsPerPrimary(id) {
    if (id === core.primary) return 1
    const rate = core.rates?.[id]
    return isPrice(rate) ? rate : 1 / values.get(id)
  }

  const divine = unitsPerPrimary('divine')
  const chaos = unitsPerPrimary('chaos')
  const exalted = unitsPerPrimary('exalted')
  if (![divine, chaos, exalted].every(isPrice)) {
    throw new Error('poe.ninja: отсутствует курс Divine, Chaos или Exalted.')
  }

  const rows = currencies.flatMap(([id, name]) => {
    const price = values.get(id)
    if (!isPrice(price)) return []
    const inDivine = price * divine
    const inChaos = price * chaos
    const quote = inDivine >= 1 ? `${formatAmount(inDivine)} Divine`
      : inChaos >= 1 ? `${formatAmount(inChaos)} Chaos`
        : `${formatAmount(price * exalted)} Exalted`
    return [`${name} · **${quote}**`]
    const formatted = inDivine >= 1 ? quote(inDivine, 'divine')
      : inChaos >= 1 ? quote(inChaos, 'chaos')
        : quote(price * exalted, 'exalted')
    return [`${name} · **${formatted}**`]
  })
  return { divineInExalted: exalted / divine, divineInChaos: chaos / divine, chaosInExalted: exalted / chaos, rows }
  return {
    divineInExalted: exalted / divine,
    divineInChaos: chaos / divine,
    chaosInExalted: exalted / chaos,
    mirrorInDivine: values.get('mirror') * divine,
    rows,
  }
}

function discordWrite(fetch, url, method, payload) {
  return requestJson(fetch, url, 'Discord webhook', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }),
  })
}

async function marketCard(fetch, contact, now) {
async function marketCard(fetch, contact, now, emojiIds) {
  const sourceOptions = {
    headers: { Accept: 'application/json', 'User-Agent': `PoE2-Helper-Discord/1.0 (${contact})` },
  }
  const leagues = await requestJson(fetch, new URL(`${economy}/leagues`), 'poe.ninja (лиги)', sourceOptions)
  const league = Array.isArray(leagues) ? leagues[0] : undefined
  if (typeof league?.id !== 'string' || !league.id.trim() || typeof league.name !== 'string' || !league.name.trim()) {
    throw new Error('poe.ninja: текущая торговая лига недоступна.')
  }
  const marketUrl = new URL(`${economy}/exchange/current/overview`)
  marketUrl.search = new URLSearchParams({ league: league.id, type: 'Currency' }).toString()
  const overview = await requestJson(fetch, marketUrl, 'poe.ninja (цены)', sourceOptions)
  const { divineInExalted, divineInChaos, chaosInExalted, rows } = prices(overview)
  const emoji = id => emojiIds[id] ? `<:${id}:${emojiIds[id]}>` : ''
  const label = (id, name) => emojiIds[id] ? `${emoji(id)} ${name}` : name
  const quote = (value, id) => `${formatAmount(value)} ${emoji(id) || quoteUnits[id]}`
  const { divineInExalted, divineInChaos, chaosInExalted, mirrorInDivine, rows } = prices(overview, quote)
  const items = overview.items ?? overview.core.items
  const icon = Array.isArray(items) ? items.find(item => item?.id === 'divine')?.icon : undefined
  const thumbnail = typeof icon === 'string' && icon.startsWith('https://') ? icon : divineIconUrl
  const checkedAt = Math.floor(now() / 1000)

  return {
    title: 'PoE 2 · Рынок валют',
    color: 0xb89455,
    thumbnail: { url: thumbnail },
    description: [
      `Торговая лига · **${league.name}**`, '',
      `**1 Divine Orb ≈ ${formatAmount(divineInExalted)} Exalted · ${formatAmount(divineInChaos)} Chaos**`,
      `1 Chaos Orb ≈ ${formatAmount(chaosInExalted)} Exalted`, '',
      `**1 ${label('divine', 'Divine Orb')} ≈ ${quote(divineInExalted, 'exalted')} · ${quote(divineInChaos, 'chaos')}**`,
      `1 ${label('chaos', 'Chaos Orb')} ≈ ${quote(chaosInExalted, 'exalted')}`,
      ...(isPrice(mirrorInDivine) ? [`${label('mirror', 'Mirror of Kalandra')} · **${quote(mirrorInDivine, 'divine')}**`] : []), '',
      '**Валюты для крафта**', ...(rows.length ? rows : ['Цены пока недоступны.']), '',
      `Проверено · <t:${checkedAt}:R>`, `[Открыть рынок на poe.ninja](${marketPage})`,
    ].join('\n'),
  }
}

export async function updateDiscordPrices({
  webhook, messageId, publish = false, contact, fetch = globalThis.fetch, now = Date.now,
  webhook, messageId, publish = false, contact, emojiIdsJson, fetch = globalThis.fetch, now = Date.now,
}) {
  if (!URL.canParse(webhook)) throw new Error('Укажи корректный DISCORD_WEBHOOK_URL.')
  const discordUrl = new URL(webhook)
  if (discordUrl.origin !== 'https://discord.com' || !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(discordUrl.pathname)
    || discordUrl.username || discordUrl.password || discordUrl.search || discordUrl.hash) {
    throw new Error('Укажи URL из кнопки Copy Webhook URL в Discord.')
  }
  if (publish ? Boolean(messageId) : !isMessageId(messageId)) {
  if (publish ? Boolean(messageId) : !isDiscordId(messageId)) {
    throw new Error(publish
      ? 'DISCORD_MESSAGE_ID уже задан. Запусти обновление без --publish.'
      : 'Укажи DISCORD_MESSAGE_ID или явно запусти первую публикацию с --publish.')
  }
  if (!contact) throw new Error('Укажи POE_NINJA_CONTACT (URL профиля или адрес для связи).')
  const emojiIds = readEmojiIds(emojiIdsJson)

  if (publish) discordUrl.searchParams.set('wait', 'true')
  else discordUrl.pathname += `/messages/${messageId}`

  let card
  try {
    card = await marketCard(fetch, contact, now)
    card = await marketCard(fetch, contact, now, emojiIds)
  } catch (error) {
    if (!publish) {
      try {
        await discordWrite(fetch, discordUrl, 'PATCH', {
          content: '⚠️ Источник временно недоступен. Ниже — цены на момент последней успешной проверки.',
        })
      } catch (statusError) {
        throw new Error(`${error.message} ${statusError.message}`)
      }
    }
    throw error
  }

  const message = await discordWrite(fetch, discordUrl, publish ? 'POST' : 'PATCH', {
    content: '', embeds: [card],
  })
  if (!isMessageId(message?.id)) throw new Error('Discord webhook: ответ без ID сообщения. Проверь канал.')
  if (!isDiscordId(message?.id)) throw new Error('Discord webhook: ответ без ID сообщения. Проверь канал.')
  return message.id
}

if (import.meta.main) {
  try {
    const id = await updateDiscordPrices({
      webhook: process.env.DISCORD_WEBHOOK_URL,
      messageId: process.env.DISCORD_MESSAGE_ID,
      emojiIdsJson: process.env.DISCORD_EMOJI_IDS,
      publish: process.argv.includes('--publish'),
      contact: process.env.POE_NINJA_CONTACT,
    })
    console.log(`DISCORD_MESSAGE_ID=${id}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
