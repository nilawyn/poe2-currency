import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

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
const categories = [
  ['Abyss', 'Abyss'],
  ['Breach', 'Breach'],
  ['Ritual', 'Ritual'],
  ['Fragments', 'Fragments'],
  ['Idols', 'Idols'],
  ['Runes', 'Runes'],
  ['SoulCores', 'Soul Cores'],
]
const abyssOmens = new Set([
  'Omen of Abyssal Echoes', 'Omen of Light', 'Omen of Putrefaction',
  'Omen of Sinistral Necromancy', 'Omen of Dextral Necromancy',
  'Omen of the Blackblooded', 'Omen of the Liege', 'Omen of the Sovereign',
])
const hourMs = 3_600_000
const comparisonToleranceMs = 15 * 60_000
const wholeAmountFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })
const smallAmountFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const changeFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1, signDisplay: 'exceptZero' })
const isPrice = value => Number.isFinite(value) && value > 0
const isDiscordId = value => typeof value === 'string' && /^\d{17,20}$/.test(value)

function formatAmount(value) {
  if (value < 0.1) return '< 0,1'
  return (value >= 10 ? wholeAmountFormat : smallAmountFormat).format(value)
}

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

function readOverview(overview) {
  const core = overview?.core
  if (typeof core?.primary !== 'string' || !core.primary || !Array.isArray(overview.lines)) {
    throw new Error('poe.ninja: отсутствует обзор цен.')
  }
  const lines = overview.lines.filter(line => typeof line?.id === 'string' && line.id && isPrice(line.primaryValue))
  const values = new Map(lines.map(line => [line.id, line.primaryValue]))
  const items = new Map()
  for (const list of [core.items, overview.items]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item?.id === 'string') items.set(item.id, item)
    }
  }
  // core.rates gives units of the target currency per one unit of core.primary.
  function unitsPerPrimary(id) {
    if (id === core.primary) return 1
    const rate = core.rates?.[id]
    return isPrice(rate) ? rate : 1 / values.get(id)
  }
  return { primary: core.primary, lines, values, items, unitsPerPrimary }
}

function priceRows(values, { divine, chaos, exalted }, quote, label, quotePrice, change) {
  const currencyChange = id => change(`Currency:${id}`)

  const crafting = currencies.flatMap(([id, name]) => {
    const price = values.get(id)
    if (!isPrice(price)) return []
    return [{ price, text: `${name} · **${quotePrice(price)}**${currencyChange(id)}` }]
  }).sort((a, b) => b.price - a.price).map(row => row.text)

  const mirror = values.get('mirror')
  return [
    '**Основные валюты**',
    ...(isPrice(mirror) ? [`${label('mirror', 'Mirror of Kalandra')} · **${quote(mirror * divine, 'divine')}**${currencyChange('mirror')}`] : []),
    `${label('divine', 'Divine Orb')} · **${quote(exalted / divine, 'exalted')} · ${quote(chaos / divine, 'chaos')}**${currencyChange('divine')}`,
    `${label('chaos', 'Chaos Orb')} · **${quote(exalted / chaos, 'exalted')}**${currencyChange('chaos')}`,
    ...(crafting.length ? ['', '**Валюты для крафта**', ...crafting] : []),
  ]
}

function topItems(entries) {
  return [...entries].sort((a, b) => b.volume - a.volume || b.price - a.price).slice(0, 3)
}

