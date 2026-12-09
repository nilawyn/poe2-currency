import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const economy = 'https://poe.ninja/poe2/api/economy'
const marketPage = 'https://poe.ninja/poe2/economy'
const divineIconUrl = 'https://cdn.poe2db.tw/image/Art/2DItems/Currency/CurrencyModValues.webp'
const quoteUnits = { divine: 'Divine', chaos: 'Chaos', exalted: 'Exalted' }
const referenceCurrencyIds = ['mirror', ...Object.keys(quoteUnits)]
export const marketEmojiNames = ['mirrorofkalandra', ...referenceCurrencyIds]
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
  ['UncutGems', 'Uncut Gems'],
  ['LineageSupportGems', 'Lineage Gems'],
  ['Essences', 'Essences'],
  ['Expedition', 'Expedition'],
  ['Delirium', 'Liquid Emotions'],
  ['Verisium', 'Verisium'],
]
const sectionSize = 12
const abyssOmens = new Set([
  'Omen of Abyssal Echoes', 'Omen of Light', 'Omen of Putrefaction',
  'Omen of Sinistral Necromancy', 'Omen of Dextral Necromancy',
  'Omen of the Blackblooded', 'Omen of the Liege', 'Omen of the Sovereign',
])
const hourMs = 3_600_000
const comparisonToleranceMs = 15 * 60_000
const fallbackRetryMs = 5 * 60_000
const wholeAmountFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })
const smallAmountFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const changeFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1, signDisplay: 'exceptZero' })
const isPrice = value => Number.isFinite(value) && value > 0
export const isDiscordId = value => typeof value === 'string' && /^\d{17,20}$/.test(value)

function formatAmount(value) {
  if (value < 0.1) return '< 0,1'
  return (value >= 10 ? wholeAmountFormat : smallAmountFormat).format(value)
}

export function readEmojiIds(json) {
  if (!json) return {}
  let ids
  try {
    ids = JSON.parse(json)
  } catch {
    throw new Error('DISCORD_EMOJI_IDS: ожидается JSON с ID эмодзи.')
  }
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)
    || !Object.entries(ids).every(([name, id]) => marketEmojiNames.includes(name) && isDiscordId(id))) {
    throw new Error('DISCORD_EMOJI_IDS: используй ключи mirror или mirrorofkalandra, divine, chaos, exalted и числовые ID в кавычках.')
  }
  return ids
}

async function request(fetch, url, service, options) {
  try {
    return await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  } catch {
    // The original error may expose the Discord webhook token in its URL.
    throw new Error(`${service}: ошибка соединения или истекло время ожидания.`)
  }
}

function readJson(response, service) {
  return response.json().catch(() => { throw new Error(`${service}: некорректный JSON.`) })
}

export async function requestJson(fetch, url, service, options) {
  const response = await request(fetch, url, service, options)
  if (!response.ok) {
    const error = await response.json().catch(() => undefined)
    const code = Number.isSafeInteger(error?.code) ? ` (Discord ${error.code})` : ''
    throw new Error(`${service}: HTTP ${response.status}${code}.`)
  }
  return readJson(response, service)
}

function retryAt(header, receivedAt) {
  const deadline = /^\d+$/.test(header ?? '') ? receivedAt + Number(header) * 1000 : Date.parse(header)
  return Number.isFinite(deadline) ? Math.max(receivedAt, deadline) : receivedAt + fallbackRetryMs
}

function cacheExpiry(headers, cacheControl, expiresHeader, receivedAt) {
  if (/(?:^|,)\s*no-cache\b/i.test(cacheControl)) return receivedAt
  const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?=,|$)/i.exec(cacheControl)
  const date = Date.parse(headers.get('Date'))
  const issuedAt = Number.isFinite(date) ? date : receivedAt
  const lifetime = maxAge ? Number(maxAge[1]) * 1000 : Date.parse(expiresHeader) - issuedAt
  const age = Math.max(receivedAt - issuedAt, (Number(headers.get('Age')) || 0) * 1000)
  return receivedAt + (Number.isFinite(lifetime) ? Math.max(0, lifetime - age) : 0)
}

