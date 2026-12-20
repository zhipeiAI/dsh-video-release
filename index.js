/**
 * Host half of the video publisher.
 *
 * Owns the queue: a small JSON state file under `<DSH_HOME>/data/video-publisher`,
 * an HTTP route set the panel talks to, a timer that fires due items, and one
 * agent tool so the assistant manages the same queue from the conversation.
 *
 * Publishing is honest about credentials: the `assisted` channel (default)
 * marks an item ready and hands the user a copy-ready publish pack plus the
 * platform studio link, while the `webhook` channel performs a real POST to a
 * bridge endpoint the user configures.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as browser from './driver.js'

/** Cordis plugin name. */
export const name = 'video-publisher'
/** Services required to serve the panel, fire due items, and register the tool. */
export const inject = ['webServer', 'tools', 'timer']

const API_PATH = '/video-publisher/api'
const UPLOAD_PATH = '/video-publisher/upload'
const MEDIA_PREFIX = '/video-publisher/media'
const TICK_MS = 30_000

const ITEM_STATUSES = ['draft', 'scheduled', 'ready', 'publishing', 'published', 'failed']
const CHANNELS = ['assisted', 'webhook']

/** Platform display copy and creator-studio entry points. */
const PLATFORMS = {
  douyin: { label: '抖音', studio: 'https://creator.douyin.com/creator-micro/content/upload' },
  shipinhao: { label: '视频号', studio: 'https://channels.weixin.qq.com/platform/post/create' },
  xiaohongshu: { label: '小红书', studio: 'https://creator.xiaohongshu.com/publish/publish' },
}

/**
 * Platforms that own an independent publish time. Key = platform id, value = the
 * item field that stores its ISO time. Only these can be driven per platform.
 */
const TIMED_PLATFORMS = { douyin: 'douyinAt', shipinhao: 'shipinhaoAt', xiaohongshu: 'xiaohongshuAt' }

/**
 * 同一件作品发多个平台时的固定顺序：抖音先发，抖音完成后再启动视频号，再小红书。
 * 用户 2026-11-25 明确要求「优先发布抖音，完成发布后再启动视频号发布」。
 */
const PLATFORM_ORDER = ['douyin', 'shipinhao', 'xiaohongshu']

/** Sort platform ids by {@link PLATFORM_ORDER}; unknown ids go last, order preserved. */
function sortPlatforms(platforms) {
  const weight = id => {
    const index = PLATFORM_ORDER.indexOf(id)
    return index < 0 ? PLATFORM_ORDER.length : index
  }
  return platforms.slice().sort((left, right) => weight(left) - weight(right))
}

/** The user's default browser install dir, used by the browser half. */
// 默认用 360 安全浏览器：它一直是用户日常登录账号的那个浏览器，登录态现成。
const DEFAULT_BROWSER_DIR = join(homedir(), 'AppData', 'Roaming', '360se6', 'Application')

function dataDirectory() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'data', 'video-publisher')
}

/** 正在跑的派发（`<itemId>:<platform>`），防止同一条被并发触发两次。 */
const inFlight = new Set()

function stateFile() {
  return join(dataDirectory(), 'state.json')
}

function mediaDirectory() {
  const dir = join(dataDirectory(), 'media')
  mkdirSync(dir, { recursive: true })
  return dir
}

function blankState() {
  return {
    version: 1,
    settings: {
      channel: 'assisted',
      webhookUrl: '',
      webhookToken: '',
      defaultPlatforms: ['douyin'],
      autoPublishDue: true,
      defaultLocation: '',
      browserDir: DEFAULT_BROWSER_DIR,
      browserPort: 9333,
      browserAuto: true,
      douyinAccount: '',
      watchdog: true,
      watchdogMs: 5000,
      sound: true,
      parallel: true,
      shutdownAfterPublish: false,
      batchGapMs: 3000,
      // 用户要求（m07818）：卡住就自动重试，直到这个平台发布成功为止。
      maxAttemptsPerPlatform: 4,
      retryGapMs: 15000,
      // 用户反馈（m09932）：一次发 3 条时，不能让一条视频的一个平台把整批堵住。
      // 一个平台「一次尝试」最多这么多分钟就放弃（记失败原因），批量里每条视频每个平台最多试几次。
      platformDeadlineMinutes: 12,
      platformIdleMinutes: 5,
      batchMaxAttempts: 2,
    },
    draft: null,
    items: [],
  }
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function asStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.filter(entry => typeof entry === 'string').map(entry => entry.trim()).filter(Boolean)
}

/** Normalise an ISO time field; anything unparseable becomes an empty string. */
function normalizeStamp(value, fallback) {
  const raw = asString(value !== undefined ? value : fallback)
  if (!raw) return ''
  const stamp = Date.parse(raw)
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : ''
}

/** Shallow-merge plain objects, ignoring anything that is not one. */
function mergeMaps(...sources) {
  const merged = {}
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue
    Object.assign(merged, source)
  }
  return merged
}

function normalizeItem(raw, previous) {
  const now = new Date().toISOString()
  const source = raw && typeof raw === 'object' ? raw : {}
  const base = previous && typeof previous === 'object' ? previous : {}
  const platforms = asStringArray(source.platforms !== undefined ? source.platforms : base.platforms)
    .filter(id => PLATFORMS[id])
  const chosen = platforms.length > 0 ? sortPlatforms(platforms) : ['douyin']
  const douyinAt = normalizeStamp(source.douyinAt, base.douyinAt)
  const shipinhaoAt = normalizeStamp(source.shipinhaoAt, base.shipinhaoAt)
  const xiaohongshuAt = normalizeStamp(source.xiaohongshuAt, base.xiaohongshuAt)
  const stamps = []
  for (const platform of chosen) {
    const key = TIMED_PLATFORMS[platform]
    if (!key) continue
    const value = normalizeStamp(source[key], base[key])
    if (value) stamps.push(Date.parse(value))
  }
  const dueAt = stamps.length > 0
    ? new Date(Math.min(...stamps)).toISOString()
    : asString(source.dueAt, asString(base.dueAt, ''))
  return {
    id: asString(source.id) || asString(base.id) || `vp_${randomUUID().slice(0, 8)}`,
    title: asString(source.title, asString(base.title, '')),
    description: asString(source.description, asString(base.description, '')),
    tags: asStringArray(source.tags !== undefined ? source.tags : base.tags),
    collection: asString(source.collection, asString(base.collection, '')),
    location: asString(source.location, asString(base.location, '')),
    platforms: chosen,
    mediaPath: asString(source.mediaPath, asString(base.mediaPath, '')),
    mediaName: asString(source.mediaName, asString(base.mediaName, '')),
    mediaSize: Number.isFinite(source.mediaSize) ? Number(source.mediaSize) : (Number(base.mediaSize) || 0),
    coverPath: asString(source.coverPath, asString(base.coverPath, '')),
    douyinAt,
    shipinhaoAt,
    xiaohongshuAt,
    dueAt,
    status: ITEM_STATUSES.includes(source.status) ? source.status : (ITEM_STATUSES.includes(base.status) ? base.status : 'draft'),
    note: asString(source.note, asString(base.note, '')),
    channelResult: asString(source.channelResult, asString(base.channelResult, '')),
    publishedAt: asString(source.publishedAt, asString(base.publishedAt, '')),
    dispatched: mergeMaps(base.dispatched, source.dispatched),
    outcomes: mergeMaps(base.outcomes, source.outcomes),
    committed: mergeMaps(base.committed, source.committed),
    createdAt: asString(base.createdAt) || now,
    updatedAt: now,
    attempts: Array.isArray(source.attempts) ? source.attempts.slice(0, 20) : (Array.isArray(base.attempts) ? base.attempts.slice(0, 20) : []),
  }
}

/** Last state that parsed cleanly in this process; a transient read failure must not look like "empty queue". */
let memoryState = null

function sleepSync(ms) {
  const until = Date.now() + ms
  while (Date.now() < until) { /* a few tens of ms, only on a failed read */ }
}

/** @returns the parsed document, null when there is no file yet, undefined when the read failed. */
function readStateFile() {
  const file = stateFile()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      if (!existsSync(file)) return null
      const text = readFileSync(file, 'utf8')
      if (!text.trim()) return null
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') return parsed
      return undefined
    } catch {
      /* transient lock during another instance's rename, or a partial write: retry. */
    }
    sleepSync(40 + attempt * 40)
  }
  return undefined
}

function loadState() {
  const parsed = readStateFile()
  if (parsed === undefined) {
    return memoryState ? JSON.parse(JSON.stringify(memoryState)) : blankState()
  }
  const state = blankState()
  if (parsed) {
    if (parsed.draft && typeof parsed.draft === 'object') state.draft = parsed.draft
    if (parsed.settings && typeof parsed.settings === 'object') {
      state.settings = { ...state.settings, ...parsed.settings }
    }
    // 浏览器目录必须是「目录」，历史上出现过被填成 chrome.exe 全路径的情况，
    // 那样 exeOf() 会拼成 …\chrome.exe\chrome.exe，启动永远失败。
    const rawDir = String(state.settings.browserDir || '').trim()
    if (/\.exe$/i.test(rawDir)) {
      // 存的不是目录而是 exe 全路径，属于坏数据：直接按默认（360se）重置，不视为用户选择。
      state.settings.browserDir = DEFAULT_BROWSER_DIR
    }
    // 用户要求默认回到 360 安全浏览器（它的登录态现成）。
    // 旧状态里存的是 Chrome 路径，这里做一次静默迁移；只有用户在面板里显式改过（browserDirLocked）
    // 才保留，避免以后想换回 Chrome 又被改回去。
    if (!state.settings.browserDirLocked) {
      const dir360 = join(homedir(), 'AppData', 'Roaming', '360se6', 'Application')
      const stored = String(state.settings.browserDir || '')
      if ((!stored || /[\\/]Google[\\/]Chrome[\\/]/i.test(stored)) && existsSync(join(dir360, '360se.exe'))) {
        state.settings.browserDir = dir360
      }
    }
    // 「不占屏幕 / 显示隐藏浏览器」已按用户要求推翻，清掉旧状态里残留的开关。
    delete state.settings.browserVisible
    if (Array.isArray(parsed.items)) {
      state.items = parsed.items.map(item => normalizeItem(item, undefined))
    }
  }
  if (!CHANNELS.includes(state.settings.channel)) state.settings.channel = 'assisted'
  if (state.settings.channel === 'webhook' && !asString(state.settings.webhookUrl, '')) state.settings.channel = 'assisted'
  for (const item of state.items) {
    if (item.status !== 'publishing') continue
    // 插件重启后不可能还有派发在跑：停在 publishing 的条目必须收尾，否则会永远卡住。
    settleStatus(item)
    if (item.status === 'publishing') {
      item.status = 'failed'
      item.channelResult = '上一次发布没跑完（插件重启或浏览器窗口被关掉了），这次没发出去；重新点一次发布即可。'
    }
  }
  memoryState = JSON.parse(JSON.stringify(state))
  return state
}

