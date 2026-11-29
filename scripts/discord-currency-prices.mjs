const economy = 'https://poe.ninja/poe2/api/economy'
const currencies = [
  ['divine', 'Divine Orb'],
  ['chaos', 'Chaos Orb'],
  ['annul', 'Orb of Annulment'],
  ['vaal', 'Vaal Orb'],
  ['chance', 'Orb of Chance'],
  ['greater-jewellers-orb', "Greater Jeweller's Orb"],
  ['perfect-jewellers-orb', "Perfect Jeweller's Orb"],
]
const numberFormat = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: 4 })
const isPrice = value => Number.isFinite(value) && value > 0
const isMessageId = value => typeof value === 'string' && /^\d{17,20}$/.test(value)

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

function priceRows(overview) {
  const core = overview?.core
  if (typeof core?.primary !== 'string' || !core.primary || !Array.isArray(overview.lines) || !overview.lines.length) {
    throw new Error('poe.ninja: отсутствует обзор цен.')
  }
  const values = new Map(overview.lines.filter(line => isPrice(line?.primaryValue)).map(line => [line.id, line.primaryValue]))
  // core.rates gives units of the target currency per one unit of core.primary.
  function inPrimary(id) {
    if (id === core.primary) return 1
    const rate = core.rates?.[id]
    return isPrice(rate) ? 1 / rate : values.get(id)
  }

  const exalted = inPrimary('exalted')
  const chaos = inPrimary('chaos')
  if (![exalted, chaos, inPrimary('divine')].every(isPrice)) {
    throw new Error('poe.ninja: отсутствует курс Divine, Chaos или Exalted.')
  }
  return currencies.flatMap(([id, name]) => {
    const price = inPrimary(id)
    if (!isPrice(price)) return []
    const inExalted = `${numberFormat.format(price / exalted)} Exalted`
    const inChaos = `${numberFormat.format(price / chaos)} Chaos`
    const quote = id === 'chaos' ? inExalted : `${inExalted} · ${inChaos}`
    return [`**1 ${name}** ≈ ${quote}`]
  })
}

export async function updateDiscordPrices({
  webhook, messageId, publish = false, contact, fetch = globalThis.fetch, now = Date.now,
}) {
  if (!URL.canParse(webhook)) throw new Error('Укажи корректный DISCORD_WEBHOOK_URL.')
  const discordUrl = new URL(webhook)
  if (discordUrl.origin !== 'https://discord.com' || !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(discordUrl.pathname)
    || discordUrl.username || discordUrl.password || discordUrl.search || discordUrl.hash) {
    throw new Error('Укажи URL из кнопки Copy Webhook URL в Discord.')
  }
  if (publish ? Boolean(messageId) : !isMessageId(messageId)) {
    throw new Error(publish
      ? 'DISCORD_MESSAGE_ID уже задан. Запусти обновление без --publish.'
      : 'Укажи DISCORD_MESSAGE_ID или явно запусти первую публикацию с --publish.')
  }
  if (!contact) throw new Error('Укажи POE_NINJA_CONTACT (URL профиля или адрес для связи).')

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
  const rows = priceRows(overview)
  const checkedAt = Math.floor(now() / 1000)

  if (publish) discordUrl.searchParams.set('wait', 'true')
  else discordUrl.pathname += `/messages/${messageId}`

  const message = await requestJson(fetch, discordUrl, 'Discord webhook', {
    method: publish ? 'POST' : 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      allowed_mentions: { parse: [] },
      embeds: [{
        title: 'PoE 2 · Курс валют',
        url: 'https://poe.ninja/poe2/economy',
        color: 0xb89455,
        description: [
          `Торговая лига · **${league.name}**`, '', ...rows, '',
          `Последняя успешная проверка · <t:${checkedAt}:R>`,
        ].join('\n'),
        footer: { text: 'Источник · poe.ninja' },
      }],
    }),
  })
  if (!isMessageId(message?.id)) throw new Error('Discord webhook: ответ без ID сообщения. Проверь канал.')
  return message.id
}

if (import.meta.main) {
  try {
    const id = await updateDiscordPrices({
      webhook: process.env.DISCORD_WEBHOOK_URL,
      messageId: process.env.DISCORD_MESSAGE_ID,
      publish: process.argv.includes('--publish'),
      contact: process.env.POE_NINJA_CONTACT,
    })
    console.log(`DISCORD_MESSAGE_ID=${id}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