function marketSource(fetch, contact, cache, now) {
  const sourceHeaders = { Accept: 'application/json', 'User-Agent': `PoE2-Helper-Discord/1.0 (${contact})` }
  let limited = false
  return async (slot, url, service, parse) => {
    const stored = cache.responses[slot]
    const previous = stored?.url === url.href && Object.hasOwn(stored, 'data') ? stored : undefined
    if (previous?.expiresAt > now()) return parse(previous.data)
    if (limited || cache.retryAt > now()) throw new Error(`${service}: HTTP 429, опрос на паузе.`)
    const headers = { ...sourceHeaders }
    if (previous?.etag) headers['If-None-Match'] = previous.etag
    // Node fetch otherwise adds cache-bypass headers to a manual If-None-Match request.
    const response = await request(fetch, url, service, { headers, cache: 'force-cache' })
    const receivedAt = now()
    if (response.status === 429) {
      limited = true
      cache.retryAt = retryAt(response.headers.get('Retry-After'), receivedAt)
    }
    const unchanged = response.status === 304 && previous?.etag
    if (!unchanged && !response.ok) throw new Error(`${service}: HTTP ${response.status}.`)
    const data = unchanged ? previous.data : await readJson(response, service)
    const parsed = parse(data)
    const cacheControl = response.headers.get('Cache-Control') ?? (unchanged ? previous.cacheControl : null) ?? ''
    const expiresHeader = response.headers.get('Expires') ?? (unchanged ? previous.expiresHeader : null)
    const etag = response.headers.get('ETag') ?? (unchanged ? previous.etag : null)
    const expiresAt = cacheExpiry(response.headers, cacheControl, expiresHeader, receivedAt)
    if (/(?:^|,)\s*(?:no-store|private)\b/i.test(cacheControl) || response.headers.get('Vary')?.trim() === '*'
      || (!etag && expiresAt <= receivedAt)) {
      delete cache.responses[slot]
    } else {
      cache.responses[slot] = { url: url.href, data, etag, cacheControl, expiresHeader, expiresAt }
    }
    return parsed
  }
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

function itemName(name) {
  return name.trim().replace(/\s+/g, ' ').slice(0, 100).replace(/[\\`*_~|<>\[\]]/g, '\\$&')
}

function priceRows(market, { divine, chaos, exalted }, quote, label, quotePrice, change) {
  const { values } = market
  const currencyChange = id => change(`Currency:${id}`)
  const mirror = values.get('mirror')
  const reference = [
    ...(isPrice(mirror) ? [`${label('mirror', 'Mirror of Kalandra')} · **${quote(mirror * divine, 'divine')}**${currencyChange('mirror')}`] : []),
    `${label('divine', 'Divine Orb')} · **${quote(exalted / divine, 'exalted')} · ${quote(chaos / divine, 'chaos')}**${currencyChange('divine')}`,
    `${label('chaos', 'Chaos Orb')} · **${quote(exalted / chaos, 'exalted')}**${currencyChange('chaos')}`,
  ]
  const crafting = currencies.filter(([id]) => values.has(id))
  const known = new Set([...referenceCurrencyIds, ...currencies.map(([id]) => id)])
  const extra = market.lines.flatMap(line => {
    const rawName = market.items.get(line.id)?.name
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    if (known.has(line.id) || !name || name === 'Exalted Orb') return []
    return [{ id: line.id, name, price: line.primaryValue, volume: isPrice(line.volumePrimaryValue) ? line.volumePrimaryValue : 0 }]
  })
  const listed = [...crafting, ...rankItems(extra).map(item => [item.id, item.name])].slice(0, 12 - reference.length)
    .sort(([a], [b]) => values.get(b) - values.get(a))
  const craftingRows = listed.map(([id, name]) => `${itemName(name)} · **${quotePrice(values.get(id))}**${currencyChange(id)}`)
  return { reference, rows: [
    '**Основные валюты**', ...reference,
    ...(craftingRows.length ? ['', '**Валюты для крафта**', ...craftingRows] : []),
  ] }
}

function descendingPrice(a, b) {
  return b.price - a.price
}

function rankItems(entries) {
  return [...entries].sort((a, b) => b.volume - a.volume || descendingPrice(a, b))
}

export function fitMarketRows(rows, characterLimit) {
  const fitting = []
  for (const row of rows) {
    if (row.length > characterLimit) break
    fitting.push(row)
    characterLimit -= row.length + 1
  }
  return fitting.join('\n')
}

function categorySections(markets, quotePrice, change, previewBudget) {
  const abyss = markets.get('Abyss') ?? []
  const ritual = markets.get('Ritual') ?? []
  const isOmen = item => item.name.startsWith('Omen of ')
  // poe.ninja can list Abyss omens alongside Ritual omens. Prefer the Abyss quote when both exist.
  const abyssal = new Map([...ritual.filter(item => abyssOmens.has(item.name)), ...abyss.filter(isOmen)]
    .map(item => [item.name, item]))
  const views = categories.map(([type, name]) => {
    const renderRows = items => {
      const rows = items.sort(descendingPrice).map(item => `${itemName(item.name)} · **${quotePrice(item.price)}**${change(item.key)}`)
      if (!markets.has(type)) rows.push('Котировки временно недоступны.')
      return rows.length ? rows : ['Нет котировок.']
    }
    if (type === 'Abyss') {
      const bones = rankItems(abyss.filter(item => !isOmen(item)))
      const omens = rankItems(abyssal.values())
      const boneCount = Math.min(bones.length, Math.max(sectionSize / 2, sectionSize - omens.length))
      return { type, name, rows: renderRows([...bones.slice(0, boneCount), ...omens.slice(0, sectionSize - boneCount)]),
        preview: renderRows([...bones.slice(0, 3), ...omens.slice(0, 3)]) }
    }
    const items = rankItems(type === 'Ritual'
      ? ritual.filter(item => isOmen(item) && !abyssal.has(item.name))
      : markets.get(type) ?? [])
    return { type, name, rows: renderRows(items.slice(0, sectionSize)), preview: renderRows(items.slice(0, 3)) }
  })
  const fieldNamesLength = views.reduce((length, view) => length + view.name.length, 0)
  const fieldLimit = Math.min(1_024, Math.floor((previewBudget - fieldNamesLength) / views.length))
  const previewFields = views.map(({ name, preview }) => ({
    name, value: fitMarketRows(preview, fieldLimit) || 'Нет котировок.', inline: false,
  }))
  return { sections: views.map(({ type, name, rows }) => ({ type, name, rows })), previewFields }
}

async function loadMarketState(path) {
  const state = { history: [], api: { responses: {}, retryAt: 0 } }
  if (!path) return state
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'))
    if (Array.isArray(saved)) state.history = saved
    if (Array.isArray(saved?.history)) state.history = saved.history
    if (saved?.api?.responses && typeof saved.api.responses === 'object' && !Array.isArray(saved.api.responses)) {
      state.api.responses = saved.api.responses
    }
    if (Number.isFinite(saved?.api?.retryAt)) state.api.retryAt = saved.api.retryAt
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      console.warn('История рынка: не удалось прочитать предыдущие снимки.')
    }
  }
  return state
}

function discordWrite(fetch, url, method, payload) {
  return requestJson(fetch, url, 'Discord webhook', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }),
  })
}

async function marketCard(readSource, checkedAt, emojiIds, history) {
  const league = await readSource('leagues', new URL(`${economy}/leagues`), 'poe.ninja (лиги)', leagues => {
    const first = Array.isArray(leagues) ? leagues[0] : undefined
    if (typeof first?.id !== 'string' || !first.id.trim() || typeof first.name !== 'string' || !first.name.trim()) {
      throw new Error('poe.ninja: текущая торговая лига недоступна.')
    }
    return first
  })
  async function getOverview(type) {
    const url = new URL(`${economy}/exchange/current/overview`)
    url.search = new URLSearchParams({ league: league.id, type }).toString()
    return readSource(type, url, `poe.ninja (${type})`, readOverview)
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

  const emoji = id => {
    const name = id === 'mirror' && emojiIds.mirrorofkalandra ? 'mirrorofkalandra' : id
    return emojiIds[name] ? `<:${name}:${emojiIds[name]}>` : ''
  }
  const label = (id, name) => {
    const icon = emoji(id)
    return icon ? `${icon} ${name}` : name
  }
  const quote = (value, id) => `${formatAmount(value)} ${emoji(id) || quoteUnits[id]}`
  const quotePrice = price => price * divine >= 1 ? quote(price * divine, 'divine')
    : price * chaos >= 1 ? quote(price * chaos, 'chaos') : quote(price * exalted, 'exalted')
  const { reference, rows } = priceRows(market, { divine, chaos, exalted }, quote, label, quotePrice, change)
  const icon = market.items.get('divine')?.icon
  const thumbnail = typeof icon === 'string' && icon.startsWith('https://') ? icon : divineIconUrl
  const checkedLine = `Проверено · <t:${Math.floor(checkedAt / 1000)}:R> [Открыть рынок на poe.ninja](${marketPage})`
  const leagueLine = `Торговая лига · **${itemName(league.name)}**`
  const card = {
    title: 'PoE 2 · Рынок валют',
    color: 0xb89455,
    thumbnail: { url: thumbnail },
    description: [leagueLine, '', ...rows].join('\n'),
  }
  const previewBudget = 6_000 - card.title.length - card.description.length - checkedLine.length
  recent.push({ league: league.id, checkedAt, prices: Object.fromEntries(prices) })
  return { card, ...categorySections(markets, quotePrice, change, previewBudget), recent, leagueLine, reference, checkedLine }
}

export async function collectDiscordMarket({ contact, emojiIdsJson, historyPath, fetch = globalThis.fetch, now = Date.now }) {
  if (!contact) throw new Error('Укажи POE_NINJA_CONTACT (URL профиля или адрес для связи).')
  return collectMarket(fetch, contact, readEmojiIds(emojiIdsJson), historyPath, now)
}

async function collectMarket(fetch, contact, emojiIds, historyPath, now) {
  const state = await loadMarketState(historyPath)
  try {
    const readSource = marketSource(fetch, contact, state.api, now)
    const market = await marketCard(readSource, now(), emojiIds, state.history)
    return { ...market, apiCache: state.api }
  } finally {
    // Keep validators and backoff even if the source fails or Discord rejects the update.
    await saveMarketState(historyPath, state)
  }
}

async function saveMarketState(path, state) {
  if (!path) return
  try {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.tmp`
    await writeFile(temporary, JSON.stringify(state), 'utf8')
    await rename(temporary, path)
  } catch {
    console.warn('История рынка: не удалось сохранить снимок.')
  }
}

export async function savePublishedMarket(path, market) {
  await saveMarketState(path, { history: market.recent, api: market.apiCache })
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

  let market
  try {
    market = await collectMarket(fetch, contact, emojiIds, historyPath, now)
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
    content: '', embeds: [{ ...market.card, fields: market.previewFields }, { description: market.checkedLine }],
  })
  if (!isDiscordId(message?.id)) throw new Error('Discord webhook: ответ без ID сообщения. Проверь канал.')
  await savePublishedMarket(historyPath, market)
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
      historyPath: process.env.DISCORD_MARKET_HISTORY_PATH || '.tmp/discord-market-history.json',
      publish: process.argv.includes('--publish'),
      contact: process.env.POE_NINJA_CONTACT,
    })
    console.log(`DISCORD_MESSAGE_ID=${id}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