function saveState(state) {
  const file = stateFile()
  mkdirSync(dirname(file), { recursive: true })
  // 防陈旧覆盖：磁盘上若已有同一 id 且更新时间更晚的条目（例如热重载前那版模块还在跑），
  // 以磁盘为准，别让旧流程把新结果盖回去。
  try {
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    if (onDisk && Array.isArray(onDisk.items)) {
      const newer = new Map()
      for (const row of onDisk.items) {
        if (row && row.id) newer.set(row.id, Date.parse(row.updatedAt || '') || 0)
      }
      state.items = state.items.map((item) => {
        const stamp = newer.get(item.id)
        if (!stamp) return item
        const mine = Date.parse(item.updatedAt || '') || 0
        if (stamp > mine) {
          const kept = onDisk.items.find((row) => row && row.id === item.id)
          if (kept) return normalizeItem(kept, item)
        }
        return item
      })
    }
  } catch {
    /* 读不到或解析不了就按内存写，别因为这一步挡住保存。 */
  }
  // 并发写：三个平台同时跑时会同时 saveState，临时文件名必须唯一，否则 rename 会互相踩。
  const temporary = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`
  writeFileSync(temporary, JSON.stringify(state, null, 2), 'utf8')
  // 保存前把上一版留一份 .bak：写坏了还能捞回来，队列绝不会因为一次坏写就没了。
  try {
    if (existsSync(file)) copyFileSync(file, `${file}.bak`)
  } catch {
    /* 备份失败不阻塞主保存，但也不会静默吞掉数据：主文件仍然只做原子替换。 */
  }
  renameSync(temporary, file)
  memoryState = JSON.parse(JSON.stringify(state))
}

/** The publish pack one channel receives: metadata plus the local media reference. */
function publishPack(item, platform) {
  return {
    id: item.id,
    title: item.title,
    description: item.description,
    tags: item.tags.map(tag => (tag.startsWith('#') ? tag : `#${tag}`)),
    collection: item.collection,
    location: item.location,
    platforms: item.platforms,
    platform: platform || '',
    platformTimes: { douyin: item.douyinAt, shipinhao: item.shipinhaoAt, xiaohongshu: item.xiaohongshuAt },
    mediaPath: item.mediaPath,
    coverPath: item.coverPath,
    dueAt: item.dueAt,
    publishAt: new Date().toISOString(),
  }
}

function mediaUrl(absolutePath) {
  if (!absolutePath) return ''
  return `${MEDIA_PREFIX}/${encodeURIComponent(basename(absolutePath))}`
}

function presentItem(item) {
  return {
    ...item,
    mediaUrl: mediaUrl(item.mediaPath),
    coverUrl: mediaUrl(item.coverPath),
    mediaExists: item.mediaPath ? existsSync(item.mediaPath) : false,
  }
}

function presentState(state) {
  const rank = item => (item.dueAt ? 0 : 1)
  return {
    batching: Boolean(globalThis.__videoPublisherBatch),
    // 面板用它显示「第 2/3 条 · 标题 · 视频号」：以前一条在跑时面板什么都没变，看起来像卡死。
    batch: globalThis.__videoPublisherBatch
      ? {
          index: Number(globalThis.__videoPublisherBatch.index) || 0,
          total: Number(globalThis.__videoPublisherBatch.total) || 0,
          title: String(globalThis.__videoPublisherBatch.title || ''),
          platform: String(globalThis.__videoPublisherBatch.platform || ''),
          dry: Boolean(globalThis.__videoPublisherBatch.dry),
          startedAt: Number(globalThis.__videoPublisherBatch.startedAt) || 0,
        }
      : null,
    stopped: Boolean(globalThis.__videoPublisherAbort),
    stopReason: globalThis.__videoPublisherAbort ? globalThis.__videoPublisherAbort.reason : '',
    settings: state.settings,
    items: state.items
      .slice()
      .sort((left, right) => {
        // 排期顺序：有排期的按时间从早到晚排在前面，没排期的按最近改动排在后面。
        const rankDiff = rank(left) - rank(right)
        if (rankDiff !== 0) return rankDiff
        if (rank(left) === 0) return left.dueAt.localeCompare(right.dueAt)
        return right.updatedAt.localeCompare(left.updatedAt)
      })
      .map(presentItem),
    platforms: PLATFORMS,
    mediaPrefix: MEDIA_PREFIX,
    draft: state.draft || null,
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function readJsonBody(request) {
  return request.json().then(
    value => (value && typeof value === 'object' ? value : {}),
    () => ({}),
  )
}

function findItem(state, id) {
  return state.items.find(item => item.id === id)
}

/**
 * Which platforms of this item are due right now.
 * @param item - the queue item.
 * @param now - epoch milliseconds to compare against.
 * @returns the platform ids whose own time has passed and that have not run yet.
 */
function duePlatforms(item, now = Date.now()) {
  if (item.status === 'published' || item.status === 'failed') return []
  const due = []
  for (const platform of item.platforms) {
    const key = TIMED_PLATFORMS[platform]
    if (!key) continue
    const stamp = Date.parse(item[key] || '')
    if (!Number.isFinite(stamp)) continue
    if (item.dispatched[platform]) continue
    if (stamp <= now) due.push(platform)
  }
  return due
}

/** Fold the per-platform outcomes into the single status the panel shows. */
function settleStatus(item) {
  const timed = item.platforms.filter(platform => {
    const key = TIMED_PLATFORMS[platform]
    return Boolean(key && item[key])
  })
  const scope = timed.length > 0 ? timed : item.platforms
  const done = scope.filter(platform => item.outcomes[platform])
  const pending = scope.filter(platform => !item.outcomes[platform])
  if (done.length === 0) return
  if (pending.length > 0) {
    item.status = 'scheduled'
    return
  }
  const failed = done.some(platform => item.outcomes[platform].status === 'failed')
  const published = done.every(platform => item.outcomes[platform].status === 'published')
  const allScheduled = done.every(platform => ['scheduled', 'published'].includes(item.outcomes[platform].status))
  item.status = failed ? 'failed' : (published ? 'published' : (allScheduled ? 'scheduled' : 'ready'))
  if (published && !item.publishedAt) item.publishedAt = new Date().toISOString()
}

/**
 * Hand one platform of one item to the real browser and report what happened.
 * @param state - live state, for the browser settings.
 * @param item - the queue item being published.
 * @param platform - platform id to drive.
 * @param mode - `publish` clicks the platform's publish button, `schedule` stops at a readied form.
 * @returns {status, message, steps} where status is ready / published / failed.
 */
async function runBrowserPublish(state, item, platform, mode, options = {}) {
  const steps = []
  const settings = state.settings
  const dir = settings.browserDir || DEFAULT_BROWSER_DIR
  const port = settings.browserPort || 9333
  if (globalThis.__videoPublisherAbort) {
    return { status: 'failed', message: `已被手动停止（${globalThis.__videoPublisherAbort.reason || '用户点了「停止发布」'}），这一步没有执行`, steps }
  }
  const launch = await browser.launch({ dir, port, startUrl: '' })
  if (!launch.ok) {
    return { status: 'failed', message: launch.message || '浏览器没起来', steps }
  }
  if (launch.restarted) steps.push('浏览器原来没开调试端口，已自动关掉重开（登录状态保留）')
  steps.push(`浏览器就绪（${launch.browser || 'Chromium'}，端口 ${port}）`)
  if (platform !== 'douyin' && platform !== 'shipinhao') {
    steps.push('先自动填好表单，发布按钮留给你')
  }
  const flow = platform === 'douyin'
    ? browser.publishDouyin
    : platform === 'shipinhao'
      ? browser.publishChannels
      : platform === 'xiaohongshu'
        ? browser.publishXiaohongshu
        : null
  if (!flow) {
    return { status: 'failed', message: `${PLATFORMS[platform].label}还没做浏览器自动发布`, steps }
  }
  if (!item.mediaPath || !existsSync(item.mediaPath)) {
    return { status: 'failed', message: '这条还没有可用的视频文件，先把文件传上来或填一个存在的路径', steps }
  }
  const stopBeforeClick = Boolean(options.stopBeforeClick)
  const watch = {
    enabled: settings.watchdog !== false,
    intervalMs: Number(settings.watchdogMs) > 0 ? Number(settings.watchdogMs) : 5000,
  }
  let result
  try {
    result = await runWithProgressWatchdog(
      () => flow({ port, item, mode, steps, stopBeforeClick, watch, expectAccount: platform === 'douyin' ? settings.douyinAccount || '' : '' }),
      steps,
      PLATFORMS[platform].label,
      {
        // 用户反馈（m09932）：三条一起发时，第一条发完第二条迟迟不动 = 单个平台能拖太久。
        // 现在给「一个平台的一次尝试」一个明确的时间预算：默认 12 分钟（上传 + 核对 + 点发布都够），
        // 到点就放弃这个组合、记失败原因，把机会让给下一条视频，而不是让它一个人占着一整批。
        hardMinutes: Math.max(4, Math.min(35, Number(settings.platformDeadlineMinutes) || 12)),
        idleMinutes: Math.max(2, Math.min(10, Number(settings.platformIdleMinutes) || 5)),
      },
    )
  } catch (error) {
    if (error && error.code === 'ABORTED') {
      steps.push('手动停止：流程在这一步被中断')
      return { status: 'failed', message: error.message, steps }
    }
    throw error
  }
  if (result.needsLogin) return { status: 'failed', message: result.message, steps }
  if (result.aborted) return { status: 'failed', message: result.message, steps }
  // 定时模式点「发布」= 在平台侧建一条定时任务，所以成功后仍是 scheduled（到点平台自己发）；
  // 立即模式点「发布」= 真的发出去了，记 published；
  // 试填并核对（stopBeforeClick）= 只填表 + 核对，停在点「发布」之前，记 ready。
  const okStatus = stopBeforeClick ? 'ready' : (mode === 'publish' ? 'published' : 'scheduled')
  // 「提交了但没核对完」不等于失败：动作记录里已经有发布请求 / 跳页 / 转圈的证据，
  // 说明平台那边收到了，只是这一轮没等到回执。这种情况记成功，并注明「待核对」，
  // 否则用户会以为没发出去，反复重跑，反而在平台上造出重复任务。
  const submittedEvidence = steps.some((text) => /已经发出发布请求|页面一直在转圈|页面跳到了/.test(String(text)))
  const okLike = Boolean(result.ok) || submittedEvidence
  return {
    status: okLike ? okStatus : 'failed',
    message: okLike && !result.ok && submittedEvidence
      ? `${result.message || '已提交'}（已提交到平台；后台核对没跑完，稍后到内容管理看一眼）`
      : (result.message || '浏览器流程结束'),
    steps,
  }
}

/**
 * 流程看门狗：以前是「整个平台流程一律 12 分钟」，这条规矩才是真正的 bug——
 * 一条 200MB 视频光上传就要 5~10 分钟，加上转圈、点发布、回后台核对，正常流程必然超过 12 分钟，
 * 于是每一次正常发布都被判成「失败」（用户看到的「一直发不出去」就是这么来的）。
 * 现在改成**无进展**才放弃：只要动作记录还在增加，就认为流程活着；
 * 连续 idleMinutes 分钟一条新步骤都没有，才算真的卡住。另外留一个总时长硬上限。
 */
function runWithProgressWatchdog(flow, steps, label, options = {}) {
  const hardMinutes = Number(options.hardMinutes) > 0 ? Number(options.hardMinutes) : 35
  const idleMinutes = Number(options.idleMinutes) > 0 ? Number(options.idleMinutes) : 6
  return new Promise((resolve) => {
    let settled = false
    let lastCount = steps.length
    let lastChange = Date.now()
    const started = Date.now()
    let timer = null
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearInterval(timer)
      resolve(value)
    }
    Promise.resolve()
      .then(flow)
      .then(finish)
      .catch((error) => finish({ ok: false, message: error instanceof Error ? error.message : String(error) }))
    timer = setInterval(() => {
      if (settled) return
      if (Date.now() - started > hardMinutes * 60_000) {
        finish({ ok: false, timedOut: true, message: `${label}超过 ${hardMinutes} 分钟还没结束，这次放弃（总时长上限）` })
        return
      }
      if (steps.length !== lastCount) {
        lastCount = steps.length
        lastChange = Date.now()
        return
      }
      if (Date.now() - lastChange > idleMinutes * 60_000) {
        finish({ ok: false, timedOut: true, message: `${label}连续 ${idleMinutes} 分钟没有任何新动作（真的卡住了），这次先放弃；动作记录里最后一步就是卡住的地方` })
      }
    }, 5000)
  })
}
/** 发布成功后响一声（用户 2026-11-27 要求）。
 * 不依赖任何 npm 包：调 Windows 自带的 PowerShell 播系统提示音，并且不和面板抢焦点。
 */
function playSuccessSound(label) {
  try {
    const script = [
      "[System.Media.SystemSounds]::Asterisk.Play()",
      "Start-Sleep -Milliseconds 350",
      "[System.Media.SystemSounds]::Exclamation.Play()",
    ].join('; ')
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { detached: true, stdio: 'ignore', windowsHide: true },
    )
    child.unref()
    return `${label || ''}发布成功，已响提示音`
  } catch (error) {
    return `提示音没响起来（${error && error.message ? error.message : '未知原因'}）`
  }
}

