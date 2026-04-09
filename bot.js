/**
 * Telegram Bot для управления Minecraft Bedrock Realms
 * Полное меню на inline-кнопках — без необходимости вводить команды вручную
 */

require('dotenv').config()
const TelegramBot = require('node-telegram-bot-api')
const cron        = require('node-cron')
const { Authflow, Titles } = require('prismarine-auth')
const { RealmAPI } = require('prismarine-realms')
const fs   = require('fs')
const path = require('path')

// ─── Конфигурация ─────────────────────────────────────────────────────────────

const BOT_TOKEN         = process.env.TELEGRAM_BOT_TOKEN
const ADMIN_IDS         = (process.env.ADMIN_TELEGRAM_IDS || '').split(',').map(Number).filter(Boolean)
const POLL_INTERVAL_SEC = parseInt(process.env.POLL_INTERVAL_SEC || '60', 10)
const AUTH_CACHE_DIR    = process.env.AUTH_CACHE_DIR || './auth_cache'
const BACKUPS_DIR       = process.env.BACKUPS_DIR    || './backups'

if (!BOT_TOKEN) { console.error('Укажите TELEGRAM_BOT_TOKEN в .env'); process.exit(1) }

// ─── Инициализация ────────────────────────────────────────────────────────────

const bot = new TelegramBot(BOT_TOKEN, { polling: true })

let realmAPI = null
let authflow = null

const onlineCache    = new Map()
const joinNotifySubs = loadJSON('./data/join_subscriptions.json', {})
const favRealm       = loadJSON('./data/fav_realms.json', {})
const awaitingInput  = new Map()

fs.mkdirSync(AUTH_CACHE_DIR, { recursive: true })
fs.mkdirSync(BACKUPS_DIR,    { recursive: true })
fs.mkdirSync('./data',        { recursive: true })

// ─── Утилиты ──────────────────────────────────────────────────────────────────

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function saveJSON(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2)) }
function isAdmin(chatId) { return ADMIN_IDS.length === 0 || ADMIN_IDS.includes(chatId) }
function esc(str) { return String(str ?? '').replace(/[_*[\]()~`>#+=|{}.!-]/g, '\\$&') }
async function getAPI() {
  if (realmAPI) return realmAPI
  throw new Error('Не авторизован\\. Нажмите кнопку *Авторизация* или /auth')
}
async function pickRealm(chatId, realmId) {
  const api = await getAPI()
  const id  = realmId || favRealm[chatId]
  if (id) return api.getRealmFromId(id)
  const realms = await api.getRealms()
  if (realms.length === 1) return realms[0]
  throw new Error('Реалм не выбран\\. Откройте *Мои реалмы*')
}

async function editOrSend(chatId, msgId, text, opts = {}) {
  try {
    await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...opts })
  } catch {
    await bot.sendMessage(chatId, text, opts)
  }
}

function backBtn(target) { return { text: '◀️ Назад', callback_data: `nav:${target}` } }
function waitInput(chatId, action, data = {}) { awaitingInput.set(chatId, { action, data }) }

// ─── Авторизация ──────────────────────────────────────────────────────────────

async function initAuth(chatId) {
  await bot.sendMessage(chatId, '🔐 Запускаю авторизацию Microsoft\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  authflow = new Authflow(undefined, AUTH_CACHE_DIR, {
    authTitle: Titles.MinecraftNintendoSwitch,
    deviceType: 'Nintendo',
    flow: 'live'
  }, (data) => {
    bot.sendMessage(chatId,
      `🔑 *Авторизация Microsoft*\n\nОткройте: [${data.verification_uri}](${data.verification_uri})\n\nКод: \`${data.user_code}\`\n\n⏳ Действует ${Math.floor(data.expires_in / 60)} мин\\.`,
      { parse_mode: 'MarkdownV2' }
    )
  })
  try {
    realmAPI = RealmAPI.from(authflow, 'bedrock')
    await realmAPI.getRealms()
    await bot.sendMessage(chatId, '✅ Авторизация успешна\\!', { parse_mode: 'MarkdownV2' })
    startPolling()
    await showMainMenu(chatId)
  } catch (e) {
    realmAPI = null
    bot.sendMessage(chatId, `❌ Ошибка: ${esc(e.message)}`, { parse_mode: 'MarkdownV2' })
  }
}