function categoryFields(markets, quotePrice, change) {
  const abyss = markets.get('Abyss') ?? []
  const ritual = markets.get('Ritual') ?? []
  const isOmen = item => item.name.startsWith('Omen of ')
  // poe.ninja can list Abyss omens alongside Ritual omens. Prefer the Abyss quote when both exist.
  const abyssal = new Map([...ritual.filter(item => abyssOmens.has(item.name)), ...abyss.filter(isOmen)]
    .map(item => [item.name, item]))
  return categories.map(([type, name]) => {
    let items = topItems(markets.get(type) ?? [])
    if (type === 'Abyss') items = [...topItems(abyss.filter(item => !isOmen(item))), ...topItems(abyssal.values())]
    if (type === 'Ritual') items = topItems(ritual.filter(item => isOmen(item) && !abyssal.has(item.name)))
    const rows = items.map(item => {
      const name = item.name.slice(0, 80).replace(/[\\`*_~|<>\[\]]/g, '\\$&')
      return `${name} · **${quotePrice(item.price)}**${change(item.key)}`
    })
    if (!markets.has(type)) rows.push('Котировки временно недоступны.')
    const value = rows.reduce((text, row) => {
      const next = text ? `${text}\n${row}` : row
      return next.length <= 1_024 ? next : text
    }, '')
    return { name, value: value || 'Нет котировок.', inline: false }
  })
}

async function loadHistory(path) {
  if (!path) return []
  try {
    const history = JSON.parse(await readFile(path, 'utf8'))
    return Array.isArray(history) ? history : []
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      console.warn('История рынка: не удалось прочитать предыдущие снимки.')
    }
    return []
  }
}

function discordWrite(fetch, url, method, payload) {
  return requestJson(fetch, url, 'Discord webhook', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }),
  })
}

async function marketCard(fetch, contact, checkedAt, emojiIds, history) {
  const sourceOptions = {
    headers: { Accept: 'application/json', 'User-Agent': `PoE2-Helper-Discord/1.0 (${contact})` },
  }
  const leagues = await requestJson(fetch, new URL(`${economy}/leagues`), 'poe.ninja (лиги)', sourceOptions)
  const league = Array.isArray(leagues) ? leagues[0] : undefined
  if (typeof league?.id !== 'string' || !league.id.trim() || typeof league.name !== 'string' || !league.name.trim()) {
    throw new Error('poe.ninja: текущая торговая лига недоступна.')
  }
  async function getOverview(type) {
    const url = new URL(`${economy}/exchange/current/overview`)
    url.search = new URLSearchParams({ league: league.id, type }).toString()
    return readOverview(await requestJson(fetch, url, `poe.ninja (${type})`, sourceOptions))
  }
  const market = await getOverview('Currency')
  if (!market.values.size) throw new Error('poe.ninja: отсутствует обзор цен.')
  const divine = market.unitsPerPrimary('divine')
  const chaos = market.unitsPerPrimary('chaos')
  const exalted = market.unitsPerPrimary('exalted')
  if (![divine, chaos, exalted].every(isPrice)) {
    throw new Error('poe.ninja: отсутствует курс Divine, Chaos или Exalted.')
  }

  const prices = new Map([...market.values].map(([id, value]) => [`Currency:${id}`, value * exalted]))
  prices.set('Currency:divine', exalted / divine)
  prices.set('Currency:chaos', exalted / chaos)
  const markets = new Map()
  for (const [type] of categories) {
    try {
      const category = await getOverview(type)
      const units = market.unitsPerPrimary(category.primary)
      if (!isPrice(units)) continue
      const items = category.lines.flatMap(line => {
        const price = line.primaryValue / units
        const inExalted = price * exalted
        if (!isPrice(inExalted)) return []
        const key = `${type}:${line.id}`
        prices.set(key, inExalted)
        const name = category.items.get(line.id)?.name
        if (typeof name !== 'string' || !name.trim()) return []
        const volume = isPrice(line.volumePrimaryValue) ? line.volumePrimaryValue : 0
        return [{ key, name: name.replace(/\s+/g, ' ').trim(), price, volume }]
      })
      markets.set(type, items)
    } catch {
      // The other categories can be updated independently.
    }
  }

  const target = checkedAt - hourMs
  const recent = history.filter(snapshot => snapshot?.league === league.id && Number.isFinite(snapshot.checkedAt) && snapshot.checkedAt < checkedAt
    && snapshot.checkedAt >= target - comparisonToleranceMs)
  const previous = recent.filter(snapshot => Math.abs(snapshot.checkedAt - target) <= comparisonToleranceMs)
    .sort((a, b) => Math.abs(a.checkedAt - target) - Math.abs(b.checkedAt - target))[0]
  function change(key) {
    const from = previous?.prices?.[key]
    if (!isPrice(from)) return ''
    const percent = (prices.get(key) / from - 1) * 100
    if (!Number.isFinite(percent)) return ''
    const rounded = Math.round(percent * 10) / 10
    const arrow = rounded > 0 ? '▲ ' : rounded < 0 ? '▼ ' : ''
    return ` · ${arrow}${changeFormat.format(rounded)}%`
  }

  const emoji = id => emojiIds[id] ? `<:${id}:${emojiIds[id]}>` : ''
  const label = (id, name) => emojiIds[id] ? `${emoji(id)} ${name}` : name
  const quote = (value, id) => `${formatAmount(value)} ${emoji(id) || quoteUnits[id]}`
  const quotePrice = price => price * divine >= 1 ? quote(price * divine, 'divine')
    : price * chaos >= 1 ? quote(price * chaos, 'chaos') : quote(price * exalted, 'exalted')
  const rows = priceRows(market.values, { divine, chaos, exalted }, quote, label, quotePrice, change)
  const icon = market.items.get('divine')?.icon
  const thumbnail = typeof icon === 'string' && icon.startsWith('https://') ? icon : divineIconUrl
  const card = {
    title: 'PoE 2 · Рынок валют',
    color: 0xb89455,
    thumbnail: { url: thumbnail },
    description: [
      `Торговая лига · **${league.name}**`, '', ...rows, '',
      `Проверено · <t:${Math.floor(checkedAt / 1000)}:R>`, `[Открыть рынок на poe.ninja](${marketPage})`,
    ].join('\n'),
    fields: categoryFields(markets, quotePrice, change),
    footer: { text: 'Изменение за ≈1 ч · цена в Exalted Orb' },
  }
  recent.push({ league: league.id, checkedAt, prices: Object.fromEntries(prices) })
  return { card, recent }
}

export async function updateDiscordPrices({
  webhook, messageId, publish = false, contact, emojiIdsJson, historyPath, fetch = globalThis.fetch, now = Date.now,
}) {
  if (!URL.canParse(webhook)) throw new Error('Укажи корректный DISCORD_WEBHOOK_URL.')
  const discordUrl = new URL(webhook)
  if (discordUrl.origin !== 'https://discord.com' || !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(discordUrl.pathname)
    || discordUrl.username || discordUrl.password || discordUrl.search || discordUrl.hash) {
    throw new Error('Укажи URL из кнопки Copy Webhook URL в Discord.')
  }
  if (publish ? Boolean(messageId) : !isDiscordId(messageId)) {
    throw new Error(publish
      ? 'DISCORD_MESSAGE_ID уже задан. Запусти обновление без --publish.'
      : 'Укажи DISCORD_MESSAGE_ID или явно запусти первую публикацию с --publish.')
  }
  if (!contact) throw new Error('Укажи POE_NINJA_CONTACT (URL профиля или адрес для связи).')
  const emojiIds = readEmojiIds(emojiIdsJson)

  if (publish) discordUrl.searchParams.set('wait', 'true')
  else discordUrl.pathname += `/messages/${messageId}`

  const history = await loadHistory(historyPath)
  let market
  try {
    market = await marketCard(fetch, contact, now(), emojiIds, history)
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
    content: '', embeds: [market.card],
  })
  if (!isDiscordId(message?.id)) throw new Error('Discord webhook: ответ без ID сообщения. Проверь канал.')
  if (historyPath) {
    try {
      await mkdir(dirname(historyPath), { recursive: true })
      const temporary = `${historyPath}.tmp`
      await writeFile(temporary, JSON.stringify(market.recent), 'utf8')
      await rename(temporary, historyPath)
    } catch {
      console.warn('История рынка: не удалось сохранить снимок.')
    }
  }
  return message.id
}

if (import.meta.main) {
  try {
    const emojiIdsJson = process.env.DISCORD_EMOJI_IDS
    console.log(`DISCORD_EMOJI_IDS: ${emojiIdsJson ? 'получена' : 'пустая или отсутствует'}`)
    const id = await updateDiscordPrices({
      webhook: process.env.DISCORD_WEBHOOK_URL,
      messageId: process.env.DISCORD_MESSAGE_ID,
      emojiIdsJson,
      historyPath: process.env.DISCORD_MARKET_HISTORY_PATH,
      publish: process.argv.includes('--publish'),
      contact: process.env.POE_NINJA_CONTACT,
    })
    console.log(`DISCORD_MESSAGE_ID=${id}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