/**
 * 发布完成后自动关机（用户 2026-12-01 要求）。
 * 用系统 shutdown，默认留 120 秒缓冲：`shutdown /a` 可以取消。
 */
function performShutdown(delaySeconds = 120) {
  try {
    const seconds = Math.max(30, Math.trunc(Number(delaySeconds) || 120))
    const child = spawn('shutdown', ['/s', '/t', String(seconds), '/c', 'DSH 视频发布台：本轮发布已完成，自动关机（要取消请运行 shutdown /a）'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    return `${seconds} 秒后自动关机（要取消请运行 shutdown /a）`
  } catch (error) {
    return `关机没执行成功（${error && error.message ? error.message : '未知原因'}）`
  }
}

/**
 * Publish one platform of one item through the configured channel and record the outcome.
 * @param state - live state the item belongs to.
 * @param item - the item to dispatch.
 * @param platform - platform id this dispatch is for.
 * @param reason - why this dispatch happened, recorded in the attempt history.
 * @returns the settled item.
 */
async function dispatchPlatform(state, item, platform, reason) {
  const label = PLATFORMS[platform] ? PLATFORMS[platform].label : platform
  // 同一条同一平台只允许一个派发在跑：浏览器里两个流程抢同一个标签页会互相把表单刷掉。
  const flightKey = `${item.id}:${platform}`
  if (inFlight.has(flightKey)) {
    item.channelResult = `${label}正在发布中，这一次没有重复触发`
    return item
  }
  inFlight.add(flightKey)
  // 插件热重载会换掉模块实例，但上一版模块里还在跑的浏览器流程不会自己停；
  // 用一个挂在 globalThis 上的进程级锁，防止旧流程和新流程抢同一个标签页。
  const shared = (globalThis.__videoPublisherRunning ||= new Map())
  const startedAt = Date.now()
  const stale = shared.get(flightKey)
  if (stale && startedAt - stale < 30 * 60 * 1000) {
    inFlight.delete(flightKey)
    item.channelResult = `${label}上一次发布还没结束，这一次没有重复触发`
    return item
  }
  shared.set(flightKey, startedAt)
  try {
    return await dispatchPlatformInner(state, item, platform, reason, label)
  } finally {
    inFlight.delete(flightKey)
    if (shared.get(flightKey) === startedAt) shared.delete(flightKey)
  }
}

/** ISO 时间 → 本地（北京时间）「2026-12-09 17:00」，只用于给人看的提示文案。 */
function formatLocalStamp(value) {
  const time = Date.parse(String(value || ''))
  if (!Number.isFinite(time)) return String(value || '')
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(time))
  const get = (type) => (parts.find((part) => part.type === type) || {}).value || ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

/** 从「…（时间 2026-12-03 17:00）…」这类记录里取出发布时间，用来判断是不是同一个定时任务。 */
function stampFromMessage(message) {
  const matched = String(message || '').match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/)
  if (!matched) return ''
  const stamp = Date.parse(`${matched[1]}T${matched[2]}:00+08:00`)
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : ''
}

/**
 * The actual dispatch body of {@link dispatchPlatform}, run under the in-flight guard.
 * @param state - live state the item belongs to.
 * @param item - the item to dispatch.
 * @param platform - platform id this dispatch is for.
 * @param reason - why this dispatch happened, recorded in the attempt history.
 * @param label - display label of the platform.
 * @returns the settled item.
 */
async function dispatchPlatformInner(state, item, platform, reason, label) {
  // 重复提交护栏：这个平台已经提交成功过（平台上已有排队中的定时任务），别再交一遍，
  // 否则同一个标题会在平台侧出现两条（2026-11-30 抖音上就出现过重复）。
  // 以 item.committed 为准：outcomes 会被重跑清掉，committed 一旦写入就一直在。
  const previous = item.outcomes && item.outcomes[platform]
  const committed = item.committed && item.committed[platform]
  const stampKey = TIMED_PLATFORMS[platform]
  const targetStamp = stampKey && item[stampKey] ? new Date(item[stampKey]).toISOString() : ''
  if (reason !== 'dryrun' && (committed || previous) && (previous || committed).status && ['scheduled', 'published'].includes((committed || previous).status)) {
    const known = committed || previous
    // 只有「提交的就是这个时间」才算重复；发布时间被改过时按新时间重新提交（否则用户改排期后永远发不出去）。
    const knownStamp = known.stamp || stampFromMessage(known.message)
    const sameMoment = Boolean(knownStamp) && Boolean(targetStamp) ? knownStamp === targetStamp : true
    if (sameMoment) {
      item.channelResult = `${label}之前已经提交成功（${known.message}），这次没有重复提交`
      item.outcomes[platform] = { status: known.status, message: item.channelResult, at: new Date().toISOString() }
      item.updatedAt = new Date().toISOString()
      saveState(state)
      return { outcome: known.status, message: item.channelResult, reused: true }
    }
    // 时间改了：清掉旧记录，按新的发布时间重新提交。
    if (item.committed) delete item.committed[platform]
    if (item.outcomes) delete item.outcomes[platform]
  }
  if (item.status !== 'published') item.status = 'publishing'
  item.dispatched[platform] = new Date().toISOString()
  item.updatedAt = item.dispatched[platform]
  saveState(state)

  const { channel, webhookUrl, webhookToken } = state.settings
  let outcome = 'ready'
  let message = `${label}到点了：这条没有可用的视频文件（或浏览器自动发布被关掉），所以没有自动上传`
  let lastSteps = []
  const canDriveBrowser = state.settings.browserAuto && item.mediaPath && existsSync(item.mediaPath)
  const useWebhook = channel === 'webhook' && Boolean(webhookUrl)

  if (canDriveBrowser && !useWebhook) {
    // 平台发布时间还没到 ⇒ 这一次是「把定时任务交给平台」：填时间 + 核对 + 提交定时，绝不立即发。
    // 只有没设时间（或时间已过）时，「立即发布」才是真的现在发。
    const stampMs = stampKey ? Date.parse(item[stampKey] || '') : NaN
    // 时间已经过去：平台会把时间框清空（还会弹「发布时间不能早于当前时间」），
    // 旧逻辑会默默改成「立即发布」，用户看到的却是「点了没反应」。
    // 现在明确拦下并说明原因，绝不把一条排期偷换成立即发布。
    if (stampKey && Number.isFinite(stampMs) && stampMs <= Date.now() + 60_000) {
      const shown = formatLocalStamp(item[stampKey])
      const early = `${label}的定时时间「${shown}」已经过了，平台不接受过去的定时，所以这次没有发。`
      const hint = '要去面板里把这个时间改成未来，或者把时间清空后再点发布（那样会立即发布）。'
      item.status = 'failed'
      item.channelResult = `${early}${hint}`
      item.attempts.unshift({
        at: new Date().toISOString(),
        platform,
        ok: false,
        message: item.channelResult,
        steps: [early, hint],
      })
      item.attempts = item.attempts.slice(0, 20)
      item.updatedAt = new Date().toISOString()
      saveState(state)
      return { outcome: 'failed', message: item.channelResult }
    }
    const future = Number.isFinite(stampMs) && stampMs > Date.now() + 60_000
    const mode = future || reason !== 'manual' ? 'schedule' : 'publish'
    if (future) {
      lastSteps.push(`这条设了${label}发布时间 ${item[stampKey]}，这次按「定时发布」提交到平台，不会立即发出`)
    }
    try {
      // 一次点击、三平台依次跑：每个平台开跑前换一个干净的浏览器（关掉再拉起）。
      // 不这么做的话，上一个平台残留的标签页、弹窗、占着内存的编辑器会让下一个平台
      // 的 Runtime.evaluate 直接超时（实测抖音那条一卡就是九分钟，然后报调试命令超时）。
      try {
        const browserPort = state.settings.browserPort || 9333
        await browser.closeAll(browserPort, browser.profileFor(state.settings.browserDir))
        await new Promise(resolve => setTimeout(resolve, 1500))
        lastSteps.push(`开跑${label}前把浏览器重启一遍，保证是干净的页面`)
      } catch (error) {
        lastSteps.push(`重启浏览器没成功（${error && error.message ? error.message : error}），继续用现有的浏览器`)
      }
      // 进度可见：流程跑的过程中每 15 秒把最后两步写进 channelResult，
      // 面板和诊断都能看到卡在哪一步（正式结果在流程结束时覆盖）。
      const progress = setInterval(() => {
        try {
          if (!lastSteps.length) return
          item.channelResult = `进行中（${label}）：${lastSteps.slice(-2).join(' | ')}`
          item.updatedAt = new Date().toISOString()
          saveState(state)
        } catch {
          /* 进度写入失败不影响发布 */
        }
      }, 15000)
      if (typeof progress.unref === 'function') progress.unref()
      try {
        const result = await runBrowserPublish(state, item, platform, mode, { stopBeforeClick: reason === 'dryrun' })
        outcome = result.status
        message = result.message
        lastSteps = result.steps || lastSteps
      } finally {
        clearInterval(progress)
      }
    } catch (error) {
      outcome = 'failed'
      message = `${label}浏览器操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (useWebhook) {
    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          ...(webhookToken ? { authorization: `Bearer ${webhookToken}` } : {}),
        },
        body: JSON.stringify(publishPack(item, platform)),
        signal: AbortSignal.timeout(60_000),
      })
      const text = await response.text().catch(() => '')
      if (response.ok) {
        outcome = 'published'
        message = `${label}通道返回 ${response.status}`
      } else {
        outcome = 'failed'
        message = `${label}通道返回 ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`
      }
    } catch (error) {
      outcome = 'failed'
      message = `${label}通道调用失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  const settledAt = new Date().toISOString()
  if (reason === 'dryrun') {
    // 试填并核对：只留核对结果，不留「已派发」的痕迹，否则到点的定时任务会被跳过。
    delete item.dispatched[platform]
    // 状态也不能停在 publishing（试填并没有真的提交），按条目自己的时间重新落一次。
    const stamps = Object.values(TIMED_PLATFORMS)
      .map((key) => Date.parse(item[key] || ''))
      .filter((value) => Number.isFinite(value))
    item.status = stamps.length > 0 && Math.min(...stamps) > Date.now() ? 'scheduled' : 'ready'
    item.channelResult = message
    item.attempts = [{ at: settledAt, reason, platform, result: outcome, message, steps: lastSteps }, ...item.attempts].slice(0, 20)
    item.updatedAt = settledAt
    saveState(state)
    return item
  }
  item.outcomes[platform] = { status: outcome, message, at: settledAt }
  // 「已经提交到平台」的永久标记：outcomes 会被 publish/resetDispatch 清掉，
  // 这个标记只在真正成功时写入，用来防止重复提交（用户反复重跑时最容易踩）。
  if (outcome === 'scheduled' || outcome === 'published') {
    item.committed = item.committed || {}
    item.committed[platform] = { status: outcome, message, at: settledAt, stamp: targetStamp || '' }
  }
  item.channelResult = message
  item.attempts = [{ at: settledAt, reason, platform, result: outcome, message, steps: lastSteps }, ...item.attempts].slice(0, 20)
  item.updatedAt = settledAt
  settleStatus(item)
  saveState(state)
  // 真正发出去、或在平台侧提交成功定时任务，都响一声（用户 2026-11-27 要求）。
  if ((outcome === 'published' || outcome === 'scheduled') && state.settings.sound !== false) {
    playSuccessSound(label)
  }
  return item
}

/**
 * Publish every selected platform of one item right now.
 * @param state - live state the item belongs to.
 * @param item - the item to dispatch.
 * @param reason - why this dispatch happened, recorded in the attempt history.
 * @returns the settled item.
 */
async function dispatchItem(state, item, reason, only = null, options = {}) {
  const wanted = Array.isArray(only) && only.length > 0 ? new Set(only) : null
  const ordered = sortPlatforms(item.platforms.filter(platform => PLATFORMS[platform] && (!wanted || wanted.has(platform))))
  // 用户要求（m07283）：三个平台**同时**发布，不再一个一个来。
  // 每个平台各用一个标签页、互不等待；勾了「按顺序」（settings.parallel === false）时退回串行。
  // 并行时错开 2 秒启动：三条 200MB+ 视频一起传会把抖音/视频号的页面压到无响应。
  const parallel = state.settings.parallel !== false
  const announce = (platform) => {
    if (typeof options.onPlatform === 'function') {
      try {
        options.onPlatform(platform)
      } catch {
        /* 进度通知不能影响发布 */
      }
    }
  }
  if (parallel && ordered.length > 1) {
    await Promise.all(
      ordered.map(async (platform, index) => {
        try {
          announce(platform)
          if (index > 0) await new Promise(resolve => setTimeout(resolve, index * 2_000))
          await pushWithRetries(state, item, platform, reason, options)
        } catch {
          /* pushWithRetries 自己会记录失败，一个平台失败不能影响其它平台 */
        }
      }),
    )
    return item
  }
  for (const platform of ordered) {
    try {
      announce(platform)
      await pushWithRetries(state, item, platform, reason, options)
    } catch {
      /* pushWithRetries records its own failure; one platform must not stop the rest. */
    }
  }
  return item
}

/**
 * 用户要求（m07818）：卡住就不断重试，直到这个平台发布成功为止。
 * 每次重试前先把这个平台的旧结果清掉，否则「重复提交」护栏会把重试直接挡回来；
 * 三次以上失败时把浏览器里同站的残留标签页关掉（流程开头也会关），避免在坏页面上继续点。
 */
async function pushWithRetries(state, item, platform, reason, options = {}) {
  const label = PLATFORMS[platform].label
  const port = state.settings.browserPort || 9333
  // 批量发布时每条视频的重试次数要更少：一条卡住的平台不能把后面几条堵死（m09932）。
  const configured = Number(options.maxAttempts ?? state.settings.maxAttemptsPerPlatform)
  const maxAttempts = Math.max(1, Math.min(10, Math.trunc(configured || 4)))
  const retryGapMs = Math.max(0, Math.min(600_000, Number(state.settings.retryGapMs ?? 15_000)))
  let outcome = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (globalThis.__videoPublisherAbort) {
      // 以前这里只把结果返回给 dispatchItem，dispatchItem 又把返回值丢掉了，
      // 于是用户点了发布却什么都不发生（状态还是 draft、动作记录为空）。
      // 现在把「这一步被停止标记拦住」写进这条视频的记录里，面板上能直接看到原因。
      const why = globalThis.__videoPublisherAbort.reason || '用户点了「停止发布」'
      const message = `已被手动停止（${why}），这一步没有执行；点「已停止 · 继续」解除后再发布`
      const stoppedOutcome = outcome || { status: 'failed', message }
      if (!outcome) {
        item.channelResult = message
        item.attempts = [
          { at: new Date().toISOString(), reason, platform, result: 'failed', message, steps: [message] },
          ...(item.attempts || []),
        ].slice(0, 20)
        if (item.status !== 'published') item.status = 'failed'
        item.updatedAt = new Date().toISOString()
        saveState(state)
      }
      return stoppedOutcome
    }
    if (attempt > 1) {
      delete item.outcomes[platform]
      delete item.dispatched[platform]
      item.status = 'publishing'
      saveState(state)
      // 上一轮多半是 360se 被拖到 Runtime.evaluate 无响应才失败的：光重试同一个浏览器只会再卡一次，
      // 所以从第 2 次开始先把浏览器整个重启，再重新走一遍流程。
      try {
        await browser.closeAll(port, browser.profileFor(state.settings.browserDir))
      } catch (error) {
        /* 关不掉也无所谓，下一步 launch 会再试 */
      }
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
    outcome = await dispatchPlatform(state, item, platform, reason)
    const done = Boolean(outcome && (outcome.status === 'scheduled' || outcome.status === 'published'))
    if (done || globalThis.__videoPublisherAbort) return outcome
    if (attempt < maxAttempts) {
      const why = String((outcome && outcome.message) || '').replace(/\s+/g, ' ').slice(0, 80)
      item.channelResult = `${label}第 ${attempt} 次没成（${why}），${Math.round(retryGapMs / 1000)} 秒后自动重试（第 ${attempt + 1}/${maxAttempts} 次）`
      saveState(state)
      await new Promise(resolve => setTimeout(resolve, retryGapMs))
    }
  }
  return outcome
}

/** Recompute the derived single `dueAt` from the per-platform times. */
function recomputeDue(item) {
  const stamps = item.platforms
    .map(platform => (TIMED_PLATFORMS[platform] ? Date.parse(item[TIMED_PLATFORMS[platform]] || '') : Number.NaN))
    .filter(Number.isFinite)
  item.dueAt = stamps.length > 0 ? new Date(Math.min(...stamps)).toISOString() : ''
}

/** Clear the per-platform dispatch record so the item can be published again. */
function resetDispatch(item) {
  item.dispatched = {}
  item.outcomes = {}
  item.status = 'draft'
  item.publishedAt = ''
  item.channelResult = ''
}

/**
 * Register the panel API, the media routes, the scheduler, and the agent tool.
 * @param ctx - host services: HTTP carrier, tool registry, timer.
 */
export function apply(ctx) {
  const state = loadState()
  mkdirSync(mediaDirectory(), { recursive: true })

  const handleApi = async request => {
    {
      {
        if (request.method !== 'POST') {
          return jsonResponse({ ok: false, message: 'use POST' }, 405)
        }
        const body = await readJsonBody(request)
        const action = asString(body.action)
        const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}

        switch (action) {
          case 'state':
            return jsonResponse({ ok: true, state: presentState(state) })

          case 'save': {
            const incoming = payload.item && typeof payload.item === 'object' ? payload.item : {}
            const existing = incoming.id ? findItem(state, incoming.id) : undefined
            for (const [platform, key] of Object.entries(TIMED_PLATFORMS)) {
              const raw = incoming[key]
              if (raw === undefined || raw === '') continue
              if (!Number.isFinite(Date.parse(asString(raw)))) {
                return jsonResponse({ ok: false, message: `${PLATFORMS[platform].label}发布时间无法解析` }, 400)
              }
            }
            const item = normalizeItem(incoming, existing)
            const times = Object.values(TIMED_PLATFORMS)
              .map(key => item[key])
              .filter(Boolean)
              .map(value => Date.parse(value))
            const nextStatus = times.length > 0
              ? (Math.min(...times) > Date.now() ? 'scheduled' : 'draft')
              : 'draft'
            const timeChanged = !existing || existing.douyinAt !== item.douyinAt || existing.shipinhaoAt !== item.shipinhaoAt
            if (timeChanged) {
              item.dispatched = {}
              item.outcomes = {}
              item.publishedAt = ''
              item.channelResult = ''
              if (item.status !== 'published') item.status = nextStatus
            } else if (times.length > 0 && item.status !== 'published' && item.status !== 'ready') {
              item.status = nextStatus
            }
            if (existing) Object.assign(existing, item)
            else state.items.push(item)
            saveState(state)
            return jsonResponse({ ok: true, item: presentItem(existing || item), state: presentState(state) })
          }

          case 'delete': {
            const id = asString(payload.id)
            const index = state.items.findIndex(item => item.id === id)
            if (index >= 0) state.items.splice(index, 1)
            saveState(state)
            return jsonResponse({ ok: true, state: presentState(state) })
          }

          case 'duplicate': {
            const id = asString(payload.id)
            const source = findItem(state, id)
            if (!source) return jsonResponse({ ok: false, message: '没有这条视频' }, 404)
            const copy = normalizeItem({ ...source, id: '', title: `${source.title} 副本`, dueAt: '', douyinAt: '', shipinhaoAt: '', xiaohongshuAt: '', status: 'draft', publishedAt: '', channelResult: '', dispatched: {}, outcomes: {}, attempts: [] }, undefined)
            copy.createdAt = new Date().toISOString()
            state.items.push(copy)
            saveState(state)
            return jsonResponse({ ok: true, item: presentItem(copy), state: presentState(state) })
          }

          case 'publish': {
            const id = asString(payload.id)
            const item = findItem(state, id)
            if (!item) return jsonResponse({ ok: false, message: '没有这条视频' }, 404)
            if (!item.title.trim()) return jsonResponse({ ok: false, message: '先写标题再发布' }, 400)
            // 用户又点了「发布」= 明确要继续，先把上一次「停止发布」留下的全局停止标记清掉，
            // 否则 pushWithRetries 第一行就会退出，什么都不会发生。
            if (globalThis.__videoPublisherAbort) globalThis.__videoPublisherAbort = null
            // payload.mode = 'schedule' 表示「按定时时间提交到平台」（会真的点平台发布按钮去建定时任务），
            // 不传就是立即发布。
            const submitMode = payload.mode === 'schedule' ? 'schedule' : 'publish'
            if (submitMode === 'schedule' && !item.douyinAt && !item.shipinhaoAt) {
              return jsonResponse({ ok: false, message: '这条还没有定时时间，先在「发布安排」里填抖音或视频号的时间' }, 400)
            }
            // payload.platform 指定时只发这一个平台（补发/单独重试用），其它平台已有的提交结果保留，
            // 免得重复提交护栏失效、在平台侧排出两条一样的定时任务。
            const only = asString(payload.platform)
            const reason = submitMode === 'schedule' ? 'scheduled' : 'manual'
            if (only && PLATFORMS[only] && (item.platforms || []).includes(only)) {
              if (item.outcomes) delete item.outcomes[only]
              // 明确指定平台 = 用户要重发这一个，连「已提交」标记一起清掉，否则会被护栏拦住。
              if (item.committed) delete item.committed[only]
              if (item.dispatched) delete item.dispatched[only]
              item.channelResult = ''
              if (item.status === 'failed') item.status = 'scheduled'
              await dispatchPlatform(state, item, only, reason)
            } else {
              // 不传 platform 时只重跑「还没成功」的平台：已经 scheduled/published 的保持原样，
              // 否则 resetDispatch 会把它们清掉，重新提交出重复的定时任务。
              const done = item.outcomes || {}
              const pendingPlatforms = (item.platforms || []).filter(
                platform => PLATFORMS[platform] && !(done[platform] && (done[platform].status === 'scheduled' || done[platform].status === 'published')),
              )
              for (const platform of sortPlatforms(pendingPlatforms)) {
                if (item.outcomes) delete item.outcomes[platform]
                if (item.dispatched) delete item.dispatched[platform]
              }
              if (item.status === 'failed') item.status = 'scheduled'
              await dispatchItem(state, item, reason, pendingPlatforms)
            }
            return jsonResponse({ ok: true, mode: submitMode, item: presentItem(item), state: presentState(state) })
          }

          case 'batch': {
            // 一键批量发布：按「排期序号」（dueAt 从早到晚，没排期的排最后）逐条、逐平台顺序发布。
            // payload.dry = true 时只试填核对（不点发布），用来验证顺序与核对。
            if (globalThis.__videoPublisherBatch) {
              return jsonResponse({ ok: false, message: '上一批还在跑，等它结束（点「松开卡住的发布锁」可以强行放开）' }, 409)
            }
            // 开始新一批 = 用户明确要继续，清掉停止标记（同上）。
            if (globalThis.__videoPublisherAbort) globalThis.__videoPublisherAbort = null
            const dry = payload.dry === true
            const queue = state.items
              .filter((item) => item.status !== 'published' && item.status !== 'publishing')
              .filter((item) => Boolean(item.dueAt || item.douyinAt || item.shipinhaoAt || item.xiaohongshuAt))
              .slice()
              .sort((left, right) => {
                const l = Date.parse(left.dueAt || '') || Number.MAX_SAFE_INTEGER
                const r = Date.parse(right.dueAt || '') || Number.MAX_SAFE_INTEGER
                if (l !== r) return l - r
                return String(left.createdAt || '').localeCompare(String(right.createdAt || ''))
              })
            if (queue.length === 0) return jsonResponse({ ok: true, count: 0, results: [], message: '没有带排期的视频，先给视频填上发布时间' })
            globalThis.__videoPublisherBatch = { startedAt: Date.now(), dry, index: 0, total: 0, title: '', platform: '' }
            const results = []
            const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
            // 批量里每条视频每个平台最多试几次（默认 2 次）：3 条 × 3 平台 × 4 次重试会把整批拖成几个小时。
            const batchAttempts = Math.max(1, Math.min(5, Math.trunc(Number(state.settings.batchMaxAttempts) || 2)))
            const markProgress = (index, item, platform) => {
              globalThis.__videoPublisherBatch = {
                startedAt: (globalThis.__videoPublisherBatch && globalThis.__videoPublisherBatch.startedAt) || Date.now(),
                dry,
                index,
                total: queue.length,
                title: item ? item.title : '',
                platform: platform || '',
                updatedAt: Date.now(),
              }
            }
            const runBatch = async () => {
              try {
                // 用户要求（m07632）：排期发布时**不关浏览器**——一条发完、核对正常，
                // 立刻接着发下一条，只在两条之间留很短的间隔。只有浏览器压根没起来时才拉起。
                if (!dry) {
                  try {
                    await browser.launch({
                      dir: state.settings.browserDir,
                      port: state.settings.browserPort || 9333,
                      startUrl: '',
                    })
                  } catch {
                    /* 起不来就按原样继续，流程内部自己会报错 */
                  }
                }
                for (const [index, item] of queue.entries()) {
                  if (globalThis.__videoPublisherAbort) {
                    results.push({ id: '', title: '已停止', ok: false, message: '用户点了「停止发布」，后面的视频没有再发' })
                    break
                  }
                  markProgress(index + 1, item, '')
                  if (!item.title.trim()) {
                    results.push({ id: item.id, title: item.title, ok: false, message: '没有标题，跳过' })
                    continue
                  }
                  try {
                    await dispatchItem(state, item, dry ? 'dryrun' : 'manual', null, { maxAttempts: batchAttempts, onPlatform: (platform) => markProgress(index + 1, item, platform) })
                  } catch (error) {
                    results.push({
                      id: item.id,
                      title: item.title,
                      ok: false,
                      message: error instanceof Error ? error.message : String(error),
                    })
                    continue
                  }
                  results.push({
                    id: item.id,
                    title: item.title,
                    ok: item.status !== 'failed',
                    status: item.status,
                    message: item.channelResult,
                  })
                  saveState(state)
                  // 两条之间的间隔：用户要求「缩短间隔时间」（m07632），默认只歇 3 秒。
                  const gap = Number(state.settings.batchGapMs)
                  await pause(Number.isFinite(gap) && gap >= 0 ? gap : 3000)
                }
              } finally {
                globalThis.__videoPublisherBatch = null
                // 用户要求（m07283）：整批跑完自动关机（可在设置里关掉）。
                if (!dry && state.settings.shutdownAfterPublish === true) {
                  results.push({ id: '', title: '关机', ok: true, message: performShutdown(120) })
                }
              }
            }
            // 面板用 background:true：立刻返回、面板自己轮询进度（一批 3 个平台可能跑很久，
            // 让 HTTP 请求一直挂着容易撞上 300 秒头超时）。
            if (payload.background === true) {
              void runBatch()
              return jsonResponse({
                ok: true,
                started: true,
                dry,
                count: queue.length,
                message: `已开始按排期顺序${dry ? '试填核对' : '发布'} ${queue.length} 条，跑完会写进每条的动作记录`,
                state: presentState(state),
              })
            }
            await runBatch()
            const failed = results.filter((row) => !row.ok).length
            return jsonResponse({
              ok: failed === 0,
              dry,
              count: results.length,
              failed,
              results,
              message: dry
                ? `按排期顺序试填并核对了 ${results.length} 条（${failed} 条没过），没有真的发布`
                : `按排期顺序发布完成：成功 ${results.length - failed} 条，失败 ${failed} 条`,
              state: presentState(state),
            })
          }

          case 'stop': {
            // 用户要求（m07723）：发布中途一键停止，暂停一切操作。
            // 这里只立一个进程级停止标记，driver 里每一次 CDP 调用前都会检查它，
            // 于是正在跑的流程会在下一步立刻退出（不会继续点发布），批量也不再发下一条。
            const reason = asString(payload.reason) || '用户点了「停止发布」'
            globalThis.__videoPublisherAbort = { at: Date.now(), reason }
            globalThis.__videoPublisherBatch = null
            const shared = globalThis.__videoPublisherRunning
            const released = shared ? [...shared.keys()] : []
            if (shared) shared.clear()
            inFlight.clear()
            const stopped = []
            for (const item of state.items) {
              if (item.status === 'publishing') {
                item.status = 'failed'
                item.channelResult = `发布被手动停止（${reason}）；想继续就再点一次发布，已经成功的平台不会重复提交。`
                item.updatedAt = new Date().toISOString()
                stopped.push(item.id)
              }
            }
            if (stopped.length > 0) saveState(state)
            return jsonResponse({
              ok: true,
              stopped,
              released,
              message: `已停止：${reason}。正在跑的流程会在下一步立刻退出，已经提交到平台的不会撤回。`,
              state: presentState(state),
            })
          }

          case 'resume': {
            globalThis.__videoPublisherAbort = null
            return jsonResponse({ ok: true, message: '已解除停止，可以继续发布了', state: presentState(state) })
          }

          case 'resetLock': {
            // 清掉进程级「正在发布」锁：上一版模块里卡住的流程会一直占着锁，重跑前需要放开。
            const shared = globalThis.__videoPublisherRunning
            const released = shared ? [...shared.keys()] : []
            if (shared) shared.clear()
            inFlight.clear()
            // 批量发布也可能卡住（旧模块留下的标记），一并松开。
            const batchStuck = Boolean(globalThis.__videoPublisherBatch)
            globalThis.__videoPublisherBatch = null
            return jsonResponse({
              ok: true,
              released,
              message:
                released.length > 0
                  ? `已松开 ${released.length} 个卡住的发布锁${batchStuck ? '，并清掉了卡住的批量发布' : ''}`
                  : batchStuck
                    ? '已清掉卡住的批量发布标记'
                    : '没有占用的发布锁',
            })
          }

  // 把用户日常 Chrome 里的登录态搬进插件专用 profile。
  // 插件启动的 Chrome 用的是独立 --user-data-dir（Chrome 136+ 不允许对默认 profile 开调试端口），
  // 所以「在平时的 Chrome 里登录」不会自动生效，必须复制一次 Cookie / Login Data。
  case 'importProfile': {
    const targetDir = settings.browserDir || DEFAULT_BROWSER_DIR
    const targetProfile = browser.profileFor(targetDir)
    if (/360se/i.test(targetProfile)) {
      return {
        ok: false,
        message: '当前用的是 360 安全浏览器，它直接用你自己的登录数据（不需要导入）；只有切到 Chrome 时才需要点「导入 Chrome 登录态」。',
      }
    }
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    const sourceRoot = asString(payload.sourceDir) || join(localAppData, 'Google', 'Chrome', 'User Data')
    if (!existsSync(sourceRoot)) {
      return { ok: false, message: `没找到 Chrome 用户目录：${sourceRoot}` }
    }
    if (!targetProfile) {
      return { ok: false, message: '没有可用的插件专用 profile 目录（请先设置浏览器目录为 Chrome）' }
    }
    let copied = 0
    const failed = []
    const copyOne = (from, to) => {
      try {
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(from, to)
        copied += 1
      } catch (error) {
        failed.push(`${from.slice(sourceRoot.length + 1)}（${error.code || error.message}）`)
      }
    }
    const items = [
      'Local State',
      'Default/Cookies',
      'Default/Network',
      'Default/Local Storage',
      'Default/Login Data',
      'Default/Login Data For Account',
      'Default/Web Data',
    ]
    mkdirSync(targetProfile, { recursive: true })
    for (const item of items) {
      const from = join(sourceRoot, item)
      const to = join(targetProfile, item)
      if (!existsSync(from)) continue
      if (statSync(from).isDirectory()) {
        const stack = [[from, to]]
        while (stack.length) {
          const [dir, dest] = stack.pop()
          let names = []
          try {
            names = readdirSync(dir)
          } catch {
            continue
          }
          for (const name of names) {
            const sub = join(dir, name)
            const subDest = join(dest, name)
            let info = null
            try {
              info = statSync(sub)
            } catch {
              continue
            }
            if (info.isDirectory()) stack.push([sub, subDest])
            else copyOne(sub, subDest)
          }
        }
      } else {
        copyOne(from, to)
      }
    }
    if (!copied) {
      return {
        ok: false,
        message: `一个文件都没复制成——多半是 Chrome 还开着把 Cookie 锁住了。先完全退出 Chrome（任务栏里也关掉），再点一次。失败的：${failed.slice(0, 3).join('、')}`,
        failed,
        target: targetProfile,
      }
    }
    return {
      ok: true,
      message: `已从 ${sourceRoot} 复制 ${copied} 个文件到插件专用浏览器；点「重启浏览器（带调试端口）」后就是登录状态${failed.length ? `（${failed.length} 个被占用跳过）` : ''}`,
      copied,
      failed,
      source: sourceRoot,
      target: targetProfile,
    }
  }

  case 'reset': {
            // 用户要求「重新跑一遍」时用：把指定（或全部）视频的提交记录清空，
            // 否则 dispatchPlatformInner 的重复提交护栏会认为「已经定时成功」，什么都不会再发。
            const ids = Array.isArray(payload.ids) ? payload.ids.map((id) => asString(id)).filter(Boolean) : []
            // 用户的「重新跑」是真重跑：clearAttempts 时连尝试记录一起清掉，
            // 否则 dispatchPlatformInner 看到历史 attempt 里写着 scheduled 会当成「已经提交过」直接跳过。
            const clearAttempts = payload.clearAttempts === true
            const targets = ids.length > 0 ? state.items.filter((item) => ids.includes(item.id)) : state.items
            const changed = []
            for (const item of targets) {
              const hadOutcome = Object.keys(item.outcomes || {}).length > 0 || Object.keys(item.dispatched || {}).length > 0 || (item.attempts || []).length > 0
              item.outcomes = {}
              item.dispatched = {}
              // committed 是「永久已提交」标记（重跑时刻意保留），用户明确要求重跑时必须一起清掉，
              // 否则 dispatchPlatformInner 的护栏会直接当成「已经交过了」，什么都不会再发。
              item.committed = {}
              item.publishedAt = ''
              item.channelResult = ''
              if (clearAttempts) item.attempts = []
              if (item.status === 'publishing' || item.status === 'published' || item.status === 'failed') {
                item.status = item.dueAt ? 'scheduled' : 'draft'
              }
              if (hadOutcome) changed.push(item.id)
            }
            saveState(state)
            return jsonResponse({
              ok: true,
              changed,
              message: changed.length > 0 ? `已清空 ${changed.length} 条视频的提交记录，可以重新发布` : '这些视频本来就没有提交记录',
              state: presentState(state),
            })
          }

          case 'dryrun': {
            // 只把表单填好、跑一遍发布前核对，绝不点发布——给「先核对再发」用。
            const id = asString(payload.id)
            const item = findItem(state, id)
            if (!item) return jsonResponse({ ok: false, message: '没有这条视频' }, 404)
            if (!item.title.trim()) return jsonResponse({ ok: false, message: '先写标题再试填' }, 400)
            const wanted = asString(payload.platform)
            const platform =
              wanted && PLATFORMS[wanted]
                ? wanted
                : item.platforms.find((p) => TIMED_PLATFORMS[p]) || item.platforms[0] || 'douyin'
            resetDispatch(item)
            // 不传 platform 就是「这条勾了哪几个平台，就按抖音 → 视频号 → 小红书 逐个试填核对」。
            if (!wanted) {
              await dispatchItem(state, item, 'dryrun')
            } else {
              await dispatchPlatform(state, item, platform, 'dryrun')
            }
            return jsonResponse({ ok: true, item: presentItem(item), state: presentState(state) })
          }

          case 'unschedule': {
            const id = asString(payload.id)
            const item = findItem(state, id)
            if (!item) return jsonResponse({ ok: false, message: '没有这条视频' }, 404)
            item.dueAt = ''
            item.douyinAt = ''
            item.shipinhaoAt = ''
            item.xiaohongshuAt = ''
            item.dispatched = {}
            item.outcomes = {}
            item.channelResult = ''
            if (item.status === 'scheduled' || item.status === 'ready') item.status = 'draft'
            item.updatedAt = new Date().toISOString()
            saveState(state)
            return jsonResponse({ ok: true, item: presentItem(item), state: presentState(state) })
          }

          case 'markPublished': {
            const id = asString(payload.id)
            const item = findItem(state, id)
            if (!item) return jsonResponse({ ok: false, message: '没有这条视频' }, 404)
            item.status = 'published'
            item.publishedAt = new Date().toISOString()
            item.channelResult = '已手动确认发布'
            item.updatedAt = item.publishedAt
            item.attempts = [{ at: item.publishedAt, reason: 'manual-confirm', result: 'published', message: '已手动确认发布' }, ...item.attempts].slice(0, 20)
            saveState(state)
            return jsonResponse({ ok: true, item: presentItem(item), state: presentState(state) })
          }

          case 'settings': {
            const incoming = payload.settings && typeof payload.settings === 'object' ? payload.settings : {}
            if (incoming.channel !== undefined && CHANNELS.includes(incoming.channel)) state.settings.channel = incoming.channel
            if (incoming.webhookUrl !== undefined) state.settings.webhookUrl = asString(incoming.webhookUrl)
            if (incoming.webhookToken !== undefined) state.settings.webhookToken = asString(incoming.webhookToken)
            if (state.settings.channel === 'webhook' && !state.settings.webhookUrl) {
              state.settings.channel = 'assisted'
              saveState(state)
              return jsonResponse({ ok: false, message: 'Webhook 通道要先填桥接地址；没填就先用浏览器通道' }, 400)
            }
            if (incoming.defaultPlatforms !== undefined) {
              const platforms = asStringArray(incoming.defaultPlatforms).filter(id => PLATFORMS[id])
              state.settings.defaultPlatforms = platforms.length > 0 ? platforms : ['douyin']
            }
    if (incoming.browserDir !== undefined) {
      const nextDir = asString(incoming.browserDir, DEFAULT_BROWSER_DIR).trim()
      // 有人会把 exe 全路径贴进来，这里自动取所在目录，省得再踩一次「找不到浏览器」。
      state.settings.browserDir = /\.exe$/i.test(nextDir) ? dirname(nextDir) : nextDir
      // 用户手动指定过浏览器就记下来，下次加载不再自动迁回 360。
      state.settings.browserDirLocked = true
    }
            if (incoming.browserPort !== undefined) {
              const port = Number(incoming.browserPort)
              if (Number.isFinite(port) && port > 0 && port < 65_536) state.settings.browserPort = Math.trunc(port)
            }
            if (incoming.browserAuto !== undefined) state.settings.browserAuto = Boolean(incoming.browserAuto)
            if (incoming.douyinAccount !== undefined) state.settings.douyinAccount = asString(incoming.douyinAccount, '')
            if (incoming.watchdog !== undefined) state.settings.watchdog = Boolean(incoming.watchdog)
            if (incoming.watchdogMs !== undefined) {
              const interval = Number(incoming.watchdogMs)
              if (Number.isFinite(interval) && interval >= 3000 && interval <= 120_000) state.settings.watchdogMs = Math.trunc(interval)
            }
            if (incoming.sound !== undefined) state.settings.sound = Boolean(incoming.sound)
            if (incoming.parallel !== undefined) state.settings.parallel = Boolean(incoming.parallel)
            if (incoming.shutdownAfterPublish !== undefined) state.settings.shutdownAfterPublish = Boolean(incoming.shutdownAfterPublish)
          if (incoming.batchGapMs !== undefined) {
            const gapMs = Number(incoming.batchGapMs)
            if (Number.isFinite(gapMs) && gapMs >= 0 && gapMs <= 600_000) state.settings.batchGapMs = Math.trunc(gapMs)
          }
          if (incoming.maxAttemptsPerPlatform !== undefined) {
            const tries = Number(incoming.maxAttemptsPerPlatform)
            if (Number.isFinite(tries) && tries >= 1 && tries <= 10) state.settings.maxAttemptsPerPlatform = Math.trunc(tries)
          }
          if (incoming.retryGapMs !== undefined) {
            const retryMs = Number(incoming.retryGapMs)
            if (Number.isFinite(retryMs) && retryMs >= 0 && retryMs <= 600_000) state.settings.retryGapMs = Math.trunc(retryMs)
          }
          if (incoming.platformDeadlineMinutes !== undefined) {
            const minutes = Number(incoming.platformDeadlineMinutes)
            if (Number.isFinite(minutes) && minutes >= 4 && minutes <= 35) state.settings.platformDeadlineMinutes = Math.trunc(minutes)
          }
          if (incoming.platformIdleMinutes !== undefined) {
            const minutes = Number(incoming.platformIdleMinutes)
            if (Number.isFinite(minutes) && minutes >= 2 && minutes <= 10) state.settings.platformIdleMinutes = Math.trunc(minutes)
          }
          if (incoming.batchMaxAttempts !== undefined) {
            const tries = Number(incoming.batchMaxAttempts)
            if (Number.isFinite(tries) && tries >= 1 && tries <= 5) state.settings.batchMaxAttempts = Math.trunc(tries)
          }
            saveState(state)
            return jsonResponse({ ok: true, state: presentState(state) })
          }

          case 'shutdown': {
            const message = performShutdown(payload.delay)
            return jsonResponse({ ok: true, message })
          }

          case 'draft': {
            // 草稿单独存一份：面板切走到别的页面（甚至重启）再回来，正在编辑的内容还在。
            if (payload.clear) {
              state.draft = null
              saveState(state)
              return jsonResponse({ ok: true, draft: null })
            }
            const item = payload.item && typeof payload.item === 'object' ? payload.item : null
            if (!item) return jsonResponse({ ok: false, message: 'draft 需要一个 item' }, 400)
            state.draft = { item, savedAt: new Date().toISOString() }
            saveState(state)
            return jsonResponse({ ok: true, draft: state.draft })
          }

          case 'probe': {
            const target = asString(payload.path)
            if (!target) return jsonResponse({ ok: false, message: '给一个文件路径' }, 400)
            const absolute = resolve(target)
            try {
              const stats = statSync(absolute)
              if (!stats.isFile()) return jsonResponse({ ok: false, message: '这不是文件' }, 400)
              return jsonResponse({ ok: true, path: absolute, name: basename(absolute), size: stats.size })
            } catch {
              return jsonResponse({ ok: false, message: `找不到文件：${absolute}` }, 404)
            }
          }

          case 'sound': {
            const message = playSuccessSound('')
            return jsonResponse({ ok: true, message })
          }

          case 'browser': {
            const op = asString(payload.op, 'status')
            const port = state.settings.browserPort || 9333
            const dir = state.settings.browserDir || DEFAULT_BROWSER_DIR
            let origin = ''
            try {
              origin = ctx.webServer.getOrigin()
            } catch {
              origin = ''
            }
            if (op === 'status') {
              return jsonResponse({ ok: true, browser: await browser.status({ dir, port }) })
            }
            if (op === 'open') {
              const result = await browser.launch({ dir, port, startUrl: origin })
              return jsonResponse({
                ok: result.ok,
                message: result.ok ? '浏览器已就绪（窗口就在桌面上）' : (result.message || '浏览器没起来'),
                browser: await browser.status({ dir, port }),
              })
            }
            if (op === 'show') {
              const shown = await browser.showWindow(port)
              return jsonResponse({
                ok: shown,
                message: shown ? '浏览器窗口已调到桌面最前' : '浏览器没开调试端口，先点「打开浏览器」',
                browser: await browser.status({ dir, port }),
              })
            }
            if (op === 'restart') {
              await browser.closeAll(port, browser.profileFor(state.settings.browserDir))
              const result = await browser.launch({ dir, port, startUrl: origin, kill: false })
              return jsonResponse({
                ok: result.ok,
                message: result.ok ? '浏览器已重启并带上了调试端口' : (result.message || '重启失败'),
                browser: await browser.status({ dir, port }),
              })
            }
            if (op === 'close') {
              const closed = await browser.closeAll(port, browser.profileFor(dir))
              return jsonResponse({ ok: closed, message: closed ? '浏览器已关闭' : '还有进程没关掉', browser: await browser.status({ dir, port }) })
            }
            return jsonResponse({ ok: false, message: `未知浏览器操作：${op}` }, 400)
          }

          default:
            return jsonResponse({ ok: false, message: `未知操作：${action || '(空)'}` }, 400)
        }
      }
    }
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: API_PATH,
      handler: async (request, response) => {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const text = Buffer.concat(chunks).toString('utf8')
        let body = {}
        if (text.trim()) {
          try {
            body = JSON.parse(text)
          } catch {
            body = {}
          }
        }
        let answered
        try {
          answered = await handleApi(new Request(`http://127.0.0.1${API_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body && typeof body === 'object' ? body : {}),
          }))
        } catch (error) {
          answered = jsonResponse({ ok: false, message: `内部错误：${error instanceof Error ? error.message : String(error)}` }, 500)
        }
        const payload = await answered.text().catch(() => '{"ok":false}')
        response.statusCode = answered.status
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.end(payload)
      },
    }),
    'video-publisher: api route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: UPLOAD_PATH,
      handler: (request, response) => {
        if (request.method !== 'POST') {
          response.statusCode = 405
          response.end(JSON.stringify({ ok: false, message: 'use POST' }))
          return
        }
        const url = new URL(request.url || UPLOAD_PATH, 'http://127.0.0.1')
        const rawName = url.searchParams.get('name') || 'video.mp4'
        const kind = url.searchParams.get('kind') === 'cover' ? 'cover' : 'video'
        const extension = extname(rawName).slice(0, 10).replace(/[^.\w]/g, '') || (kind === 'cover' ? '.png' : '.mp4')
        const stem = basename(rawName, extname(rawName)).replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || kind
        const fileName = `${Date.now().toString(36)}_${stem}${extension}`
        const target = join(mediaDirectory(), fileName)
        const stream = createWriteStream(target)
        pipeline(request, stream).then(
          () => {
            const size = existsSync(target) ? statSync(target).size : 0
            response.statusCode = 200
            response.setHeader('content-type', 'application/json; charset=utf-8')
            response.end(JSON.stringify({ ok: true, path: target, name: rawName, storedName: fileName, size, kind }))
          },
          error => {
            response.statusCode = 500
            response.setHeader('content-type', 'application/json; charset=utf-8')
            response.end(JSON.stringify({ ok: false, message: `写入失败：${error instanceof Error ? error.message : String(error)}` }))
          },
        )
      },
    }),
    'video-publisher: upload route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: MEDIA_PREFIX,
      handler: (request, response) => {
        const rawUrl = request.url || '/'
        const pathname = decodeURIComponent(rawUrl.split('?')[0])
        const rest = pathname.startsWith(MEDIA_PREFIX) ? pathname.slice(MEDIA_PREFIX.length) : ''
        const name = basename(rest.replace(/^[\\/]+/, ''))
        const root = mediaDirectory()
        const target = resolve(join(root, name))
        if (!name || !target.startsWith(root + sep) || !existsSync(target)) {
          response.statusCode = 404
          response.setHeader('content-type', 'application/json; charset=utf-8')
          response.end(JSON.stringify({ ok: false, message: 'not found' }))
          return
        }
        const stats = statSync(target)
        const type = /\.(png|jpe?g|webp|gif|avif)$/i.test(target)
          ? `image/${extname(target).slice(1).toLowerCase().replace('jpg', 'jpeg')}`
          : 'video/mp4'
        response.statusCode = 200
        response.setHeader('content-type', type)
        response.setHeader('content-length', String(stats.size))
        response.setHeader('cache-control', 'no-cache')
        if (request.method === 'HEAD') { response.end(); return }
        const stream = createReadStream(target)
        stream.on('error', () => { response.destroy() })
        stream.pipe(response)
      },
    }),
    'video-publisher: media route',
  )

  const tick = async () => {
    const jobs = []
    for (const item of state.items) {
      for (const platform of duePlatforms(item)) {
        const key = TIMED_PLATFORMS[platform]
        jobs.push({ item, platform, stamp: key ? Date.parse(item[key] || '') || 0 : 0 })
      }
    }
    // 排期顺序：谁的时间早谁先发；同一时间按平台固定顺序（抖音 → 视频号 → 小红书）。
    jobs.sort((left, right) => {
      if (left.stamp !== right.stamp) return left.stamp - right.stamp
      const order = sortPlatforms([left.platform, right.platform])
      return order[0] === left.platform ? -1 : 1
    })
    for (const job of jobs) {
      try {
        await dispatchPlatform(state, job.item, job.platform, 'scheduled')
      } catch {
        /* dispatchPlatform records its own failure; a throw here must not stop the loop. */
      }
    }
  }
  // 用户要求（m08352）：不要在「排期到点」时自己启动浏览器发抖音。
  // 平台本来就会在 17:00 自己发；插件这边到点自动开 360se 只会把人吓一跳，还会和平台抢定时。
  // 所以本地不再起任何定时器，一切发布都由面板上「发布」/「一键发布排期」按钮触发。
  void tick
  void TICK_MS

  ctx.effect(() => ctx.tools.register({
    name: 'video_queue',
    description: 'Manage the video publisher queue (the 视频发布台 panel): list items, create or update one item\'s title, description, tags, collection, platforms, media path, and scheduled publish time; publish or unschedule; read or change the publishing channel. When writing titles, tags, and copy, follow the repository AGENTS.md: read the brand profile in 01_品牌库 and the skill notes in 02_技能库 before writing, never invent prices, addresses, or honors, and keep platform limits in mind (标题 20 字左右, 标签 3-5 个).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'create', 'update', 'schedule', 'publish', 'batch', 'unschedule', 'markPublished', 'delete', 'settings'],
          description: 'Operation to run.',
        },
        id: { type: 'string', description: 'Video id, required by get/update/publish/unschedule/markPublished/delete.' },
        title: { type: 'string', description: 'Video title; keep it short enough for the platforms in use.' },
        description: { type: 'string', description: 'Post body or description shown with the video.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags, with or without a leading #.' },
        collection: { type: 'string', description: '合集/playlist name to add the video to.' },
        platforms: {
          type: 'array',
          items: { type: 'string', enum: Object.keys(PLATFORMS) },
          description: 'Target platforms; defaults to the settings value.',
        },
        mediaPath: { type: 'string', description: 'Absolute local video file path.' },
        douyinAt: { type: 'string', description: '抖音 publish time, ISO 8601; an empty string clears it.' },
        shipinhaoAt: { type: 'string', description: '视频号 publish time, ISO 8601; an empty string clears it.' },
        xiaohongshuAt: { type: 'string', description: '小红书 publish time, ISO 8601; an empty string clears it.' },
        dueAt: { type: 'string', description: 'Shortcut when only one platform is scheduled: sets the first timed platform of the item.' },
        status: { type: 'string', enum: ITEM_STATUSES, description: 'Explicit status override when updating.' },
        note: { type: 'string', description: 'Free-form production note.' },
        channel: { type: 'string', enum: CHANNELS, description: 'assisted (default) or webhook.' },
        webhookUrl: { type: 'string', description: 'Bridge endpoint used by the webhook channel.' },
        douyinAccount: { type: 'string', description: '当前登录的抖音账号名或抖音号；填了以后浏览器里账号对不上就不发（防止发到别人的号上）。' },
        dry: { type: 'boolean', description: 'batch 专用：只试填并核对、不点发布。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
          item: { type: 'object' },
          settings: { type: 'object' },
        },
        required: ['ok', 'message'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const action = asString(args.action)
      const id = asString(args.id)
      const describe = item => ({
        id: item.id,
        title: item.title,
        status: item.status,
        dueAt: item.dueAt,
        douyinAt: item.douyinAt,
        shipinhaoAt: item.shipinhaoAt,
        xiaohongshuAt: item.xiaohongshuAt,
        platforms: item.platforms,
        platformTimes: { douyin: item.douyinAt, shipinhao: item.shipinhaoAt, xiaohongshu: item.xiaohongshuAt },
        outcomes: item.outcomes,
        tags: item.tags,
        collection: item.collection,
        mediaPath: item.mediaPath,
      })

      switch (action) {
        case 'list':
          return {
            ok: true,
            message: `${state.items.length} 条视频`,
            items: state.items.map(describe),
            settings: state.settings,
          }

        case 'get': {
          const item = findItem(state, id)
          if (!item) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          return { ok: true, message: 'ok', item: describe(item) }
        }

        case 'create':
        case 'update': {
          const existing = action === 'update' ? findItem(state, id) : undefined
          if (action === 'update' && !existing) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          const patch = {}
          for (const key of ['title', 'description', 'collection', 'location', 'mediaPath', 'dueAt', 'douyinAt', 'shipinhaoAt', 'xiaohongshuAt', 'status', 'note']) {
            if (args[key] !== undefined) patch[key] = asString(args[key])
          }
          if (args.tags !== undefined) patch.tags = asStringArray(args.tags)
          if (args.platforms !== undefined) patch.platforms = asStringArray(args.platforms).filter(entry => PLATFORMS[entry])
          for (const [platform, key] of Object.entries(TIMED_PLATFORMS)) {
            if (!patch[key]) continue
            const stamp = Date.parse(patch[key])
            if (!Number.isFinite(stamp)) return { ok: false, message: `${PLATFORMS[platform].label}发布时间无法解析：${patch[key]}` }
            patch[key] = new Date(stamp).toISOString()
          }
          const patchStamps = [patch.douyinAt, patch.shipinhaoAt, patch.xiaohongshuAt, patch.dueAt]
            .filter(Boolean)
            .map(value => Date.parse(value))
            .filter(Number.isFinite)
          if (patchStamps.length > 0) patch.status = Math.min(...patchStamps) > Date.now() ? 'scheduled' : 'draft'
          const item = normalizeItem({ ...(existing || {}), ...patch, id: existing ? existing.id : '' }, existing)
          if (existing) Object.assign(existing, item)
          else state.items.push(item)
          saveState(state)
          return { ok: true, message: existing ? '已更新' : '已新建', item: describe(existing || item) }
        }

        case 'schedule': {
          const item = findItem(state, id)
          if (!item) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          let touched = 0
          for (const [platform, key] of Object.entries(TIMED_PLATFORMS)) {
            if (args[key] === undefined) continue
            const raw = asString(args[key])
            if (!raw) {
              item[key] = ''
              touched += 1
              continue
            }
            const stamp = Date.parse(raw)
            if (!Number.isFinite(stamp)) return { ok: false, message: `${PLATFORMS[platform].label}发布时间无法解析：${raw}` }
            item[key] = new Date(stamp).toISOString()
            touched += 1
          }
          if (args.dueAt !== undefined) {
            const raw = asString(args.dueAt)
            const key = TIMED_PLATFORMS[item.platforms.find(platform => TIMED_PLATFORMS[platform])] || 'douyinAt'
            if (!raw) {
              item[key] = ''
            } else {
              const stamp = Date.parse(raw)
              if (!Number.isFinite(stamp)) return { ok: false, message: `发布时间无法解析：${raw}` }
              item[key] = new Date(stamp).toISOString()
            }
            touched += 1
          }
          if (touched === 0) return { ok: false, message: 'schedule 需要 douyinAt / shipinhaoAt / xiaohongshuAt（ISO 时间）' }
          item.dispatched = {}
          item.outcomes = {}
          item.channelResult = ''
          recomputeDue(item)
          const next = Object.values(TIMED_PLATFORMS).map(key => item[key]).filter(Boolean).map(value => Date.parse(value))
          item.status = next.length > 0 && Math.min(...next) > Date.now() ? 'scheduled' : 'draft'
          item.updatedAt = new Date().toISOString()
          saveState(state)
          const parts = []
          for (const [platform, key] of Object.entries(TIMED_PLATFORMS)) {
            if (item[key]) parts.push(`${PLATFORMS[platform].label} ${item[key]}`)
          }
          return { ok: true, message: `已排期：${parts.join(' / ')}`, item: describe(item) }
        }

        case 'unschedule': {
          const item = findItem(state, id)
          if (!item) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          item.dueAt = ''
          item.douyinAt = ''
          item.shipinhaoAt = ''
          item.xiaohongshuAt = ''
          item.dispatched = {}
          item.outcomes = {}
          item.channelResult = ''
          if (item.status === 'scheduled' || item.status === 'ready') item.status = 'draft'
          item.updatedAt = new Date().toISOString()
          saveState(state)
          return { ok: true, message: '已取消排期', item: describe(item) }
        }

        case 'batch': {
          if (globalThis.__videoPublisherAbort) globalThis.__videoPublisherAbort = null
          const dry = args.dry === true || args.dryRun === true
          const queue = state.items
            .filter(item => item.status !== 'published' && item.status !== 'publishing')
            .filter(item => Boolean(item.dueAt || item.douyinAt || item.shipinhaoAt || item.xiaohongshuAt))
            .slice()
            .sort((left, right) => {
              const l = Date.parse(left.dueAt || '') || Number.MAX_SAFE_INTEGER
              const r = Date.parse(right.dueAt || '') || Number.MAX_SAFE_INTEGER
              if (l !== r) return l - r
              return String(left.createdAt || '').localeCompare(String(right.createdAt || ''))
            })
          if (queue.length === 0) return { ok: true, message: '没有带排期的视频', items: [] }
          const rows = []
          for (const item of queue) {
            if (!item.title.trim()) {
              rows.push({ id: item.id, title: item.title, status: 'skipped' })
              continue
            }
            resetDispatch(item)
            try {
              await dispatchItem(state, item, dry ? 'dryrun' : 'agent')
            } catch (error) {
              rows.push({ id: item.id, title: item.title, status: 'failed' })
              continue
            }
            rows.push({ id: item.id, title: item.title, status: item.status })
            saveState(state)
          }
          return {
            ok: rows.every(row => row.status !== 'failed'),
            message: dry ? '按排期顺序试填并核对了 ' + rows.length + ' 条，没有真的发布' : '按排期顺序发布完成',
            items: rows,
          }
        }

        case 'publish': {
          const item = findItem(state, id)
          if (!item) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          if (!item.title.trim()) return { ok: false, message: '先写标题再发布' }
          if (globalThis.__videoPublisherAbort) globalThis.__videoPublisherAbort = null
          resetDispatch(item)
          await dispatchItem(state, item, 'agent')
          return { ok: true, message: item.channelResult || '已发布', item: describe(item) }
        }

        case 'markPublished': {
          const item = findItem(state, id)
          if (!item) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          item.status = 'published'
          item.publishedAt = new Date().toISOString()
          item.channelResult = '已手动确认发布'
          item.updatedAt = item.publishedAt
          item.attempts = [{ at: item.publishedAt, reason: 'manual-confirm', result: 'published', message: item.channelResult }, ...item.attempts].slice(0, 20)
          saveState(state)
          return { ok: true, message: '已标记发布', item: describe(item) }
        }

        case 'delete': {
          const index = state.items.findIndex(item => item.id === id)
          if (index < 0) return { ok: false, message: `没有 id 为 ${id || '(空)'} 的视频` }
          state.items.splice(index, 1)
          saveState(state)
          return { ok: true, message: `已删除 ${id}` }
        }

        case 'settings': {
          if (args.channel !== undefined && CHANNELS.includes(args.channel)) state.settings.channel = args.channel
          if (args.webhookUrl !== undefined) state.settings.webhookUrl = asString(args.webhookUrl)
          if (args.douyinAccount !== undefined) state.settings.douyinAccount = asString(args.douyinAccount, '')
          if (args.platforms !== undefined) {
            const platforms = asStringArray(args.platforms).filter(entry => PLATFORMS[entry])
            if (platforms.length > 0) state.settings.defaultPlatforms = platforms
          }
          saveState(state)
          return { ok: true, message: '设置已保存', settings: state.settings }
        }

        default:
          return { ok: false, message: `未知操作：${action || '(空)'}` }
      }
    },
  }), 'video-publisher: agent tool')
}