// ─── Polling ──────────────────────────────────────────────────────────────────

function startPolling() {
  cron.schedule(`*/${POLL_INTERVAL_SEC} * * * * *`, async () => {
    if (!realmAPI) return
    try { const r = await realmAPI.getRealms(); for (const realm of r) await checkPlayers(realm) } catch {}
  })
}

async function checkPlayers(realm) {
  try {
    const info    = await realmAPI.getRealmFromId(realm.id)
    const current = new Set((info.players || []).filter(p => p.online).map(p => p.uuid))
    const prev    = onlineCache.get(realm.id) || new Set()
    const joined  = [...current].filter(x => !prev.has(x))
    const left    = [...prev].filter(x => !current.has(x))
    onlineCache.set(realm.id, current)
    if (!joined.length && !left.length) return
    const nameOf = uuid => (info.players || []).find(p => p.uuid === uuid)?.name || uuid
    for (const [cid, subs] of Object.entries(joinNotifySubs)) {
      if (!subs.includes(String(realm.id))) continue
      for (const uuid of joined)
        bot.sendMessage(+cid, `🟢 *${esc(nameOf(uuid))}* зашёл на *${esc(realm.name)}*`, { parse_mode: 'MarkdownV2' })
      for (const uuid of left)
        bot.sendMessage(+cid, `🔴 *${esc(nameOf(uuid))}* вышел с *${esc(realm.name)}*`, { parse_mode: 'MarkdownV2' })
    }
  } catch {}
}

// ══════════════════════════════════════════════════════════════════════════════
// ─── ЭКРАНЫ МЕНЮ ──────────────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

async function showMainMenu(chatId, msgId) {
  const fav  = favRealm[chatId]
  const text = realmAPI
    ? `🏠 *Главное меню*\n\n${fav ? `📌 Реалм по умолч\\.: \`${fav}\`` : '⚠️ Реалм не выбран — откройте *Мои реалмы*'}`
    : `🏠 *Главное меню*\n\n🔴 Не авторизован\\.`

  const kb = realmAPI ? [
    [{ text: '🌍 Мои реалмы',  callback_data: 'menu:realms'  },
     { text: '👥 Игроки',      callback_data: 'menu:players' }],
    [{ text: '💾 Бэкапы',      callback_data: 'menu:backups' },
     { text: '🗂 Слоты мира',  callback_data: 'menu:slots'   }],
    [{ text: '🔔 Уведомления', callback_data: 'menu:notify'  },
     { text: '💳 Подписка',    callback_data: 'menu:sub'     }],
    [{ text: '⚙️ Управление',  callback_data: 'menu:manage'  }],
    [{ text: '🔄 Обновить',    callback_data: 'menu:main'    }],
  ] : [[{ text: '🔑 Авторизоваться', callback_data: 'action:auth' }]]

  const opts = { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } }
  msgId ? await editOrSend(chatId, msgId, text, opts) : await bot.sendMessage(chatId, text, opts)
}

async function showRealmList(chatId, msgId) {
  await editOrSend(chatId, msgId, '⏳ Загружаю\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    if (!realms.length) return editOrSend(chatId, msgId, '😕 Реалмов нет\\.', { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
    let text = '🌍 *Ваши реалмы:*\n\n'
    realms.forEach(r => {
      const st = r.state === 'OPEN' ? '🟢' : '🔴'
      const fv = favRealm[chatId] === String(r.id) ? ' ⭐' : ''
      text += `${st} *${esc(r.name)}*${fv}   \`${r.id}\`\n`
    })
    const kb = realms.map(r => [{ text: `${r.state === 'OPEN' ? '🟢' : '🔴'} ${r.name}`, callback_data: `realm:${r.id}` }])
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showRealmCard(chatId, msgId, realmId) {
  await editOrSend(chatId, msgId, '⏳ Загружаю\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId)
    const online = (realm.players || []).filter(p => p.online)
    const isFav  = favRealm[chatId] === String(realmId)
    const isOpen = realm.state === 'OPEN'
    const sub    = await realm.getSubscriptionInfo().catch(() => null)
    let text = `⛏ *${esc(realm.name)}*\n\n`
    text += `🔌 Статус: ${isOpen ? '🟢 Открыт' : '🔴 Закрыт'}\n`
    text += `👥 Онлайн: *${online.length}* / ${realm.maxPlayers}\n`
    if (realm.activeSlot) text += `🗂 Слот: ${realm.activeSlot}\n`
    if (realm.motd)       text += `💬 _${esc(realm.motd)}_\n`
    if (sub?.daysLeft)    text += `💳 Подписка: ещё ${sub.daysLeft} дн\\.\n`
    text += `\n📌 ID: \`${realmId}\``
    const kb = [
      [
        { text: isOpen ? '🔴 Закрыть' : '🟢 Открыть', callback_data: `action:${isOpen ? 'close' : 'open'}:${realmId}` },
        { text: isFav  ? '⭐ Убрать'  : '☆ Избранное', callback_data: `action:${isFav ? 'unfav' : 'fav'}:${realmId}` },
      ],
      [
        { text: '👥 Онлайн',      callback_data: `players:online:${realmId}` },
        { text: '📋 Все игроки',  callback_data: `players:all:${realmId}`    },
      ],
      [
        { text: '💾 Бэкапы',      callback_data: `backups:list:${realmId}` },
        { text: '🗂 Слоты',       callback_data: `slots:${realmId}`        },
      ],
      [
        { text: '🔔 Уведомления', callback_data: `notify:toggle:${realmId}` },
        { text: '✏️ Переименовать',callback_data: `action:rename:${realmId}` },
      ],
      [
        { text: '🛡 Права по умолч.', callback_data: `action:defperm:${realmId}` },
        { text: '💳 Подписка',        callback_data: `action:sub:${realmId}`     },
      ],
      [
        { text: '🔄 Обновить',         callback_data: `realm:${realmId}`        },
        { text: '⚠️ Сбросить реалм',   callback_data: `action:reset:${realmId}` },
      ],
      [backBtn('menu:realms')],
    ]
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:realms')]] } })
  }
}

async function showOnlinePlayers(chatId, msgId, realmId) {
  await editOrSend(chatId, msgId, '⏳\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId)
    const online = (realm.players || []).filter(p => p.online)
    let text = `👥 *Онлайн — ${esc(realm.name)}*\n\n`
    if (!online.length) { text += '😴 Никого нет' } else {
      online.forEach(p => { text += `${p.operator ? '⭐' : '👤'} *${esc(p.name)}*   \`${p.uuid}\`\n` })
    }
    const kb = online.map(p => [{ text: `${p.operator?'⭐':'👤'} ${p.name} — действия`, callback_data: `player:menu:${realmId}:${p.uuid}:${encodeURIComponent(p.name)}` }])
    kb.push([{ text: '🔄 Обновить', callback_data: `players:online:${realmId}` }, backBtn(`realm:${realmId}`)])
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${realmId}`)]] } })
  }
}

async function showAllPlayers(chatId, msgId, realmId) {
  await editOrSend(chatId, msgId, '⏳\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId)
    const players = realm.players || []
    let text = `📋 *Игроки ${esc(realm.name)}* \\(${players.length}\\)\n\n`
    players.forEach(p => { text += `${p.online?'🟢':'⚫'} *${esc(p.name)}* ${p.operator?'⭐':''}\n` })
    const kb = players.map(p => [{ text: `${p.online?'🟢':'⚫'} ${p.name}`, callback_data: `player:menu:${realmId}:${p.uuid}:${encodeURIComponent(p.name)}` }])
    kb.push([{ text: '➕ Пригласить', callback_data: `action:invite:${realmId}` }])
    kb.push([{ text: '🔄 Обновить', callback_data: `players:all:${realmId}` }, backBtn(`realm:${realmId}`)])
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${realmId}`)]] } })
  }
}

async function showPlayerMenu(chatId, msgId, realmId, xuid, name) {
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId).catch(() => null)
    const player = (realm?.players || []).find(p => p.uuid === xuid)
    const isOp   = player?.operator || false
    const text   = `👤 *${esc(name)}*\nXUID: \`${xuid}\`\nРеалм: _${esc(realm?.name || realmId)}_`
    const kb = [
      [{ text: isOp ? '⬇️ Снять OP' : '⬆️ Выдать OP', callback_data: `action:${isOp?'deop':'op'}:${realmId}:${xuid}` }],
      [
        { text: '👁 VISITOR',  callback_data: `action:perm:${realmId}:${xuid}:VISITOR`  },
        { text: '👤 MEMBER',   callback_data: `action:perm:${realmId}:${xuid}:MEMBER`   },
        { text: '⭐ OPERATOR', callback_data: `action:perm:${realmId}:${xuid}:OPERATOR` },
      ],
      [
        { text: '🦵 Выгнать',   callback_data: `action:kick:${realmId}:${xuid}`  },
        { text: '🔨 Забанить',  callback_data: `action:ban:${realmId}:${xuid}`   },
        { text: '✅ Разбанить', callback_data: `action:unban:${realmId}:${xuid}` },
      ],
      [backBtn(`players:all:${realmId}`)],
    ]
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`players:all:${realmId}`)]] } })
  }
}

async function showSlots(chatId, msgId, realmId) {
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId)
    const cur = realm.activeSlot || 1
    const text = `🗂 *Слоты мира — ${esc(realm.name)}*\n\nАктивный слот: *${cur}*`
    const kb = [
      [1,2,3].map(s => ({ text: s === cur ? `✅ Слот ${s}` : `Слот ${s}`, callback_data: `action:slot:${realmId}:${s}` })),
      [{ text: `📥 Скачать слот ${cur}`, callback_data: `action:download:${realmId}:${cur}` }],
      [backBtn(`realm:${realmId}`)],
    ]
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${realmId}`)]] } })
  }
}

async function showBackups(chatId, msgId, realmId) {
  await editOrSend(chatId, msgId, '⏳ Загружаю бэкапы\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId)
    const backups = await realm.getBackups()
    if (!backups.length) return editOrSend(chatId, msgId, '💾 Бэкапов нет\\.', { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${realmId}`)]] } })
    let text = `💾 *Бэкапы ${esc(realm.name)}:*\n\n`
    backups.slice(0, 8).forEach((b, i) => {
      const date = new Date(b.lastModifiedDate).toLocaleString('ru-RU')
      const size = b.size ? `${(b.size/1024/1024).toFixed(1)} МБ` : '—'
      text += `${i+1}\\. ${esc(date)} \\| ${esc(size)}`
      if (b.metadata?.name) text += ` \\| _${esc(b.metadata.name)}_`
      text += '\n'
    })
    const kb = backups.slice(0, 8).map((b, i) => {
      const date = new Date(b.lastModifiedDate).toLocaleDateString('ru-RU')
      return [{ text: `${i+1}. 📅 ${date} — Восстановить`, callback_data: `action:restore:${realmId}:${b.id}` }]
    })
    kb.push([backBtn(`realm:${realmId}`)])
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${realmId}`)]] } })
  }
}

async function showNotifyMenu(chatId, msgId) {
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    const subs = joinNotifySubs[String(chatId)] || []
    let text = '🔔 *Уведомления о входе/выходе*\n\n'
    realms.forEach(r => { text += `${subs.includes(String(r.id)) ? '🔔' : '🔕'} ${esc(r.name)}\n` })
    const kb = realms.map(r => {
      const on = subs.includes(String(r.id))
      return [{ text: `${on ? '🔔 Выкл.' : '🔕 Вкл.'} — ${r.name}`, callback_data: `notify:toggle:${r.id}` }]
    })
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showManageMenu(chatId, msgId) {
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    const fav = favRealm[chatId]; const realm = fav ? await api.getRealmFromId(fav).catch(() => null) : (realms[0] || null)
    let text = `⚙️ *Управление*\n\n`
    if (realm) text += `Реалм: *${esc(realm.name)}* \\(\`${realm.id}\`\\)`
    else text += '⚠️ Реалм не выбран'
    const kb = []
    if (realm) {
      kb.push([
        { text: realm.state === 'OPEN' ? '🔴 Закрыть' : '🟢 Открыть', callback_data: `action:${realm.state==='OPEN'?'close':'open'}:${realm.id}` },
        { text: '✏️ Переименовать', callback_data: `action:rename:${realm.id}` },
      ])
      kb.push([
        { text: '🛡 Права по умолч.', callback_data: `action:defperm:${realm.id}` },
        { text: '💳 Подписка',        callback_data: `action:sub:${realm.id}`     },
      ])
      kb.push([{ text: '⚠️ Сбросить реалм', callback_data: `action:reset:${realm.id}` }])
    }
    kb.push([{ text: '🌍 Выбрать реалм', callback_data: 'menu:realms' }])
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showPlayersMenu(chatId, msgId) {
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    const kb = realms.map(r => [{ text: `${r.state==='OPEN'?'🟢':'🔴'} ${r.name}`, callback_data: `players:all:${r.id}` }])
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, '👥 *Игроки* — выберите реалм:', { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showBackupsMenu(chatId, msgId) {
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    const kb = realms.map(r => [{ text: r.name, callback_data: `backups:list:${r.id}` }])
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, '💾 *Бэкапы* — выберите реалм:', { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showSlotsMenu(chatId, msgId) {
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    const kb = realms.map(r => [{ text: r.name, callback_data: `slots:${r.id}` }])
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, '🗂 *Слоты* — выберите реалм:', { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showSubMenu(chatId, msgId) {
  try {
    const api = await getAPI(); const realms = await api.getRealms()
    const kb = realms.map(r => [{ text: r.name, callback_data: `action:sub:${r.id}` }])
    kb.push([backBtn('menu:main')])
    await editOrSend(chatId, msgId, '💳 *Подписка* — выберите реалм:', { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: kb } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

async function showSubscription(chatId, msgId, realmId) {
  await editOrSend(chatId, msgId, '⏳\\.\\.\\.', { parse_mode: 'MarkdownV2' })
  try {
    const api = await getAPI(); const realm = await api.getRealmFromId(realmId)
    const sub = await realm.getSubscriptionInfo()
    const end = sub.endDate ? new Date(sub.endDate).toLocaleDateString('ru-RU') : '—'
    const text = `💳 *Подписка ${esc(realm.name)}*\n\n📅 Дней осталось: *${sub.daysLeft||'—'}*\n📆 До: ${esc(end)}\n🏪 ${esc(sub.store||sub.subscriptionType||'—')}`
    await editOrSend(chatId, msgId, text, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${realmId}`)]] } })
  } catch (e) {
    await editOrSend(chatId, msgId, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn('menu:main')]] } })
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// ─── КОМАНДЫ И ОБРАБОТЧИКИ ────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

bot.onText(/\/(start|menu)/, async (msg) => {
  if (!realmAPI) {
    await bot.sendMessage(msg.chat.id,
      `⛏ *Привет\\!* Бот управляет *Minecraft Bedrock Realms*\\.\n\nНачните с авторизации\\.`,
      { parse_mode: 'MarkdownV2' }
    )
  }
  await showMainMenu(msg.chat.id)
})

bot.onText(/\/auth/, async (msg) => {
  if (!isAdmin(msg.chat.id)) return bot.sendMessage(msg.chat.id, '🚫 Нет доступа\\.')
  await initAuth(msg.chat.id)
})

bot.onText(/\/authstatus/, async (msg) => {
  if (!realmAPI) return bot.sendMessage(msg.chat.id, '🔴 Не авторизован\\. /auth', { parse_mode: 'MarkdownV2' })
  try {
    const r = await realmAPI.getRealms()
    bot.sendMessage(msg.chat.id, `✅ Авторизован\\. Реалмов: *${r.length}*`, { parse_mode: 'MarkdownV2' })
  } catch { bot.sendMessage(msg.chat.id, '⚠️ Токен устарел\\. /auth', { parse_mode: 'MarkdownV2' }) }
})

bot.onText(/\/help/, async (msg) => {
  bot.sendMessage(msg.chat.id,
    `🛠 *Команды*\n\n/menu — открыть меню\n/auth — авторизация Microsoft\n/authstatus — статус\n\n_Всё остальное — через кнопки меню\\._`,
    { parse_mode: 'MarkdownV2' }
  )
})

// Ввод текста (для rename, invite)
bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return
  const pending = awaitingInput.get(msg.chat.id)
  if (!pending) return
  awaitingInput.delete(msg.chat.id)
  const { action, data } = pending; const input = msg.text.trim()
  try {
    const api = await getAPI()
    if (action === 'rename') {
      const realm = await api.getRealmFromId(data.realmId)
      await realm.changeNameAndDescription(input, realm.motd || '')
      await bot.sendMessage(msg.chat.id, `✅ Переименовано в *${esc(input)}*\\.`, { parse_mode: 'MarkdownV2' })
      await showRealmCard(msg.chat.id, null, data.realmId)
    }
    if (action === 'invite_xuid') {
      awaitingInput.set(msg.chat.id, { action: 'invite_name', data: { ...data, xuid: input } })
      await bot.sendMessage(msg.chat.id, '✏️ Введите *ник* игрока:', { parse_mode: 'MarkdownV2' })
    }
    if (action === 'invite_name') {
      const realm = await api.getRealmFromId(data.realmId)
      await realm.invitePlayer(data.xuid, input)
      await bot.sendMessage(msg.chat.id, `✅ *${esc(input)}* приглашён\\.`, { parse_mode: 'MarkdownV2' })
      await showAllPlayers(msg.chat.id, null, data.realmId)
    }
  } catch (e) {
    await bot.sendMessage(msg.chat.id, `❌ ${esc(e.message)}`, { parse_mode: 'MarkdownV2' })
  }
})

// ─── Главный обработчик кнопок ────────────────────────────────────────────────
bot.on('callback_query', async (query) => {
  const { data, message, from } = query
  const chatId = message.chat.id, msgId = message.message_id
  await bot.answerCallbackQuery(query.id).catch(() => {})

  if (data.startsWith('nav:')) {
    const t = data.slice(4)
    if (t === 'menu:main')             return showMainMenu(chatId, msgId)
    if (t === 'menu:realms')           return showRealmList(chatId, msgId)
    if (t === 'menu:notify')           return showNotifyMenu(chatId, msgId)
    if (t.startsWith('realm:'))        return showRealmCard(chatId, msgId, t.slice(6))
    if (t.startsWith('players:all:'))  return showAllPlayers(chatId, msgId, t.split(':')[2])
    if (t.startsWith('players:online:'))return showOnlinePlayers(chatId, msgId, t.split(':')[2])
    return showMainMenu(chatId, msgId)
  }

  if (data.startsWith('menu:')) {
    const s = data.slice(5)
    if (s === 'main')    return showMainMenu(chatId, msgId)
    if (s === 'realms')  return showRealmList(chatId, msgId)
    if (s === 'players') return showPlayersMenu(chatId, msgId)
    if (s === 'backups') return showBackupsMenu(chatId, msgId)
    if (s === 'slots')   return showSlotsMenu(chatId, msgId)
    if (s === 'notify')  return showNotifyMenu(chatId, msgId)
    if (s === 'manage')  return showManageMenu(chatId, msgId)
    if (s === 'sub')     return showSubMenu(chatId, msgId)
    return
  }

  if (data.startsWith('realm:'))           return showRealmCard(chatId, msgId, data.slice(6))
  if (data.startsWith('players:online:'))  return showOnlinePlayers(chatId, msgId, data.split(':')[2])
  if (data.startsWith('players:all:'))     return showAllPlayers(chatId, msgId, data.split(':')[2])
  if (data.startsWith('backups:list:'))    return showBackups(chatId, msgId, data.split(':')[2])
  if (data.startsWith('slots:'))           return showSlots(chatId, msgId, data.slice(6))

  if (data.startsWith('player:menu:')) {
    const parts = data.split(':')
    // player:menu:realmId:xuid:encodedName
    return showPlayerMenu(chatId, msgId, parts[2], parts[3], decodeURIComponent(parts.slice(4).join(':')))
  }

  if (data.startsWith('notify:toggle:')) {
    const realmId = data.slice(14); const cid = String(chatId)
    if (!joinNotifySubs[cid]) joinNotifySubs[cid] = []
    const idx = joinNotifySubs[cid].indexOf(realmId)
    idx === -1 ? joinNotifySubs[cid].push(realmId) : joinNotifySubs[cid].splice(idx, 1)
    saveJSON('./data/join_subscriptions.json', joinNotifySubs)
    return showNotifyMenu(chatId, msgId)
  }

  if (data.startsWith('action:')) {
    if (!isAdmin(chatId)) return bot.answerCallbackQuery(query.id, { text: '🚫 Нет доступа', show_alert: true })
    return handleAction(chatId, msgId, data.slice(7), query.id)
  }
})

async function handleAction(chatId, msgId, actionStr, queryId) {
  const parts = actionStr.split(':'); const action = parts[0]
  try {
    const api = await getAPI()

    if (action === 'auth') { await bot.answerCallbackQuery(queryId, { text: 'Запускаю...' }); return initAuth(chatId) }

    if (action === 'fav') {
      favRealm[chatId] = parts[1]; saveJSON('./data/fav_realms.json', favRealm)
      await bot.answerCallbackQuery(queryId, { text: '⭐ В избранное!' })
      return showRealmCard(chatId, msgId, parts[1])
    }
    if (action === 'unfav') {
      delete favRealm[chatId]; saveJSON('./data/fav_realms.json', favRealm)
      await bot.answerCallbackQuery(queryId, { text: 'Убрано из избранного' })
      return showRealmCard(chatId, msgId, parts[1])
    }

    if (action === 'open' || action === 'close') {
      const realm = await api.getRealmFromId(parts[1])
      action === 'open' ? await realm.open() : await realm.close()
      await bot.answerCallbackQuery(queryId, { text: action === 'open' ? '🟢 Открыт!' : '🔴 Закрыт!' })
      return showRealmCard(chatId, msgId, parts[1])
    }

    if (action === 'op' || action === 'deop') {
      action === 'op' ? await api.opRealmPlayer(parts[1], parts[2]) : await api.deopRealmPlayer(parts[1], parts[2])
      await bot.answerCallbackQuery(queryId, { text: action === 'op' ? '⭐ OP выдан!' : 'OP снят' })
      return showAllPlayers(chatId, msgId, parts[1])
    }

    if (action === 'perm') {
      await api.changeRealmPlayerPermission(parts[1], parts[3], parts[2])
      await bot.answerCallbackQuery(queryId, { text: `✅ Права: ${parts[3]}` })
      return showAllPlayers(chatId, msgId, parts[1])
    }

    if (action === 'kick') {
      await api.removePlayerFromRealm(parts[1], parts[2])
      await bot.answerCallbackQuery(queryId, { text: '🦵 Выгнан' })
      return showAllPlayers(chatId, msgId, parts[1])
    }

    if (action === 'ban' || action === 'unban') {
      action === 'ban' ? await api.banPlayerFromRealm(parts[1], parts[2]) : await api.unbanPlayerFromRealm(parts[1], parts[2])
      await bot.answerCallbackQuery(queryId, { text: action === 'ban' ? '🔨 Забанен' : '✅ Разбанен' })
      return showAllPlayers(chatId, msgId, parts[1])
    }

    if (action === 'invite') {
      waitInput(chatId, 'invite_xuid', { realmId: parts[1] })
      return editOrSend(chatId, msgId,
        '✏️ Введите *XUID* игрока \\(Xbox User ID\\):\n\n_Найти XUID: xboxgamertag\\.com_',
        { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`players:all:${parts[1]}`)]] } }
      )
    }

    if (action === 'slot') {
      const realm = await api.getRealmFromId(parts[1])
      await realm.changeActiveSlot(parseInt(parts[2]))
      await bot.answerCallbackQuery(queryId, { text: `🗂 Слот ${parts[2]} активен!` })
      return showSlots(chatId, msgId, parts[1])
    }

    if (action === 'download') {
      await editOrSend(chatId, msgId, `⏳ Скачиваю мир \\(слот ${parts[2]}\\)\\.\\.\\.`, { parse_mode: 'MarkdownV2' })
      const realm = await api.getRealmFromId(parts[1])
      const dl = await realm.getWorldDownload(); const buf = await dl.getBuffer()
      const fname = `${(realm.name||'realm').replace(/[^a-z0-9]/gi,'_')}_slot${parts[2]}_${Date.now()}.zip`
      const fp = path.join(BACKUPS_DIR, fname); fs.writeFileSync(fp, buf)
      await bot.sendDocument(chatId, fp, { caption: `💾 *${esc(realm.name)}*, слот ${parts[2]}`, parse_mode: 'MarkdownV2' })
      return showSlots(chatId, msgId, parts[1])
    }

    if (action === 'restore') {
      const realmId = parts[1]; const backupId = parts.slice(2).join(':')
      return editOrSend(chatId, msgId,
        `⚠️ *Восстановить бэкап?*\n\nТекущий мир будет заменён\\.`,
        { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [
          [{ text: '✅ Да', callback_data: `action:restore_confirm:${realmId}:${backupId}` },
           { text: '❌ Отмена', callback_data: `backups:list:${realmId}` }]
        ]}}
      )
    }
    if (action === 'restore_confirm') {
      const realmId = parts[1]; const backupId = parts.slice(2).join(':')
      await editOrSend(chatId, msgId, '⏳ Восстанавливаю\\.\\.\\.', { parse_mode: 'MarkdownV2' })
      const realm = await api.getRealmFromId(realmId); const backups = await realm.getBackups()
      const backup = backups.find(b => b.id === backupId)
      if (!backup) throw new Error('Бэкап не найден')
      await backup.restore()
      await bot.answerCallbackQuery(queryId, { text: '✅ Восстановлено!' })
      return showBackups(chatId, msgId, realmId)
    }

    if (action === 'rename') {
      waitInput(chatId, 'rename', { realmId: parts[1] })
      return editOrSend(chatId, msgId,
        '✏️ Введите *новое название* реалма:',
        { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[backBtn(`realm:${parts[1]}`)]] } }
      )
    }

    if (action === 'sub')    return showSubscription(chatId, msgId, parts[1])

    if (action === 'defperm') {
      return editOrSend(chatId, msgId,
        `🛡 *Права по умолчанию*\nВыберите уровень для новых игроков:`,
        { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [
          [
            { text: '👁 VISITOR',  callback_data: `action:defperm_set:${parts[1]}:VISITOR`  },
            { text: '👤 MEMBER',   callback_data: `action:defperm_set:${parts[1]}:MEMBER`   },
            { text: '⭐ OPERATOR', callback_data: `action:defperm_set:${parts[1]}:OPERATOR` },
          ],
          [backBtn(`realm:${parts[1]}`)],
        ]}}
      )
    }
    if (action === 'defperm_set') {
      await api.changeRealmDefaultPermission(parts[1], parts[2])
      await bot.answerCallbackQuery(queryId, { text: `✅ Права по умолч.: ${parts[2]}` })
      return showRealmCard(chatId, msgId, parts[1])
    }

    if (action === 'reset') {
      const realm = await api.getRealmFromId(parts[1])
      return editOrSend(chatId, msgId,
        `⚠️ *Сбросить реалм ${esc(realm.name)}?*\n\nВесь прогресс будет удалён\\. Это *необратимо*\\.`,
        { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [
          [{ text: '💥 Да, сбросить!', callback_data: `action:reset_confirm:${parts[1]}` },
           { text: '❌ Отмена',        callback_data: `realm:${parts[1]}` }]
        ]}}
      )
    }
    if (action === 'reset_confirm') {
      await api.resetRealm(parts[1])
      await bot.answerCallbackQuery(queryId, { text: '✅ Реалм сброшен' })
      return showRealmCard(chatId, msgId, parts[1])
    }

  } catch (e) {
    await bot.answerCallbackQuery(queryId, { text: `❌ ${e.message}`, show_alert: true }).catch(() => {})
    await editOrSend(chatId, msgId, `❌ *Ошибка:* ${esc(e.message)}`, {
      parse_mode: 'MarkdownV2',
      reply_markup: { inline_keyboard: [[{ text: '◀️ Главное меню', callback_data: 'menu:main' }]] }
    })
  }
}

// ─── Запуск ───────────────────────────────────────────────────────────────────
bot.on('polling_error', err => console.error('Polling error:', err.message))
console.log('🚀 Minecraft Realms Bot запущен! /menu для открытия меню.')
