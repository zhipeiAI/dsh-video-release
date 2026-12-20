// driver.js —— 用 CDP 驱动用户本机的 360 安全浏览器（Chromium 132）
// 只做三件事：把浏览器拉起来、把本地视频塞进平台的上传框、把标题/简介/标签/合集填好，
// 最后按调用方的 mode 决定是点发布还是停在表单上。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const LAUNCH_WAIT_MS = 25000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// 发布专用 profile：360se 用它原来的 User Data（登录态在里面）；
// Chrome 用独立目录——Chrome 136+ 不允许对默认 profile 开远程调试，而且这样也不会干扰用户日常 Chrome。
const HOME_DIR = process.env.USERPROFILE || process.env.HOME || ''
const DEFAULT_360_PROFILE = join(HOME_DIR, 'AppData', 'Roaming', '360se6', 'User Data')
const DEFAULT_CHROME_PROFILE = join(HOME_DIR, 'AppData', 'Local', 'VideoPublisherChrome')
let currentProfile = ''
let currentBrowser = '360se'

/** 从 exe 路径判断浏览器类型：chrome / 360ChromeX / 360se。 */
function kindOf(exe) {
  const base = String(exe || '').toLowerCase()
  if (/[\\/]360chromex\.exe$/.test(base)) return '360ChromeX'
  if (/[\\/]chrome\.exe$/.test(base)) return 'chrome'
  return '360se'
}

/** 由启动目录推断该用哪个 profile（Chrome 用专用目录，360se 用它原生 User Data，360ChromeX 用安装目录旁的 User Data）。 */
export function profileFor(dir) {
  const exe = exeOf(dir)
  const kind = kindOf(exe)
  if (kind === 'chrome') return DEFAULT_CHROME_PROFILE
  if (kind === '360ChromeX') return join(dirname(dir || ''), 'User Data')
  return DEFAULT_360_PROFILE
}

function exeOf(dir) {
  const candidates = ['360ChromeX.exe', '360se.exe', '360se6.exe', 'chrome.exe']
  for (const name of candidates) {
    const full = join(dir || '', name)
    if (dir && existsSync(full)) return full
  }
  return ''
}

async function httpJson(port, path, init) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(4000) })
    if (!res.ok) return null
    const text = await res.text()
    if (!text) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function version(port) {
  return httpJson(port, '/json/version')
}

export async function targets(port) {
  const list = await httpJson(port, '/json/list')
  return Array.isArray(list) ? list : []
}

// 发布前先把这个站点残留的标签页关掉：上一轮失败留下的旧表单会让这一轮点错元素
// （2026-11-30 连续跑三条时，抖音/视频号后半段全部「时间填不进去」就是这个原因）。
export async function closeSiteTabs(port, hostPart) {
  const want = String(hostPart || '').trim()
  if (!want) return 0
  const list = await targets(port).catch(() => [])
  let closed = 0
  for (const target of list || []) {
    if (target.type !== 'page') continue
    if (!String(target.url || '').includes(want)) continue
    const ok = await httpJson(port, `/json/close/${target.id}`).catch(() => null)
    if (ok !== null) closed += 1
  }
  return closed
}

async function openTarget(port, url) {
  // A: 老接口 PUT /json/new（部分 360se 版本直接返回空，只能当快路径）
  const created = await httpJson(port, `/json/new?${encodeURI(url)}`, { method: 'PUT' })
  if (created && created.webSocketDebuggerUrl) return created
  // B: 浏览器级 Target.createTarget —— 360se 偶尔不回 /json/new，但这条一直在
  try {
    const version = await httpJson(port, '/json/version')
    const wsUrl = version && version.webSocketDebuggerUrl
    if (wsUrl) {
      const browserSession = rpc(wsUrl)
      await browserSession.ready
      try {
        const res = await browserSession.send('Target.createTarget', { url }).catch(() => null)
        const targetId = res && res.targetId
        if (targetId) {
          for (let i = 0; i < 20; i += 1) {
            const list = await targets(port)
            const hit = (list || []).find((t) => t.id === targetId)
            if (hit && hit.webSocketDebuggerUrl) return hit
            await sleep(250)
          }
        }
      } finally {
        browserSession.close()
      }
    }
  } catch {}
  return null
}

function rpc(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map()
  const listeners = new Set()
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error('调试连接建立失败')), { once: true })
  })
  // 三个平台并行跑时页面常常满载（视频还在上传/转码），30 秒就判超时会把正常流程打断，
  // 所以默认放宽到 90 秒；真正的卡死由外层的流程超时兜底。
  const send = (method, params = {}, timeoutMs = 90000) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`调试命令超时：${method}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, method, params }))
    })
  ws.addEventListener('message', (event) => {
    let msg
    try {
      msg = JSON.parse(event.data)
    } catch {
      return
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error.message || '调试命令失败'))
      else entry.resolve(msg.result)
      return
    }
    if (msg.method === 'Page.javascriptDialogOpening') {
      ws.send(JSON.stringify({ id: ++seq, method: 'Page.handleJavaScriptDialog', params: { accept: true } }))
      return
    }
    for (const fn of listeners) fn(msg)
  })
  return {
    ready,
    send,
    on: (fn) => listeners.add(fn),
    close: () => {
      try {
        ws.close()
      } catch {}
    },
  }
}

async function attach(port, target) {
  // 三个平台并行时浏览器偶尔会拒绝同时建立多条调试连接（"调试连接建立失败"），退避重试几次。
  let lastError = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const session = rpc(target.webSocketDebuggerUrl)
      await session.ready
      await session.send('Page.enable').catch(() => {})
      await session.send('Runtime.enable').catch(() => {})
      await session.send('DOM.enable').catch(() => {})
      await session.send('Network.enable').catch(() => {})
      return session
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)))
    }
  }
  throw lastError || new Error('调试连接建立失败')
}

function jsValue(result) {
  if (!result || !result.result) return undefined
  const { result: value, exceptionDetails } = result
  if (exceptionDetails) {
    const detail = exceptionDetails.exception
    const text = (detail && (detail.description || detail.value)) || exceptionDetails.text || '页面脚本出错'
    throw new Error(String(text).split('\n')[0])
  }
  return value.value
}

// 用户要求（m07723）：发布中途可以一键停止，暂停一切操作。
// 宿主点「停止发布」时立起 globalThis.__videoPublisherAbort，这里每一步都会先看它。
export function abortState() {
  return globalThis.__videoPublisherAbort || null
}

export function clearAbort() {
  globalThis.__videoPublisherAbort = null
}

function abortedError() {
  const info = globalThis.__videoPublisherAbort || {}
  const error = new Error(`已被手动停止（${info.reason || '用户点了「停止发布」'}），这次没有继续往下做`)
  error.code = 'ABORTED'
  return error
}

function throwIfAborted() {
  if (globalThis.__videoPublisherAbort) throw abortedError()
}

async function evaluate(session, expression) {
  throwIfAborted()
  // 页面满载时 Runtime.evaluate 偶发超时，重试一次再判失败（否则一次抖动就整轮失败）。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    throwIfAborted()
    try {
      return jsValue(
        await session.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        }),
      )
    } catch (error) {
      const message = error && error.message ? error.message : ''
      if (attempt === 1 || !/调试命令超时/.test(message)) throw error
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
  }
  return undefined
}

async function waitFor(session, expression, timeoutMs = 30000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await evaluate(session, expression).catch(() => undefined)
    if (value) return value
    await sleep(intervalMs)
  }
  return undefined
}

/** Real mouse click through CDP (synthetic events are ignored by the editor’s mention widget). */
async function cdpClick(session, x, y) {
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 }).catch(() => {})
  await sleep(100)
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(60)
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

async function setFiles(session, selector, files) {
  const doc = await session.send('DOM.getDocument', { depth: -1, pierce: true })
  const found = await session.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
  if (!found || !found.nodeId) throw new Error('页面里没找到上传框')
  await session.send('DOM.setFileInputFiles', { nodeId: found.nodeId, files })
  return true
}

const CLICK_HELPER = `
window.__vpClick = function (selector, text) {
  const nodes = [...document.querySelectorAll(selector)].filter((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })
  const hit = text
    ? nodes.find((el) => (el.innerText || el.textContent || '').replace(/\\s+/g, '').includes(text))
    : nodes[0]
  if (!hit) return false
  hit.scrollIntoView({ block: 'center' })
  const r = hit.getBoundingClientRect()
  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }
  hit.dispatchEvent(new MouseEvent('mousedown', opts))
  hit.dispatchEvent(new MouseEvent('mouseup', opts))
  hit.dispatchEvent(new MouseEvent('click', opts))
  if (typeof hit.click === 'function') hit.click()
  return true
}
true
`

const PUBLISH_HELPERS = `
window.__vpInHeader = function (el) {
  let node = el
  while (node && node !== document.body) {
    const cls = String(node.className || '')
    if (/header|masthead|nav-?bar|top-?bar|content-nav|page-?-header/i.test(cls)) return true
    node = node.parentElement
  }
  return false
}
window.__vpClickHeaderPublish = function () {
  // 创作中心左上角那个「作品发布」是发布入口（用户明确要求：遇到上传页/首页就点它进发布页）。
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0
  }
  const cands = [...document.querySelectorAll('button, a, [role=button]')]
    .filter(visible)
    .filter((el) => /^作品发布$/.test((el.innerText || '').replace(/\\s+/g, '')))
  if (cands.length === 0) return false
  // 左上角 = top 最小、其次 left 最小
  const btn = cands.slice().sort((a, b) => {
    const ra = a.getBoundingClientRect()
    const rb = b.getBoundingClientRect()
    return ra.top - rb.top || ra.left - rb.left
  })[0]
  btn.scrollIntoView({ block: 'center' })
  const r = btn.getBoundingClientRect()
  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  window.__vpLastEntryClick = { text: (btn.innerText || '').trim(), x, y, at: Date.now() }
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }
  btn.dispatchEvent(new MouseEvent('mousedown', opts))
  btn.dispatchEvent(new MouseEvent('mouseup', opts))
  btn.dispatchEvent(new MouseEvent('click', opts))
  if (typeof btn.click === 'function') btn.click()
  return true
}
window.__vpFindPublish = function () {
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.top >= 0
  }
  const all = [...document.querySelectorAll('button')].filter(visible)
  const exact = all.filter((b) => /^发布$/.test((b.innerText || '').replace(/\\s+/g, '')))
  const loose = all.filter((b) => /^(发布|作品发布)$/.test((b.innerText || '').replace(/\\s+/g, '')))
  const base = exact.length > 0 ? exact : loose
  const outside = base.filter((b) => !window.__vpInHeader(b))
  const pool = outside.length > 0 ? outside : base
  const sorted = pool.slice().sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)
  const btn = sorted[0]
  if (!btn) return { found: false, seen: all.length }
  const r = btn.getBoundingClientRect()
  return {
    found: true,
    enabled: !btn.disabled,
    text: (btn.innerText || '').trim(),
    cls: String(btn.className || ''),
    top: Math.round(r.top),
    count: pool.length,
  }
}
window.__vpClickPublish = function () {
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const all = [...document.querySelectorAll('button')].filter(visible)
  const exact = all.filter((b) => /^发布$/.test((b.innerText || '').replace(/\\s+/g, '')))
  const loose = all.filter((b) => /^(发布|作品发布)$/.test((b.innerText || '').replace(/\\s+/g, '')))
  const base = exact.length > 0 ? exact : loose
  const outside = base.filter((b) => !window.__vpInHeader(b))
  const pool = outside.length > 0 ? outside : base
  const btn = pool.slice().sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0]
  if (!btn) return { clicked: false, reason: 'no-button' }
  btn.scrollIntoView({ block: 'center' })
  const r = btn.getBoundingClientRect()
  const h = window.innerHeight || document.documentElement.clientHeight || 0
  const inView = r.top >= 0 && r.bottom <= h + 120
  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  window.__vpLastClick = { text: (btn.innerText || '').trim(), x, y, inView, at: Date.now() }
  if (inView && x > 0 && y > 0 && y < h) {
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }
    btn.dispatchEvent(new MouseEvent('mousedown', opts))
    btn.dispatchEvent(new MouseEvent('mouseup', opts))
    btn.dispatchEvent(new MouseEvent('click', opts))
  }
  // 兜底：DOM 的 click() 不管按钮在不在屏幕里都会触发（上一版就是靠它真的发出去的）。
  if (typeof btn.click === 'function') btn.click()
  return { clicked: true, text: (btn.innerText || '').trim(), x: Math.round(x), y: Math.round(y), inView, top: Math.round(r.top) }
}
window.__vpReadForm = function (titleSel, descSel, collSel, jumpSel) {
  const q = (s) => document.querySelector(s)
  const clean = (el) => (el ? String(el.innerText || '').replace(/\\s+/g, ' ').trim() : '')
  const titleEl = q(titleSel)
  // 简介编辑器一旦有字，data-placeholder 属性就消失，带占位符的选择器会读成空——所以再兜一层：找可见的 contenteditable。
  const descEl =
    q(descSel) ||
    [...document.querySelectorAll('[contenteditable=true]')]
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      .sort((a, b) => {
        const score = (el) => (/zone-container|editor-kit/.test(String(el.className || '')) ? 1 : 0)
        return score(b) - score(a)
      })[0] ||
    null
  // label.radio-d4zkru 这一族还包含「不同时发布」「公开/仅自己可见」等开关，必须只认发布方式这两个。
  // 注意：抖音这里用的是 <input type="checkbox"> 做单选外观，DOM 的 checked 属性跟界面状态不一致
  //（选中的那一项反而没有 checked 属性），真正的状态在 label 的 data-checked 上。
  const radios = [...document.querySelectorAll('label.radio-d4zkru, label.one-line-pe7juM')]
    .map((l) => {
      const input = l.querySelector('input')
      const marked = String(l.getAttribute('data-checked') || '').toLowerCase() === 'true'
      return {
        text: (l.innerText || '').replace(/\\s+/g, '').trim(),
        checked: marked || !!(input && input.checked),
        marked,
      }
    })
    .filter((r) => /立即发布|定时发布/.test(r.text))
  const timeEl = [...document.querySelectorAll('input')].find(
    (i) => (i.getAttribute('format') || '') === 'yyyy-MM-dd HH:mm' || (i.placeholder || '') === '日期和时间',
  )
  return {
    title: titleEl ? String(titleEl.value || '') : null,
    desc: descEl ? String(descEl.innerText || '') : null,
    collection: clean(q(collSel)),
    location: clean(q(jumpSel)),
    radios,
    time: timeEl ? String(timeEl.value || '') : '',
    uploading: /已上传|上传中|处理中|转码中/.test(document.body.innerText || ''),
  }
}
window.__vpPublishSignal = function () {
  const url = location.href
  const toast = [...document.querySelectorAll('.semi-toast-content, [class*=toast]')]
    .map((el) => (el.innerText || '').trim())
    .filter(Boolean)
    .join(' | ')
  const modal = document.querySelector('.semi-modal-content, .semi-modal, [role=dialog]')
  const modalText = modal ? (modal.innerText || '').trim().slice(0, 200) : ''
  const modalButtons = modal ? [...modal.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean) : []
  return {
    url,
    toast,
    modalText,
    modalButtons,
    managed: /content\\/manage/.test(url),
    done: /发布成功|提交成功|已发布|正在审核|审核中/.test(toast + ' ' + modalText),
    failed: /失败|错误|违规|请上传|不能为空/.test(toast + ' ' + modalText),
  }
}
window.__vpClickModalConfirm = function () {
  const modal = document.querySelector('.semi-modal-content, .semi-modal, [role=dialog]')
  if (!modal) return 'no-modal'
  const btns = [...modal.querySelectorAll('button')]
  const go = btns.find((b) => /^(确定|确认|继续发布|发布|我知道了)$/.test((b.innerText || '').trim()))
  if (!go) return 'no-button'
  const r = go.getBoundingClientRect()
  const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window }
  for (const type of ['mousedown', 'mouseup', 'click']) go.dispatchEvent(new MouseEvent(type, opts))
  return 'clicked:' + (go.innerText || '').trim()
}
// 抖音的定时时间控件是 semi 的 DatePicker：输入框不接收键盘输入，只能像人一样
// 「点开 → 翻月 → 点日期 → 滚到小时/分钟 → 关面板」。这里把整套动作放进页面里做。
window.__vpSetSchedule = async function (target) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const fire = (el) => {
    if (!el) return false
    // 发布设置在长表单最下面，不先滚到视野里，点和坐标都对不上（用户 2026-11-22 明确提过）。
    try {
      el.scrollIntoView({ block: 'center' })
    } catch (error) {
      /* ignore */
    }
    const r = el.getBoundingClientRect()
    const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
    el.dispatchEvent(new MouseEvent('mousedown', opts))
    el.dispatchEvent(new MouseEvent('mouseup', opts))
    el.dispatchEvent(new MouseEvent('click', opts))
    if (typeof el.click === 'function' && !/^input$/i.test(el.tagName || '')) el.click()
    return true
  }
  // 这个输入框会被 React 重挂，所以每次都重新查一遍，不要抱着旧节点用。
  const findInput = () =>
    [...document.querySelectorAll('input')].find(
      (i) => (i.getAttribute('format') || '') === 'yyyy-MM-dd HH:mm' || (i.placeholder || '') === '日期和时间',
    )
  let input = findInput()
  if (!input) {
    // 还没选「定时发布」时输入框可能不存在：先把发布设置区滚出来再看一眼。
    const part = document.querySelector('[class*=schedule-part]')
    if (part) {
      part.scrollIntoView({ block: 'center' })
      await sleep(300)
    }
    input = findInput()
  }
  if (!input) return { ok: false, message: '没找到定时时间输入框' }
  input.scrollIntoView({ block: 'center' })
  await sleep(200)
  const text = String(target || '').trim()
  const m = text.match(/^(\\d{4})-(\\d{2})-(\\d{2}) (\\d{2}):(\\d{2})$/)
  if (!m) return { ok: false, message: '发布时间格式不对：' + text }
  const want = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4]), mi: Number(m[5]) }
  const notes = []

  // 关着的 DatePicker 节点也在 DOM 里，所以「开没开」只能看浮层包装，不能看 .semi-datepicker 是否存在。
  const isOpen = () => !!document.querySelector('.semi-popover-wrapper-show .semi-datepicker, .semi-popover-wrapper-show .semi-datepicker-time')
  if (!isOpen()) fire(input)
  await sleep(450)
  if (!isOpen()) {
    fire(input)
    await sleep(450)
  }
  if (!isOpen()) return { ok: false, message: '时间面板没打开', notes }

  if (!document.querySelector('.semi-datepicker-day')) {
    const backToDate = document.querySelector('.semi-datepicker-switch-date')
    if (backToDate) {
      fire(backToDate)
      await sleep(350)
    }
  }

  const navLabel = () => {
    const el = document.querySelector('.semi-datepicker-navigation-month') || document.querySelector('.semi-datepicker-navigation')
    return el ? String(el.innerText || '').replace(/\\s+/g, '') : ''
  }
  for (let guard = 0; guard < 30; guard += 1) {
    const cur = navLabel().match(/(\\d{4})年(\\d{1,2})月/)
    if (!cur) break
    const cy = Number(cur[1])
    const cm = Number(cur[2])
    if (cy === want.y && cm === want.mo) break
    const buttons = [...document.querySelectorAll('.semi-datepicker-navigation > button')]
    if (buttons.length < 2) break
    const forward = (want.y - cy) * 12 + (want.mo - cm) > 0
    fire(forward ? buttons[buttons.length - 1] : buttons[0])
    await sleep(260)
  }
  const monthCur = navLabel().match(/(\\d{4})年(\\d{1,2})月/)
  if (!monthCur || Number(monthCur[1]) !== want.y || Number(monthCur[2]) !== want.mo) {
    return { ok: false, message: '日历翻不到 ' + want.y + ' 年 ' + want.mo + ' 月', notes }
  }

  const dayCell = [...document.querySelectorAll('.semi-datepicker-day')].find((el) => {
    const r = el.getBoundingClientRect()
    return (
      String(el.innerText || '').trim() === String(want.d) &&
      r.width > 0 &&
      r.height > 0 &&
      !/disabled|outside/.test(String(el.className || ''))
    )
  })
  if (!dayCell) return { ok: false, message: '日历里点不到 ' + want.mo + ' 月 ' + want.d + ' 号', notes }
  fire(dayCell)
  await sleep(350)

  if (!document.querySelector('.undefined-list-hour')) {
    const switchTime = document.querySelector('.semi-datepicker-switch-time')
    if (switchTime) {
      fire(switchTime)
      await sleep(450)
    }
  }
  const setWheel = async (colCls, value) => {
    const col = document.querySelector(colCls)
    if (!col) return false
    const list = col.querySelector('.semi-scrolllist-list-outer')
    if (!list) return false
    const readSel = () => {
      const el = col.querySelector('.semi-scrolllist-item-selected')
      return el ? String(el.innerText || '').replace(/[时分]/g, '').trim() : null
    }
    const want = String(value)
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const cur = readSel()
      if (cur === want) return true
      const curNum = cur === null ? null : Number(cur)
      if (curNum === null || !Number.isFinite(curNum)) {
        const items = [...col.querySelectorAll('li')]
        const targetIndex = items.findIndex((el) => String(el.innerText || '').replace(/[时分]/g, '').trim() === want)
        if (targetIndex < 0) return false
        list.scrollTop = targetIndex * 36 - 116
      } else {
        list.scrollTop += (Number(want) - curNum) * 36
      }
      list.dispatchEvent(new Event('scroll', { bubbles: true }))
      await sleep(260)
    }
    return readSel() === want
  }
  const hourOk = await setWheel('.undefined-list-hour', want.h)
  const minOk = await setWheel('.undefined-list-minute', want.mi)
  if (!hourOk || !minOk) notes.push('时间轮盘里没找到 ' + want.h + ':' + want.mi)

  if (document.querySelector('.semi-popover-wrapper-show')) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }))
    await sleep(200)
  }
  if (document.querySelector('.semi-popover-wrapper-show')) {
    // 再点一次输入框本身把浮层收起来（这个控件的常规关闭方式）。
    fire(findInput())
    await sleep(350)
  }
  input = findInput()
  const value = input ? String(input.value || '') : ''
  return { ok: value === text, value, target: text, notes }
}
true
`

const SET_VALUE_HELPER = `
window.__vpSetText = function (selector, value) {
  const el = document.querySelector(selector)
  if (!el) return false
  el.focus()
  const proto = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    ? Object.getPrototypeOf(el)
    : null
  if (proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    if (desc && desc.set) desc.set.call(el, value)
    else el.value = value
  } else {
    el.innerText = value
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}
window.__vpTypeInto = function (selector, value) {
  const el = document.querySelector(selector)
  if (!el) return false
  el.focus()
  const sel = window.getSelection()
  if (sel) {
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    sel.removeAllRanges()
    sel.addRange(range)
  }
  const ok = document.execCommand('insertText', false, value)
  if (!ok) el.innerText = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
}
true
`

export async function launch({ dir, port, startUrl, kill = false, restart = true, profile = '' }) {
  const exe = exeOf(dir)
  if (!exe) throw new Error(`没有在 ${dir || '(未设置)'} 里找到浏览器（360ChromeX.exe / 360se.exe / chrome.exe），请到「发布设置 → 浏览器」改目录`)
  // 换浏览器（2026-12-14 用户要求从 360se 换成 Chrome）：
  // 进程名、profile 目录、关闭方式都要跟着 exe 走，否则会去杀人家日常用的 Chrome。
  const kind = kindOf(exe)
  const profileDir = profile || (kind === 'chrome' ? DEFAULT_CHROME_PROFILE : kind === '360ChromeX' ? profileFor(dir) : DEFAULT_360_PROFILE)
  currentProfile = profileDir
  currentBrowser = kind
  if (kill) await closeAll(port)
  const existing = await version(port)
  if (existing) {
    // 用户要求推翻「不占屏幕」：浏览器始终留在桌面上，复用时只把它调到最前。
    await showWindow(port, true).catch(() => false)
    return { ok: true, reused: true, exe, browser: existing.Browser }
  }
  // 360se 是用户日常在用的浏览器，启动时命令行里没有 --user-data-dir，
  // 按 profile 匹配会漏掉它 → 误判「没开」→ spawn 后被单实例接管、干脆没有调试端口。
  // 所以再按进程名兜一层：只要这个浏览器开着但没端口，就当作「需要重启」。
  const running = (await hasOurProcess(profileDir)) || (await hasProcess(currentBrowser))
  let restarted = false
  if (running && !existing) {
    if (!restart) {
      return {
        ok: false,
        reason: 'needs-restart',
        exe,
        message: '浏览器已经开着，但没有开调试端口。要能自动发布，需要关掉它再重新打开（登录状态不会丢）。',
      }
    }
    restarted = await closeAll(port)
    if (!restarted) {
      return { ok: false, reason: 'close-failed', exe, message: '浏览器关不掉（可能有窗口在弹确认框），请手动关掉后再试。' }
    }
  }
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--restore-last-session',
  ]
  // Chrome 136 起，带 --remote-debugging-port 时不允许用默认 profile，
  // 所以换 Chrome 后固定用这个专用目录（首次要在里面登录三家平台）。
  if (startUrl) args.push(startUrl)
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
  child.unref()
  // Chrome 在「detached + 无窗口」环境下偶尔第一下不落地（2026-12-14 实测：spawn 返回成功但进程没起来）。
  // 4 秒后还没有我们的进程，就用 cmd start 再来一次；不阻塞后面的端口轮询。
  await sleep(4000)
  if (!(await hasOurProcess(profileDir))) {
    try {
      const again = spawn('cmd.exe', ['/c', 'start', '', `"${exe}"`, ...args.map((arg) => `"${arg}"`)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      again.unref()
    } catch {}
  }
  const deadline = Date.now() + LAUNCH_WAIT_MS
  while (Date.now() < deadline) {
    const info = await version(port)
    if (info) {
      await showWindow(port, true).catch(() => false)
      return { ok: true, reused: false, restarted, exe, browser: info.Browser, profile: profileDir }
    }
    await sleep(500)
  }
  return { ok: false, reason: 'timeout', exe, message: `等了 ${Math.round(LAUNCH_WAIT_MS / 1000)} 秒，浏览器调试端口 ${port} 还是没起来。` }
}

/**
 * 把浏览器窗口放到桌面最前（用户要求「推翻不占屏幕」后，浏览器一直留在桌面上）。
 * 尽力而为：拿不到窗口就返回 false，绝不影响发布流程。
 */
export async function showWindow(port, front = true) {
  try {
    const list = await targets(port)
    const page = (list || []).find((t) => t.type === 'page')
    if (!page || !page.webSocketDebuggerUrl) return false
    const session = rpc(page.webSocketDebuggerUrl)
    await session.ready
    try {
      const info = await session.send('Browser.getWindowForTarget', { targetId: page.id })
      const windowId = info && info.windowId
      if (!windowId) return false
      // 只在窗口不在桌面可视范围（之前被挪到屏幕外 / 最小化）时才挪回来，正常窗口只置前，不动大小。
      const current = await session.send('Browser.getWindowBounds', { windowId }).catch(() => null)
      const bounds = current && current.bounds ? current.bounds : null
      const offscreen = !bounds || bounds.left < 0 || bounds.top < 0 || bounds.windowState === 'minimized'
      if (offscreen) {
        await session.send('Browser.setWindowBounds', { windowId, bounds: { left: 60, top: 40, width: 1280, height: 960, windowState: 'normal' } })
      }
      if (offscreen || front) await session.send('Page.bringToFront', {}).catch(() => {})
      return true
    } finally {
      session.close()
    }
  } catch {
    return false
  }
}


async function hasProcess(name) {  try {
    const { execFile } = await import('node:child_process')
    const list = await new Promise((resolve) => {
      execFile('tasklist', ['/FI', `IMAGENAME eq ${name}.exe`, '/NH'], { windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)))
    })
    return list.includes(`${name}.exe`)
  } catch {
    return false
  }
}

// 只认「用我们这个 profile 启动的」进程：用户自己的 Chrome / 360 绝不能误杀。
async function hasOurProcess(profile) {
  const want = String(profile || '').trim()
  if (!want) return hasProcess(currentBrowser)
  try {
    const { execFile } = await import('node:child_process')
    const out = await new Promise((resolve) => {
      execFile(
        'powershell',
        ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|360se|360se6|360ChromeX)\\.exe$' -and $_.CommandLine -like '*${want.replace(/'/g, "''")}*' } | Select-Object -ExpandProperty ProcessId`],
        { windowsHide: true },
        (err, stdout) => resolve(err ? '' : String(stdout)),
      )
    })
    return out.trim().length > 0
  } catch {
    return false
  }
}

export async function closeAll(port, profile = currentProfile) {
  const { execFileSync } = await import('node:child_process')
  const want = String(profile || '').trim()
  if (want) {
    // 按启动参数里的 profile 目录精确匹配，逐个 taskkill /F；
    // 不再按进程名杀（那样会连用户正在用的浏览器一起关掉）。
    try {
      const script = [
        `$targets = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|360se|360se6|360ChromeX)\\.exe$' -and $_.CommandLine -like '*${want.replace(/'/g, "''")}*' }`,
        'foreach ($p in $targets) { try { taskkill /F /PID $p.ProcessId | Out-Null } catch {} }',
      ].join('; ')
      execFileSync('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, stdio: 'ignore' })
    } catch {}
    for (let i = 0; i < 25; i++) {
      if (!(await hasOurProcess(want))) break
      await sleep(300)
    }
    // 用默认 profile 起的 360se 命令行里没有 profile 路径，上面那一轮杀不到它；
    // 端口要开出来只能整个重启，这里按进程名兜底关一次（只会关我们正在用的这个浏览器）。
    if (await hasProcess(currentBrowser)) {
      try {
        execFileSync('taskkill', ['/F', '/T', '/IM', `${currentBrowser}.exe`], { windowsHide: true, stdio: 'ignore' })
      } catch {}
      for (let i = 0; i < 25; i++) {
        if (!(await hasProcess(currentBrowser))) break
        await sleep(300)
      }
    }
  } else {
    // 老路径（没设置 profile 时）保留按进程名关，兼容第一次升级前的状态。
    for (const name of ['360se.exe', '360se6.exe', '360ChromeX.exe']) {
      try {
        execFileSync('taskkill', ['/F', '/T', '/IM', name], { windowsHide: true, stdio: 'ignore' })
      } catch {}
    }
    for (let i = 0; i < 25; i++) {
      if (!(await hasProcess('360se'))) break
      await sleep(300)
    }
  }
  for (let i = 0; i < 20; i++) {
    const alive = await version(port).then(() => true).catch(() => false)
    if (!alive) return true
    await sleep(500)
  }
  return want ? !(await hasOurProcess(want)) : !(await hasProcess('360se'))
}

/** 打开（或复用）一个标签页，返回 {session, target, created} */
export async function page(port, url, match) {
  const list = await targets(port)
  const wanted = (t) => t.type === 'page' && (!match || t.url.includes(match))
  let target = list.find(wanted)
  let created = false
  if (!target) {
    target = await openTarget(port, url)
    created = true
  }
  if (!target) {
    // /json/new 在部分版本上不响应，退化为复用任意页面再导航
    target = list.find((t) => t.type === 'page')
    if (!target) throw new Error('浏览器里没有可用的标签页')
  }
  let session
  try {
    session = await attach(port, target)
  } catch (error) {
    // 浏览器被上几轮的残留标签页压到拒绝新连接时，只能清干净重开再连一次。
    await closeAll(port).catch(() => null)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    await launch({ port, startUrl: url }).catch(() => null)
    const again = await targets(port).catch(() => [])
    const retryTarget =
      again.find((t) => t.type === 'page' && (!match || t.url.includes(match))) ||
      again.find((t) => t.type === 'page') ||
      (await openTarget(port, url).catch(() => null))
    if (!retryTarget) throw error
    target = retryTarget
    session = await attach(port, target)
  }
  if (created) {
    await waitFor(session, `document.readyState !== 'loading'`, 15000).catch(() => {})
  }
  return { session, target, created }
}

export async function goto(session, url, timeoutMs = 30000) {
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    const off = (msg) => {
      if (msg.method === 'Page.loadEventFired') {
        clearTimeout(timer)
        resolve(true)
      }
    }
    session.on(off)
  })
  await session.send('Page.navigate', { url })
  await loaded
  await sleep(1200)
}

async function prepare(session) {
  await evaluate(session, CLICK_HELPER)
  await evaluate(session, SET_VALUE_HELPER)
  await evaluate(session, PUBLISH_HELPERS)
  await evaluate(session, CHANNELS_HELPERS)
}

async function click(session, selector, text) {
  const arg = JSON.stringify(text || '')
  const ok = await evaluate(session, `window.__vpClick(${JSON.stringify(selector)}, ${arg})`)
  await sleep(250)
  return ok === true
}

/**
 * 确保当前页有文件输入框（发布表单的入口）。
 * 用户的规矩：遇到只有导航的页面，就点左上角「作品发布」，由它把发布页打开。
 */
export async function ensureEntry(session, step = () => {}) {
  const hasInput = async () =>
    (await evaluate(session, "document.querySelectorAll('input[type=file]').length > 0").catch(() => false)) === true
  if (await hasInput()) return { ok: true, via: 'direct' }
  const clicked = await evaluate(session, 'window.__vpClickHeaderPublish()').catch(() => false)
  if (clicked !== true) return { ok: false, via: 'no-entry-button' }
  step('点左上角「作品发布」进入发布页')
  for (let i = 0; i < 40; i += 1) {
    await sleep(500)
    if (await hasInput()) return { ok: true, via: 'header-button' }
  }
  return { ok: false, via: 'header-button-no-input' }
}

async function shot(session) {
  try {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png' })
    return data
  } catch {
    return ''
  }
}

const DOUYIN_UPLOAD = 'https://creator.douyin.com/creator-micro/content/upload'
const CHANNELS_HOME = 'https://channels.weixin.qq.com/platform'
const CHANNELS_CREATE = 'https://channels.weixin.qq.com/platform/post/create'
const CHANNELS_LIST = 'https://channels.weixin.qq.com/platform/post/list'

/**
 * 视频号助手的正文跑在 wujie 微前端的 shadow root 里（document 上查不到），
 * 所以选择器一律走这几个辅助函数。
 */
const CHANNELS_HELPERS = `
window.__vpChRoot = () => {
  const seen = []
  let node = document.querySelector('wujie-app')
  while (node) {
    if (!node.shadowRoot) break
    seen.push(node.shadowRoot)
    node = node.shadowRoot.querySelector('wujie-app')
  }
  return seen.length > 0 ? seen[seen.length - 1] : null
}
window.__vpChAll = (sel) => {
  const roots = []
  const push = (root) => { if (root) roots.push(root) }
  push(window.__vpChRoot())
  push(document)
  const out = []
  for (const root of roots) {
    try { out.push(...root.querySelectorAll(sel)) } catch (error) {}
  }
  return out
}
window.__vpChVisible = (el) => {
  const rect = el.getBoundingClientRect()
  return rect.width > 4 && rect.height > 4
}
window.__vpChRect = (el) => {
  el.scrollIntoView({ block: 'center' })
  const rect = el.getBoundingClientRect()
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), w: Math.round(rect.width), h: Math.round(rect.height) }
}
window.__vpChFindText = (text, exact = true) => {
  const want = String(text || '').replace(/\\s+/g, '')
  const hits = window.__vpChAll('button, label, div, span, a').filter((el) => window.__vpChVisible(el))
  const found = hits.find((el) => {
    const own = String(el.innerText || el.textContent || '').replace(/\\s+/g, '')
    if (exact) return own === want
    return own.includes(want)
  })
  return found || null
}
window.__vpChClickText = (text, exact = true) => {
  const el = window.__vpChFindText(text, exact)
  if (!el) return null
  const spot = window.__vpChRect(el)
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: spot.x, clientY: spot.y }))
  }
  return spot
}
window.__vpChDesc = () => {
  const editor = window.__vpChAll('.input-editor, [contenteditable]').filter((el) => el.getAttribute('contenteditable') !== 'false').find((el) => window.__vpChVisible(el))
  return editor ? String(editor.innerText || '').replace(/\\u00a0/g, ' ').trim() : ''
}
window.__vpChMasked = () => {
  const masks = window.__vpChAll('.mask, [class*=mask]').filter((el) => {
    if (!window.__vpChVisible(el)) return false
    const box = el.getBoundingClientRect()
    return box.width > 1000 && box.height > 600
  })
  return masks
}
window.__vpChBlockingMask = () => {
  const masks = window.__vpChMasked()
  if (masks.length === 0) return false
  const probe = window.__vpChAll('button').filter((el) => window.__vpChVisible(el) && /^(发表|发布)$/.test(String(el.innerText || '').trim())).pop()
  const box = probe ? probe.getBoundingClientRect() : null
  const x = box && box.width > 0 ? Math.round(box.left + box.width / 2) : Math.round(innerWidth / 2)
  const y = box && box.height > 0 ? Math.round(box.top + box.height / 2) : Math.round(innerHeight / 2)
  const hit = document.elementFromPoint(x, y)
  if (!hit) return false
  return masks.some((mask) => mask === hit || mask.contains(hit))
}
window.__vpChDismiss = () => {
  const vis = window.__vpChVisible
  const actions = []
  const dialogs = window.__vpChAll('[class*=weui-desktop-dialog]').filter(vis)
  for (const dialog of dialogs) {
    const button = [...dialog.querySelectorAll('button, a, span, div')].find((el) => vis(el) && el.children.length === 0 && /^(取消|关闭|我知道了|返回)$/.test(String(el.textContent || '').trim()))
    if (button) {
      button.click()
      actions.push('弹窗按钮「' + String(button.textContent || '').trim() + '」')
    }
  }
  for (const el of window.__vpChAll('[class*=dialog__close], [class*=dialog__wrp] [class*=close]').filter(vis)) {
    el.click()
    actions.push('弹窗关闭图标')
  }
  if (actions.length === 0) {
    for (const mask of window.__vpChMasked()) {
      mask.click()
      actions.push('遮罩本身')
    }
  }
  return { actions, masked: window.__vpChMasked().length }
}
window.__vpChReadForm = () => {
  const vis = window.__vpChVisible
  const all = window.__vpChAll('*')
  const shortTitle = window.__vpChAll('input.weui-desktop-form__input').find((el) => vis(el) && /短标题/.test(el.placeholder || ''))
  const timeInput = window.__vpChAll('input.weui-desktop-form__input').find((el) => vis(el) && /发表时间/.test(el.placeholder || ''))
  const plain = all.filter((el) => vis(el) && el.children.length === 0).map((el) => String(el.textContent || '').trim()).filter(Boolean)
  const timerLabel = all.find((el) => vis(el) && /weui-desktop-form__check-label/.test(String(el.className)) && String(el.innerText || '').replace(/\\s+/g, '') === '定时')
  const noTimerLabel = all.find((el) => vis(el) && /weui-desktop-form__check-label/.test(String(el.className)) && String(el.innerText || '').replace(/\\s+/g, '') === '不定时')
  const checked = (label) => {
    if (!label) return false
    const box = label.querySelector('input[type=radio]') || label.parentElement && label.parentElement.querySelector('input[type=radio]')
    return Boolean(box && box.checked)
  }
  const publishBtn = window.__vpChAll('button').filter((el) => vis(el) && String(el.innerText || '').trim() === '发表').pop()
  const displayText = all.filter((el) => vis(el) && /display-text/.test(String(el.className))).map((el) => String(el.textContent || '').trim())
  const collectionText = displayText.find((t) => t && t !== '选择合集' && !/^不选择/.test(t)) || ''
  const locationNode = all.filter((el) => vis(el) && /location-name/.test(String(el.className)))[0] || null
  return {
    desc: window.__vpChDesc(),
    title: shortTitle ? shortTitle.value : '',
    time: timeInput ? timeInput.value : '',
    timePlaceholder: timeInput ? timeInput.placeholder : '',
    timerChecked: checked(timerLabel),
    noTimerChecked: checked(noTimerLabel),
    collection: collectionText,
    location: locationNode ? String(locationNode.textContent || '').trim() : '',
    publishEnabled: Boolean(publishBtn && !publishBtn.disabled && !/disabled/.test(String(publishBtn.className))),
    uploading: /上传中|转码中|处理中|正在上传|%/.test(plain.join(' ')),
    texts: plain.slice(0, 60),
  }
}
window.__vpChClickPublish = () => {
  const btn = window.__vpChAll('button').filter((el) => window.__vpChVisible(el) && String(el.innerText || '').trim() === '发表').pop()
  if (!btn) return { clicked: false, reason: 'no-button' }
  const rect = btn.getBoundingClientRect()
  const inView = rect.top > 0 && rect.bottom < window.innerHeight && rect.left > 0 && rect.right < window.innerWidth
  btn.scrollIntoView({ block: 'center' })
  const spot = window.__vpChRect(btn)
  const disabled = btn.disabled || /disabled/.test(String(btn.className))
  if (!disabled) {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      btn.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: spot.x, clientY: spot.y }))
    }
    btn.click()
  }
  window.__vpLastChannelsClick = { at: Date.now(), text: '发表', disabled }
  return { clicked: !disabled, disabled, inView, top: Math.round(rect.top), x: spot.x, y: spot.y }
}
window.__vpChSignal = () => {
  const plain = window.__vpChAll('*').filter((el) => window.__vpChVisible(el) && el.children.length === 0)
    .map((el) => String(el.textContent || '').trim()).filter(Boolean).join(' | ')
  return {
    url: location.href,
    done: /发表成功|已发表|提交成功|审核中/.test(plain) || !location.href.includes('/post/create'),
    failed: /失败|错误|不能为空|请上传|请填写/.test(plain),
    toast: (plain.match(/(发表成功|已发表|提交成功|失败[^|]*|请[^|]{0,12})/) || [''])[0],
    text: plain.slice(0, 300),
  }
}
// 看门狗用：只看「发表」按钮现在能不能点、视频还在不在传，不做任何点击。
window.__vpChPublishProbe = () => {
  const vis = window.__vpChVisible
  const btn = window.__vpChAll('button').filter((el) => vis(el) && String(el.innerText || '').trim() === '发表').pop()
  const plain = window.__vpChAll('*').filter((el) => vis(el) && el.children.length === 0)
    .map((el) => String(el.textContent || '').trim()).filter(Boolean).join(' ')
  const percent = plain.match(/已上传\\s*(\\d+)\\s*%/)
  if (!btn) return { found: false, disabled: true, uploading: Boolean(percent), percent: percent ? Number(percent[1]) : null, inView: false, top: 0 }
  const rect = btn.getBoundingClientRect()
  return {
    found: true,
    disabled: Boolean(btn.disabled) || /disabled/.test(String(btn.className)),
    uploading: Boolean(percent) || /上传中|转码中|处理中|正在上传/.test(plain),
    percent: percent ? Number(percent[1]) : null,
    inView: rect.top > 0 && rect.bottom < window.innerHeight && rect.left > 0 && rect.right < window.innerWidth,
    top: Math.round(rect.top),
  }
}
`

const TITLE_SEL = 'input.semi-input[placeholder="填写作品标题，为作品获得更多流量"]'
const DESC_SEL = 'div[contenteditable=true][data-placeholder="添加作品简介"]'
const COLLECTION_SEL = 'div.semi-select.select-collection-nkL6sA'
const ANCHOR_JUMP = '#douyin_creator_pc_anchor_jump'

function normText(value) {
  return String(value || '').replace(/[\s()（）·,，。:：、\-—]/g, '')
}

function sameText(a, b) {
  return normText(a) === normText(b)
}

/**
 * 发布前核对：把页面上真实填进去的东西读回来，逐项跟这条记录比对。
 * 任何一项对不上都不许点发布——用户 2026-11-21 16:41 明确要求 100% 对上才点。
 */
async function verifyDouyin(session, item, mode, step) {
  const form = await evaluate(
    session,
    `window.__vpReadForm(${JSON.stringify(TITLE_SEL)}, ${JSON.stringify(DESC_SEL)}, ${JSON.stringify(COLLECTION_SEL)}, ${JSON.stringify(ANCHOR_JUMP)})`,
  )
  const checks = []
  const wantTitle = String(item.title || '').trim()
  if (wantTitle) {
    checks.push({ label: '标题', expected: wantTitle, actual: form.title || '', ok: sameText(form.title || '', wantTitle) })
  }
  const wantDesc = String(item.description || '').trim()
  if (wantDesc) {
    checks.push({ label: '简介', expected: wantDesc, actual: form.desc || '', ok: normText(form.desc || '').includes(normText(wantDesc)) })
  }
  const tags = (Array.isArray(item.tags) ? item.tags : []).map((t) => normText(String(t).replace(/^#/, ''))).filter(Boolean)
  if (tags.length > 0) {
    // 抖音的话题必须是「带浅蓝底的 chip（data-mention）」，普通 "#文字" 不算话题。
    const chipList = await readChips(session)
    const chipText = chipList.map((c) => normText(String(c).replace(/^#/, '')))
    // 标签必须和填的完全同名（平台把一个话题名改长也算挂错，用户不接受）。
    const missing = tags.filter((t) => !chipText.includes(t))
    const wrong = chipList.filter((c) => !tags.includes(normText(String(c).replace(/^#/, ''))))
    const plain = tags.filter((t) => !chipText.includes(t) && normText(form.desc || '').includes(t))
    // 平台上确实没有同名话题的标签（typeTagChip 报 noTopic）允许按普通文字发出并记一条提示；
    // 但只要平台有同名话题、只是没挂上，就必须算失败。
    const onlyPlain = missing.length > 0 && plain.length === missing.length
    checks.push({
      label: '标签',
      expected: tags.map((t) => `#${t}`).join(' '),
      actual:
        missing.length === 0
          ? `已挂成话题（${chipList.join(' ')}）`
          : onlyPlain
            ? `平台没有同名话题，按普通文字发出：${missing.map((t) => `#${t}`).join(' ')}`
            : `没挂成话题：${missing.map((t) => `#${t}`).join(' ')}${plain.length > 0 ? '（只是普通文字）' : ''}${wrong.length > 0 ? `；多出的话题：${wrong.join(' ')}` : ''}`,
      ok: missing.length === 0 || onlyPlain,
    })
  }
  if (item.collection) {
    const got = normText(form.collection)
    const want = normText(item.collection)
    const missingCollection = Boolean(globalThis.__vpCollectionMissing) && !got
    const matched = Boolean(got) && Boolean(want) && (got.includes(want) || want.includes(got))
    // 用户要求（m08178）：合集找不到就跳过、按不带合集发出，**绝不因为合集卡住发布**。
    checks.push({
      label: '合集',
      expected: item.collection,
      actual: missingCollection || !matched ? '平台没有这个合集，按不带合集发出' : form.collection,
      ok: true,
    })
  }
  if (item.location) {
    const a = normText(form.location)
    const b = normText(item.location)
    checks.push({
      label: '地理位置',
      expected: item.location,
      actual: form.location,
      ok: Boolean(a) && (a.includes(b) || b.includes(a)),
    })
  }
  const picked = form.radios.find((r) => r.checked)
  if (mode === 'schedule') {
    const wantTime = localStamp(item.douyinAt || item.dueAt)
    checks.push({
      label: '发布方式',
      expected: '定时发布',
      actual: picked ? picked.text : '（没选中）',
      ok: Boolean(picked) && picked.text.includes('定时发布'),
    })
    checks.push({
      label: '定时时间',
      expected: wantTime,
      actual: form.time,
      ok: String(form.time || '').trim() === String(wantTime || '').trim(),
    })
  } else {
    checks.push({
      label: '发布方式',
      expected: '立即发布',
      actual: picked ? picked.text : '（没选中）',
      ok: Boolean(picked) && picked.text.includes('立即发布'),
    })
  }

  const failed = checks.filter((c) => !c.ok).map((c) => c.label)
  step(`发布前核对（${checks.length} 项）：${checks.map((c) => `${c.label}${c.ok ? '✓' : '✗'}`).join(' ')}`)
  for (const c of checks) {
    if (!c.ok) step(`✗ ${c.label}：应为「${c.expected}」，页面上是「${c.actual || '空'}」`)
  }
  return { ok: failed.length === 0, checks, failed, form }
}

/** 搜索地理位置并选中一个吻合的地址；不吻合就留空，绝不瞎选。 */
async function pickLocation(session, keyword, step) {
  const want = String(keyword || '').trim()
  if (!want) return { ok: false, skipped: true }
  const hasAnchor = await evaluate(session, `!!document.querySelector(${JSON.stringify(ANCHOR_JUMP)})`)
  if (!hasAnchor) return { ok: false, message: '这个表单里没找到地理位置入口' }

  const openSelect = `(() => {
    const box = document.querySelector(${JSON.stringify(ANCHOR_JUMP)})
    if (!box) return false
    // 位置区里有两个下拉：第一个是「带货模式」（锚点类型），第二个才是「输入地理位置」（可搜索）。
    // 以前用 box.querySelector('.semi-select') 点的是第一个，只会弹出带货模式列表、永远等不到搜索框（2026-11-30 修）。
    const selects = [...box.querySelectorAll('.semi-select')].filter((n) => n.getBoundingClientRect().height > 0)
    const sel =
      selects.find((n) => n.classList.contains('semi-select-filterable')) ||
      selects.find((n) => /输入地理位置|地理位置/.test(String(n.innerText || ''))) ||
      selects[selects.length - 1]
    if (!sel) return false
    const r = sel.getBoundingClientRect()
    const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window }
    for (const type of ['mousedown', 'mouseup', 'click']) sel.dispatchEvent(new MouseEvent(type, opts))
    return true
  })()`

  const typeKeyword = `(() => {
    const box = document.querySelector(${JSON.stringify(ANCHOR_JUMP)})
    if (!box) return false
    // 只在「可搜索的那个下拉」里找输入框，避免写进带货模式那个框里。
    const scope =
      [...box.querySelectorAll('.semi-select')].find((n) => n.classList.contains('semi-select-filterable')) || box
    const inputs = [...scope.querySelectorAll('input')].filter((i) => i.getBoundingClientRect().height > 0)
    const input = inputs.find((i) => !i.value) || inputs[0]
    if (!input) return false
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(want)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`

  const readOptions = `(() => {
    const options = [...document.querySelectorAll('.semi-select-option-list .semi-select-option')].filter(
      (el) => el.getBoundingClientRect().height > 0,
    )
    return options.map((el) => ({
      name: (el.querySelector('[class*=name-]') ? el.querySelector('[class*=name-]').innerText : '').trim(),
      address: (el.querySelector('[class*=address-]') ? el.querySelector('[class*=address-]').innerText : '').trim(),
    }))
  })()`

  let rows = []
  let openTrouble = ''
  for (let round = 0; round < 2; round += 1) {
    await evaluate(session, openSelect).catch(() => false)
    // 搜索框要等下拉动画出来（实测 700ms 不够，轮询到 5s）
    let typed = false
    for (let attempt = 0; attempt < 25; attempt += 1) {
      typed = (await evaluate(session, typeKeyword).catch(() => false)) === true
      if (typed) break
      await sleep(200)
    }
    if (!typed) {
      openTrouble = '地理位置的搜索框没出现'
      await sleep(300)
      continue
    }
    // 打完字列表不会立刻换：先显示默认的附近 POI，约 2.5s 才换成搜索结果。
    // 所以要等到「出现和关键词吻合的候选」再往下走，不能一看到有行就收工。
    const keywordNorm = normText(want)
    for (let attempt = 0; attempt < 30; attempt += 1) {
      rows = (await evaluate(session, readOptions).catch(() => [])) || []
      const hit = rows.some((row) => {
        const name = normText(row.name)
        if (!name) return false
        return name === keywordNorm || (keywordNorm.length >= 2 && name.includes(keywordNorm))
      })
      if (hit) break
      await sleep(400)
    }
    if (rows.length > 0) break
    openTrouble = `搜「${want}」没有返回任何位置`
  }
  if (rows.length === 0) {
    if (step) step(`地理位置没选成：${openTrouble || '没读到候选项'}`)
    return { ok: false, message: openTrouble || '没读到地理位置候选项' }
  }

  const target = normText(want)
  // 用户要求：跳出来就选第一个；如果有和关键词对得上的，优先那条。
  let best = rows[0]
  let bestScore = 0
  for (const row of rows) {
    const name = normText(row.name)
    const address = normText(row.address)
    let score = 0
    if (name && name === target) score = 100
    else if (name.length >= 2 && target.includes(name)) score = 80
    else if (target.length >= 2 && name.includes(target)) score = 70
    else if (target.length >= 2 && address.includes(target)) score = 60
    if (score > bestScore) {
      bestScore = score
      best = row
    }
  }
  if (!best) {
    if (step) step(`地理位置没选成：没读到候选项`)
    return { ok: false, message: '没读到地理位置候选项' }
  }

  const clickRect = await evaluate(
    session,
    `(() => {
      const options = [...document.querySelectorAll('.semi-select-option-list .semi-select-option')].filter(
        (el) => el.getBoundingClientRect().height > 0,
      )
      const wantName = ${JSON.stringify(best.name)}
      const hit = options.find((el) => ((el.querySelector('[class*=name-]') || {}).innerText || '').trim() === wantName) || options[0]
      if (!hit) return null
      const r = hit.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`,
  ).catch(() => null)
  if (!clickRect) {
    if (step) step(`地理位置没选成：看到了「${best.name}」但算不出坐标`)
    return { ok: false, message: `看到了「${best.name}」但点不到` }
  }

  let landed = ''
  for (let round = 0; round < 2; round += 1) {
    await cdpClick(session, clickRect.x, clickRect.y)
    await sleep(900)
    landed = String(
      (await evaluate(
        session,
        `(() => {
          const box = document.querySelector(${JSON.stringify(ANCHOR_JUMP)})
          return box ? box.innerText || '' : ''
        })()`,
      ).catch(() => '')) || '',
    ).trim()
    if (normText(landed).includes(normText(best.name).slice(0, 2))) break
  }
  const ok = normText(landed).includes(normText(best.name).slice(0, 2))
  if (step) step(`地理位置：${best.name}${best.address ? `（${best.address}）` : ''}${ok ? '' : '（没确认到已选中）'}`)
  return { ok, name: best.name, address: best.address }
}


const DESC_FIND = `[...document.querySelectorAll('[contenteditable=true]')].find((el) => /zone-container|editor-kit/.test(String(el.className)) || el.getAttribute('data-placeholder') === '添加作品简介')`

/** 简介编辑器里已经挂成话题的 chip 文本，例如 ["#示例品牌"]。 */
async function readChips(session) {
  const list = await evaluate(
    session,
    `(() => {
      const el = ${DESC_FIND}
      if (!el) return []
      return [...el.querySelectorAll('[data-mention]')]
        .map((n) => String(n.innerText || '').replace(/\\s+/g, '').trim())
        .filter(Boolean)
    })()`,
  ).catch(() => [])
  return Array.isArray(list) ? list : []
}

/**
 * 封面是必填项：没设封面时点「发布」页面毫无反应（不弹提示，最容易误判成"点了没回执"）。
 * 这里用弹窗里的「AI生成封面」自动生成一版再点「完成」；生成不出来就点第一张推荐帧。
 * @param session - CDP 页面会话。
 * @param step - 动作记录回调，可为空。
 */
async function ensureCover(session, step) {
  const placeholder = `(() => {
    const node = [...document.querySelectorAll('div,span,button')].find((n) => {
      const t = String(n.innerText || '').replace(/\\s+/g, '')
      return t === '选择封面' && n.getBoundingClientRect().height > 0 && !n.closest('.semi-modal')
    })
    if (!node) return null
    node.scrollIntoView({ block: 'center' })
    const r = node.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`
  const rect = await evaluate(session, placeholder).catch(() => null)
  if (!rect || typeof rect.x !== 'number' || rect.y < 0) return { ok: true, needed: false }
  if (step) step('设置封面（必填项）')
  await cdpClick(session, rect.x, rect.y)
  await sleep(2500)

  const clickButton = async (pattern) => {
    const spot = await evaluate(
      session,
      `(() => {
        const btn = [...document.querySelectorAll('.semi-modal button, [role=dialog] button, .semi-modal-footer button')]
          .filter((b) => b.getBoundingClientRect().height > 0 && !/semi-button-disabled/.test(String(b.className)))
          .find((b) => ${pattern}.test(String(b.innerText || '').replace(/\\s+/g, '')))
        if (!btn) return null
        const r = btn.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: String(btn.innerText || '').trim() }
      })()`,
    ).catch(() => null)
    if (!spot) return ''
    await cdpClick(session, spot.x, spot.y)
    return spot.text
  }

  const aiLabel = await clickButton('/AI生成封面|AI 生成封面/')
  if (aiLabel) {
    if (step) step('生成封面：AI 自动选帧')
    // AI 生成要几秒，等「完成」从禁用变为可点，最多 25 秒。
    for (let round = 0; round < 25; round += 1) {
      const done = await clickButton('/^完成$/')
      if (done) {
        if (step) step('封面已确认')
        await sleep(1500)
        return { ok: true, via: 'ai' }
      }
      await sleep(1000)
    }
  }
  // 退路：点弹窗里第一张推荐帧，再点「完成」。
  await evaluate(
    session,
    `(() => {
      const frame = [...document.querySelectorAll('.semi-modal img, [class*=cover] img')].find((n) => n.getBoundingClientRect().height > 20)
      if (!frame) return false
      frame.scrollIntoView({ block: 'center' })
      const r = frame.getBoundingClientRect()
      frame.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
      return true
    })()`,
  ).catch(() => false)
  await sleep(1200)
  const done = await clickButton('/^完成$/')
  if (done) {
    if (step) step('封面已确认（用推荐帧）')
    await sleep(1200)
    return { ok: true, via: 'frame' }
  }
  if (step) step('封面没设成：抖音把它标成必填，点发布不会有反应')
  return { ok: false, via: 'none' }
}

/**
 * 等标签真的挂成话题：平台有时会把刚打进去的 `#话题` 延后几百毫秒～几秒才转成 chip，
 * 所以核对之前要等一等，别把「还没转完」误判成「没挂上」。
 * @param session - CDP 页面会话。
 * @param tags - 期望挂成话题的标签（不带 #）。
 * @param step - 动作记录回调，可为空。
 */
async function waitChips(session, tags, step) {
  const wanted = (Array.isArray(tags) ? tags : []).map((t) => String(t).replace(/^#+/, '').trim()).filter(Boolean)
  if (wanted.length === 0) return []
  let chips = []
  for (let round = 0; round < 24; round += 1) {
    chips = await readChips(session)
    const missing = wanted.filter((tag) => !chips.some((chip) => chip.includes(tag)))
    if (missing.length === 0) return chips
    if (round === 8 && step && missing.length > 0) step(`标签还在转话题中：${missing.map((t) => `#${t}`).join(' ')}`)
    await sleep(500)
  }
  return chips
}

/** 把光标放到简介末尾，返回那个位置的屏幕坐标。 */
async function caretEndRect(session) {
  return evaluate(
    session,
    `(() => {
      const el = ${DESC_FIND}
      if (!el) return null
      el.focus()
      const sel = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
      const rects = [...range.getClientRects()].filter((r) => r.width >= 0 && r.height > 0)
      const last = rects.length > 0 ? rects[rects.length - 1] : el.getBoundingClientRect()
      return { x: Math.round(last.right - 1), y: Math.round(last.top + Math.max(6, last.height / 2)) }
    })()`,
  ).catch(() => null)
}

/**
 * 把一个标签写成真正的抖音话题：
 * 打 #关键词 → 在文字后面点一下鼠标让候选跳出来 → 点第一个候选（带阅读量的那条）。
 * 普通 "#文字" 只是黑字，不会变成浅蓝底的话题。
 */
async function typeTagChip(session, rawTag, step) {
  const tag = String(rawTag || '').replace(/^#+/, '').trim()
  if (!tag) return { ok: true, skipped: true }
  const want = `#${tag}`
  const before = await readChips(session)
  if (before.some((c) => normText(c) === normText(want))) return { ok: true, already: true }

  let at = await caretEndRect(session)
  if (!at) return { ok: false, message: '找不到简介编辑器' }
  await cdpClick(session, at.x, at.y)
  await sleep(200)
  await session.send('Input.insertText', { text: want })
  await sleep(450)

  // 用户强调的那一步：在文字后面再点一下光标，候选列表才会跳出来。
  const tail = await caretEndRect(session)
  if (tail) await cdpClick(session, tail.x, tail.y)

  let opened = false
  for (let i = 0; i < 24; i += 1) {
    opened = (await evaluate(session, `!!document.querySelector('[class*=mention-suggest-item-container]')`).catch(() => false)) === true
    if (opened) break
    await sleep(250)
  }
  if (!opened) {
    if (step) step(`标签「${want}」没弹出候选，暂时只是普通文字`)
    return { ok: false, message: `${want} 的候选没弹出来` }
  }

  // 候选列表其实是一个容器里一列很多行：每行是 [class*=tag-hash-]，名字在 [class*=tag-hash-view-name]、
  // 播放量在 [class*=tag-hash-view-count]。必须按「名字完全等于我们填的标签」挑那一行，
  // 不能按容器或位置点 —— 按坐标点会点到列表中间随便一行（之前 #人工智能 被挂成 #人工智能技术 就是这个原因）。
  const rows = await evaluate(
    session,
    `(() => {
      const out = []
      for (const nameEl of document.querySelectorAll('[class*=mention-suggest] [class*=tag-hash-view-name]')) {
        const row = nameEl.closest('[class*="tag-hash-"]') || nameEl.parentElement
        const r = (row || nameEl).getBoundingClientRect()
        if (!r || r.height <= 0 || r.width <= 0) continue
        out.push({
          name: String(nameEl.innerText || '').replace(/\\s+/g, '').trim(),
          x: Math.round(r.left + Math.min(40, r.width / 2)),
          y: Math.round(r.top + r.height / 2),
          top: Math.round(r.top),
        })
      }
      return out.sort((a, b) => a.top - b.top)
    })()`,
  ).catch(() => [])
  const list = Array.isArray(rows) ? rows.filter((row) => row.name) : []
  const exact = list.find((row) => normText(row.name) === normText(tag))
  if (!exact) {
    const seen = list.map((row) => `#${row.name}`).slice(0, 6)
    if (step) step(`标签「${want}」没有完全同名的话题（候选：${seen.join(' / ') || '无'}），这次按普通文字发出`)
    return { ok: false, noTopic: true, message: `${want} 没有完全同名的话题` }
  }

  // 点候选有时候会「点了但没变成话题」（2026-11-29 的 #视频 就是这样），所以点一次读一次，
  // 不行就重新把光标点到文字后面、让候选再弹出来，再点一次同名行。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await cdpClick(session, exact.x, exact.y)
    await sleep(800)
    const now = await readChips(session)
    const hit = now.find((c) => normText(c) === normText(want))
    if (hit) {
      if (step) step(`标签「${want}」已挂成话题（${hit}）`)
      return { ok: true, chip: hit, message: '' }
    }
    if (attempt === 1) {
      const tail2 = await caretEndRect(session)
      if (tail2) await cdpClick(session, tail2.x, tail2.y)
      await sleep(600)
    }
  }
  if (step) step(`标签「${want}」点了候选但没变成话题`)
  return { ok: false, message: `${want} 没变成话题` }
}

function tagText(tags) {
  return (tags || []).map((t) => `#${String(t).replace(/^#+/, '')}`).join(' ')
}

async function douyinLoginOk(session) {
  const url = await evaluate(session, 'location.href')
  return typeof url === 'string' && !url.includes('/login') && !url.includes('passport')
}

/** Read the upload progress the page is showing, as a short Chinese phrase. */
async function readProgress(session) {
  const text = await evaluate(
    session,
    `(() => {
      const body = document.body.innerText || ''
      const pct = body.match(/(\\d{1,3})\\s*%/)
      if (pct) return '已上传 ' + pct[1] + '%'
      if (/上传中|正在上传|处理中|转码/.test(body)) return '上传/处理中'
      return ''
    })()`,
  ).catch(() => '')
  return typeof text === 'string' ? text : ''
}

/** Format an ISO stamp as the platform's local `yyyy-MM-dd HH:mm` (Asia/Shanghai). */
function localStamp(iso) {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const pick = (type) => (parts.find((part) => part.type === type) || {}).value || ''
  const hour = pick('hour') === '24' ? '00' : pick('hour')
  return `${pick('year')}-${pick('month')}-${pick('day')} ${hour}:${pick('minute')}`
}

/** 旧做法：直接往输入框里打字（这个受控 DatePicker 不认，保留作回退）。 */
async function setScheduleTimeLegacy(session, selector, iso) {
  const value = localStamp(iso)
  if (!value) return { ok: false, message: '这个平台没有可用的发布时间' }

  const readValue = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    return el ? el.value : ''
  })()`

  // 用真实的鼠标事件点开（合成事件唤不醒这个受控 DatePicker），再全选覆盖 + 输入 + 回车确认。
  const focusByMouse = async () => {
    const rect = await evaluate(
      session,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`,
    ).catch(() => null)
    if (!rect || !Number.isFinite(rect.x)) return false
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none', clickCount: 0 })
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 })
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 })
    return true
  }

  const selectAll = async () => {
    for (const modifier of [2, 0]) {
      await session.send('Input.dispatchKeyEvent', {
        type: modifier ? 'keyDown' : 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
        modifiers: modifier,
      })
    }
  }

  const pressEnter = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: type === 'keyDown' ? '\r' : undefined,
      })
    }
  }

  const blurField = async () => {
    await evaluate(session, `document.activeElement && document.activeElement.blur && document.activeElement.blur()`).catch(() => false)
  }

  let landed = ''
  let opened = false
  for (let round = 0; round < 3; round += 1) {
    const focused = await focusByMouse()
    if (!focused) return { ok: false, message: '没找到时间输入框' }
    opened = true
    await sleep(500)
    await selectAll()
    await sleep(120)
    await session.send('Input.insertText', { text: value })
    await sleep(300)
    await pressEnter()
    await sleep(400)
    await blurField()
    await sleep(400)
    landed = String((await evaluate(session, readValue).catch(() => '')) || '')
    if (landed.includes(value)) return { ok: true, value, landed: landed.trim() }
    // 浮层开着时直接再输一次（有些实现第一下只负责打开面板）
    await focusByMouse()
    await sleep(300)
    await selectAll()
    await session.send('Input.insertText', { text: value })
    await sleep(300)
    await pressEnter()
    await sleep(500)
    await blurField()
    await sleep(300)
    landed = String((await evaluate(session, readValue).catch(() => '')) || '')
    if (landed.includes(value)) return { ok: true, value, landed: landed.trim() }
  }
  return { ok: false, value, landed: landed.trim(), opened, message: `时间没写进去（输入框里是「${landed.trim() || '空'}」）` }
}

/**
 * 写定时发布时间的正规做法：先用「点输入框 → 全选 → 直接打字 → Enter」这条快路子
 *（2026-11-29 实测：抖音的时间框 `readOnly:false`，真实鼠标点进去后 `Input.insertText` 能一字不差写进去，
 * 比页面里的 `__vpSetSchedule`（点日期 + 滚轮盘，多次 sleep 会撞上 CDP 30 秒命令超时）稳得多），
 * 失败再退回滚轮盘那条老路。平台会把太近/已过去的时间悄悄改成别的时间，所以核对不一致时必须原样报告。
 */
async function readScheduleInput(session) {
  return evaluate(
    session,
    `(() => {
      const el = [...document.querySelectorAll('input')].find(
        (n) => (n.getAttribute('format') || '') === 'yyyy-MM-dd HH:mm' || (n.placeholder || '') === '日期和时间',
      )
      if (!el) return { ok: false }
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return {
        ok: true,
        value: String(el.value || ''),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      }
    })()`,
  ).catch(() => ({ ok: false }))
}

async function typeScheduleTime(session, stamp) {
  const spot = await readScheduleInput(session)
  if (!spot || !spot.ok || !spot.x) return { ok: false, value: '', message: '时间输入框没出现' }
  await cdpClick(session, spot.x, spot.y)
  await sleep(250)
  // ① 老路：全选 + 直接打字 + 回车。
  await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => null)
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => null)
  await sleep(120)
  await session.send('Input.insertText', { text: stamp }).catch(() => null)
  await sleep(450)
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }).catch(() => null)
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => null)
  await sleep(600)
  let after = await readScheduleInput(session)
  if (after && after.ok && String(after.value || '').trim() === stamp) return { ok: true, via: 'typing', value: String(after.value || '') }

  // ② 逐字符按键：某些版本 insertText 会被忽略，但真实按键事件会进 React 状态。
  await cdpClick(session, spot.x, spot.y)
  await sleep(200)
  await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => null)
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => null)
  for (const ch of stamp) {
    await session.send('Input.dispatchKeyEvent', { type: 'char', text: ch, key: ch }).catch(() => null)
    await sleep(35)
  }
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }).catch(() => null)
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => null)
  await sleep(600)
  after = await readScheduleInput(session)
  if (after && after.ok && String(after.value || '').trim() === stamp) return { ok: true, via: 'keys', value: String(after.value || '') }

  // ③ 直接写值（绕过受控组件）：用原生 setter 再补 input/change/blur，兼容 React 18。
  const wrote = await evaluate(
    session,
    `(() => {
      const el = [...document.querySelectorAll('input')].find(
        (n) => (n.getAttribute('format') || '') === 'yyyy-MM-dd HH:mm' || (n.placeholder || '') === '日期和时间',
      )
      if (!el) return false
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      el.focus()
      setter.call(el, ${JSON.stringify(stamp)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      el.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
      return true
    })()`,
  ).catch(() => false)
  await sleep(700)
  after = await readScheduleInput(session)
  if (after && after.ok && String(after.value || '').trim() === stamp) {
    return { ok: true, via: 'setter', value: String(after.value || '') }
  }
  return {
    ok: false,
    value: String((after && after.value) || ''),
    message: wrote ? '输入框点了、值也写了，但页面又改回去了' : '时间输入框没找到（页面可能还没渲染完）',
  }
}

async function setScheduleTime(session, selector, iso) {
  const value = localStamp(iso)
  if (!value) return { ok: false, message: '这个平台没有可用的发布时间' }
  for (let round = 0; round < 3; round += 1) {
    const typed = await typeScheduleTime(session, value)
    if (typed.ok) return { ok: true, value, landed: typed.value, via: 'typing' }
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => null)
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => null)
    await sleep(400)
  }
  const legacy = await setScheduleTimeLegacy(session, selector, iso)
  if (legacy && legacy.ok) return { ...legacy, value, landed: String(legacy.landed || legacy.value || ''), via: 'wheel' }
  const last = await readScheduleInput(session)
  const landed = String((legacy && (legacy.landed || legacy.value)) || (last && last.value) || '')
  const hint = landed && landed !== value ? `（页面上是「${landed}」，可能因为太靠近现在被平台改了）` : ''
  return { ok: false, value, landed, message: `时间没写进去${hint}` }
}

/**
 * 抖音「定时发布」这一步：点单选、等时间输入框出现（带默认值）、再写时间，失败就整轮重来。
 * 2026-11-29 的失败现场是「切到定时发布后时间框还是空的」——点完单选立刻去填，框还没渲染出来。
 */
async function applyDouyinSchedule(session, iso, step) {
  const value = localStamp(iso)
  if (!value) return { ok: false, message: '这条没有抖音发布时间' }
  const esc = async () => {
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => null)
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => null)
    await sleep(200)
  }
  const readState = () =>
    evaluate(
      session,
      `(() => {
        const labels = [...document.querySelectorAll('label')].filter((el) => /定时发布|立即发布/.test(String(el.innerText || '')))
        const timed = labels.find((el) => /定时发布/.test(String(el.innerText || '')))
        if (!timed) return { found: false }
        // 抖音用 <input type="checkbox"> 做单选外观，真正选中状态在 label[data-checked] 上。
        const input0 = timed.querySelector('input')
        const marked = String(timed.getAttribute('data-checked') || '').toLowerCase() === 'true'
        const checked = marked || Boolean(input0 && input0.checked)
        timed.scrollIntoView({ block: 'center' })
        const r = timed.getBoundingClientRect()
        const input = [...document.querySelectorAll('input')].find(
          (el) => (el.getAttribute('format') || '') === 'yyyy-MM-dd HH:mm' || (el.placeholder || '') === '日期和时间',
        )
        if (input) input.scrollIntoView({ block: 'center' })
        const rect = input ? input.getBoundingClientRect() : null
        return {
          found: true,
          checked,
          marked,
          x: Math.round(r.left + Math.min(r.width / 2, 60)),
          y: Math.round(r.top + r.height / 2),
          hasInput: Boolean(input),
          inputValue: input ? String(input.value || '') : '',
          inputX: rect ? Math.round(rect.left + Math.min(rect.width / 2, 120)) : 0,
          inputY: rect ? Math.round(rect.top + rect.height / 2) : 0,
        }
      })()`,
    ).catch(() => null)

  const deadline = Date.now() + 120000
  let last = { ok: false, value: '', landed: '', message: '还没开始设时间' }
  let announced = false
  for (let attempt = 1; attempt <= 4 && Date.now() < deadline; attempt += 1) {
    let state = await readState()
    if (!state || !state.found) {
      last = { ok: false, message: '页面上没找到「定时发布」这一项', value: '', landed: '' }
      await sleep(700)
      continue
    }
    if (!announced) {
      step('滚到页面下方，切到定时发布')
      announced = true
    }
    // 单选没选中就用真实鼠标点它（JS label.click() 在这个 React 页面上经常不生效）
    for (let tries = 0; tries < 3 && state && !state.checked; tries += 1) {
      await cdpClick(session, state.x, state.y)
      await sleep(900)
      state = await readState()
      if (state && state.checked) break
      await sleep(500)
      state = await readState()
    }
    if (!state || !state.checked) {
      last = { ok: false, message: '「定时发布」没点中（单选一直是未选中）', value: '', landed: '' }
      await sleep(600)
      continue
    }
    // 时间框出现就够了：有些版本切过去框是空的（默认值还没写），空着也要进去写。
    const ready = await waitFor(session, `(() => {
      const input = [...document.querySelectorAll('input')].find(
        (el) => (el.getAttribute('format') || '') === 'yyyy-MM-dd HH:mm' || (el.placeholder || '') === '日期和时间',
      )
      return Boolean(input)
    })()`, 12000)
    if (!ready) {
      last = { ok: false, message: '切到定时发布后时间框没出现', value: '', landed: '' }
      await sleep(800)
      continue
    }
    const result = await setScheduleTime(session, 'input[placeholder="日期和时间"]', iso)
    last = result
    if (result.ok) {
      if (attempt > 1) step(`定时时间第 ${attempt} 次尝试才填上`)
      return result
    }
    if (attempt < 4) step(`定时时间没填好（${result.message || '未知'}），关掉面板再试一次`)
    await esc()
    await sleep(700)
  }
  return last
}

/** 联调用：在当前已打开的发布页上只改定时时间，不碰别的。 */
export async function setScheduleOnly({ port, iso }) {
  const { session } = await page(port, DOUYIN_UPLOAD, 'creator.douyin.com')
  await prepare(session)
  return setScheduleTime(session, 'input[placeholder="日期和时间"]', iso)
}

/** 联调用：在当前抖音发布页上走「切定时发布 + 写时间」这一整段（含重试），只动这一块。 */
export async function applyScheduleOnly({ port, iso, steps = [] }) {
  const step = (text) => steps.push(text)
  const { session } = await page(port, DOUYIN_UPLOAD, 'creator.douyin.com')
  await prepare(session)
  const result = await applyDouyinSchedule(session, iso, step)
  const form = await evaluate(session, 'window.__vpReadForm("x","x","x","x")').catch(() => null)
  return { ok: Boolean(result && result.ok), value: (form && form.time) || '', target: localStamp(iso), setter: result, steps }
}

/**
 * 纠正已存在的定时发表时间：在打开的发表页（含「修改并重新发表」进来的编辑态）上
 * 把「发表时间」改成目标时间，并逐字读回比对。
 */
export async function fixChannelsSchedule({ port, iso, steps = [] }) {
  const step = (text) => steps.push(text)
  const stamp = localStamp(iso)
  const { session } = await page(port, CHANNELS_CREATE, 'channels.weixin.qq.com')
  await prepare(session)
  const before = await evaluate(session, 'window.__vpChReadForm()').catch(() => null)
  if (before && String(before.time || '').trim() === stamp) {
    step(`发表时间已经是 ${stamp}，不用改`)
    return { ok: true, unchanged: true, value: before.time, target: stamp, steps }
  }
  const timed = await evaluate(
    session,
    `(() => {
      const r = window.__vpChAll('input[type=radio]').filter(window.__vpChVisible)
      const pick = r.find((el) => /定时/.test(String((el.closest('label') || {}).textContent || '')) && !/不定时/.test(String((el.closest('label') || {}).textContent || '')))
      if (!pick) return { ok: false }
      if (!pick.checked) pick.click()
      return { ok: true, checked: Boolean(pick.checked) }
    })()`,
  ).catch(() => null)
  if (timed && timed.ok) step('定时发表已选中')
  const result = await setChannelsTime(session, iso, step)
  const after = await evaluate(session, 'window.__vpChReadForm()').catch(() => null)
  const got = String((after && after.time) || '').trim()
  return { ok: got === stamp, value: got, target: stamp, setter: result, steps }
}

/** 联调用：在当前发布页上只测地理位置选择。 */
export async function pickLocationOnly({ port, keyword }) {
  const { session } = await page(port, DOUYIN_UPLOAD, 'creator.douyin.com')
  await prepare(session)
  const steps = []
  const result = await pickLocation(session, keyword, (text) => steps.push(text))
  return { ...result, steps }
}

/** 联调用：在当前已打开的小红书发布页上只跑「添加地点 → 取第一个候选」，不碰其它字段。 */
export async function xhsLocationOnly({ port, keyword, steps = [] }) {
  const { session } = await page(port, XHS_PUBLISH, 'creator.xiaohongshu.com')
  await prepare(session)
  const result = await xhsSetLocation(session, keyword, (text) => steps.push(text))
  return { ...result, steps }
}

/**
 * 从任意创作中心页面进到"能选文件的发布页"：没有文件框就点左上角「作品发布」。
 * 单独导出，方便联调与以后复用。
 */
export async function openPublishEntry({ port, url = DOUYIN_UPLOAD, steps = [] }) {
  const step = (text) => steps.push(text)
  const { session } = await page(port, url, 'creator.douyin.com')
  await goto(session, url)
  await prepare(session)
  if (!(await douyinLoginOk(session))) return { ok: false, needsLogin: true, steps }
  const entry = await ensureEntry(session, step)
  const landed = await evaluate(session, 'location.href').catch(() => '')
  return { ok: entry.ok, via: entry.via, url: landed, steps }
}

/** 尽量读出当前登录的抖音账号（名字和抖音号），读不到就返回空串。 */
async function readDouyinAccount(session) {
  const info = await evaluate(
    session,
    `(() => {
      const text = String(document.body.innerText || '')
      const idMatch = text.match(/抖音号[：:]\\s*(\\d{5,})/)
      const nameMatch = text.match(/@([^\\s@]{2,24})/)
      return { id: idMatch ? idMatch[1] : '', name: nameMatch ? nameMatch[1] : '' }
    })()`,
  ).catch(() => null)
  return info && typeof info === 'object' ? info : { id: '', name: '' }
}

/** 账号和设置里登记的对不上就不许发（发到别人号上收不回来）。 */
function accountMatches(expect, actual) {
  const want = String(expect || '').trim()
  if (!want) return { ok: true, skipped: true }
  const gotName = String(actual.name || '').trim()
  const gotId = String(actual.id || '').trim()
  if (!gotName && !gotId) return { ok: true, unknown: true }
  const hit = gotName === want || gotId === want || gotName.includes(want) || want.includes(gotName)
  return { ok: hit, actual: `${gotName}${gotId ? `（${gotId}）` : ''}` }
}

/**
 * 清空简介编辑器：重填时必须先清，否则新标签会接在旧 chip 里，候选浮层不肯出来。
 * @param session - CDP 页面会话。
 */
async function clearEditor(session) {
  const rect = await evaluate(
    session,
    `(() => {
      const el = ${DESC_FIND}
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + Math.min(60, r.width / 2)), y: Math.round(r.top + 18) }
    })()`,
  ).catch(() => null)
  if (!rect || typeof rect.x !== 'number') return false
  await cdpClick(session, rect.x, rect.y)
  await sleep(150)
  const key = (type, keyName, code, vk, modifiers = 0) =>
    session.send('Input.dispatchKeyEvent', {
      type,
      modifiers,
      key: keyName,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    })
  await key('keyDown', 'a', 'KeyA', 65, 2)
  await key('keyUp', 'a', 'KeyA', 65, 2)
  await sleep(120)
  await key('keyDown', 'Backspace', 'Backspace', 8)
  await key('keyUp', 'Backspace', 'Backspace', 8)
  await sleep(300)
  return true
}

/**
 * 把标题、简介、话题、合集、地理位置、发布方式和定时时间一次填满。
 * 平台在上传完成后有时会把表单刷回初始状态，所以上传结束后还会再调一次做修复。
 * @param session - CDP 页面会话。
 * @param item - 要发布的条目。
 * @param mode - publish 立即发布 / schedule 定时发布。
 * @param step - 动作记录回调。
 * @param options - `{ resetEditor: true }` 表示先清空简介编辑器再重填（修复时用）。
 * @returns 填表结果，定时模式下带回页面上的时间文本。
 */
async function fillDouyinForm(session, item, mode, step, options = {}) {
  if (options.resetEditor) {
    const cleared = await clearEditor(session)
    if (cleared) step('清空旧简介，重新填一遍')
  }
  const title = String(item.title || '').trim()
  if (title) await evaluate(session, `window.__vpSetText(${JSON.stringify(TITLE_SEL)}, ${JSON.stringify(title)})`)
  await sleep(400)
  const desc = String(item.description || '').trim()
  if (desc) await evaluate(session, `window.__vpTypeInto(${JSON.stringify(DESC_SEL)}, ${JSON.stringify(desc)})`)
  await sleep(500)
  // 标签要一条一条挂成「话题 chip」，直接拼 "#文字" 在抖音只是黑字，不算话题。
  const tagList = (Array.isArray(item.tags) ? item.tags : [])
    .map((t) => String(t).replace(/^#+/, '').trim())
    .filter(Boolean)
    .slice(0, 5)
  for (let i = 0; i < tagList.length; i += 1) {
    await typeTagChip(session, tagList[i], step)
    await sleep(400)
  }
  await waitChips(session, tagList, step)
  if (item.collection) {
    globalThis.__vpCollectionMissing = false
    try {
    step(`选合集：${item.collection}`)
    await click(session, COLLECTION_SEL)
    await sleep(700)
    // 用户要求：合集按「部分字」对得上就选那一个（合集名常常带前缀/后缀）。
    const picked = await evaluate(
      session,
      `(() => {
        const want = ${JSON.stringify(String(item.collection))}
        const bare = want.replace(/^#+/, '').replace(/[\\s\\[\\]()（）]/g, '')
        const options = [...document.querySelectorAll('.semi-select-option, .semi-select-option-list li, [role=option]')]
          .filter((el) => el.getBoundingClientRect().height > 0)
          .map((el) => ({ el, text: String(el.innerText || '').replace(/\\s+/g, '').trim() }))
          .filter((row) => row.text)
        const score = (text) => {
          if (!text) return 0
          if (text === bare) return 100
          if (text.includes(bare)) return 90
          if (bare.includes(text)) return 80
          // 部分字命中：取最长公共片段，两个汉字就行
          let best = 0
          for (let i = 0; i < bare.length; i += 1) {
            for (let j = i + 2; j <= bare.length; j += 1) {
              const piece = bare.slice(i, j)
              if (text.includes(piece)) best = Math.max(best, piece.length)
            }
          }
          return best >= 2 ? 60 : 0
        }
        let best = null
        let bestScore = 0
        for (const row of options) {
          const s = score(row.text)
          if (s > bestScore) { bestScore = s; best = row }
        }
        if (!best) return 'none'
        best.el.scrollIntoView({ block: 'nearest' })
        const r = best.el.getBoundingClientRect()
        return { ok: true, text: best.text, score: bestScore, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`,
    )
    if (picked && picked !== 'none' && picked.x) {
      await cdpClick(session, picked.x, picked.y)
      await sleep(700)
      step(`合集选中：${picked.text}（匹配度 ${picked.score}）`)
    } else {
      const names = await evaluate(
        session,
        `(() => [...document.querySelectorAll('.semi-select-option')]
          .filter((el) => el.getBoundingClientRect().height > 0)
          .map((el) => String(el.innerText || '').replace(/\\s+/g, '').trim())
          .filter((t) => t && t !== '不选择合集')
          .slice(0, 8))()`,
      ).catch(() => [])
      step(
        `合集「${item.collection}」没找到对得上的选项，这次按不带合集发出${Array.isArray(names) && names.length > 0 ? `（平台现有：${names.join(' / ')}）` : ''}`,
      )
      // 让核对知道「这个合集平台里没有」，按可不带合集处理，不再拦发布。
    globalThis.__vpCollectionMissing = true
    }
  } catch (error) {
    // 用户要求（m08178）：合集这一块无论怎么失败都不能挡住发布，记一条就继续往下走。
    globalThis.__vpCollectionMissing = true
    step(`合集没设成（${error && error.message ? error.message : '页面没响应'}），按不带合集继续下一步`)
    }
  }
  await sleep(1200)
  if (item.location) {
    step(`搜地理位置：${item.location}`)
    await pickLocation(session, item.location, step).catch((error) => step(`地理位置没设成（${error && error.message ? error.message : '页面没响应'}），继续下一步`))
  }
  await sleep(400)
  let scheduledValue = ''
  if (mode === 'schedule') {
    // 发布设置区在长表单最下面：先滚下去再切「定时发布」，不滚就点不到（用户 2026-11-22 指出）。
    const timeResult = await applyDouyinSchedule(session, item.douyinAt || item.dueAt, step)
    scheduledValue = timeResult.value || ''
    if (!timeResult.ok) {
      const asked = Date.parse(item.douyinAt || item.dueAt || '')
      const past = Number.isFinite(asked) && asked <= Date.now()
      const why = past
        ? `这条的抖音发布时间已经过去了（${localStamp(item.douyinAt || item.dueAt)}），平台最小只能排到 ${timeResult.landed || '稍后'}`
        : `定时时间没填进去（页面上是「${timeResult.landed || '空'}」）`
      step(why)
      return {
        ok: false,
        mode: 'schedule',
        message: `${why}，所以没有提交；表单留在窗口里。${past ? '把时间改成未来再点一次即可。' : ''}`,
        url: await evaluate(session, 'location.href'),
        screenshot: await shot(session),
      }
    }
    step(`定时时间填成 ${timeResult.value}`)
    await sleep(800)
  }
  return { ok: true, scheduledValue }
}

const MANAGE_LIST = {
  douyin: 'https://creator.douyin.com/creator-micro/content/manage',
  shipinhao: 'https://channels.weixin.qq.com/platform/post/list',
  xiaohongshu: 'https://creator.xiaohongshu.com/new/note-manager',
}

// 刚点完「发布」的那个页面经常在转圈（提交请求在等服务器），此时这个页面里的
// evaluate 会一直挂住。核对就另开一个标签页去内容管理，旧页面原样留着（用户要求不删页面）。
export async function verifyOnPlatformInNewTab(port, platform, item, step) {
  const target = MANAGE_LIST[platform]
  if (!target) return { ok: false, found: false, message: '没有可核对的后台地址' }
  const tab = await openTarget(port, target).catch(() => null)
  if (!tab || !tab.webSocketDebuggerUrl) {
    if (step) step('核对时新标签页没打开，跳过这次后台核对')
    return { ok: false, found: false, message: '新标签页没打开' }
  }
  const session = rpc(tab.webSocketDebuggerUrl)
  await session.ready.catch(() => null)
  try {
    const result = await verifyOnPlatform(session, platform, item, step)
    return result
  } finally {
    session.close()
    await httpJson(port, `/json/close/${tab.id}`).catch(() => null)
  }
}

// 发布完成后的「回后台确认」：打开内容管理页、强刷一次，看这条是不是真的进了
// 「定时发布中 / 将于…发表 / 审核中」。用户要求（m07283）：发完必须回列表核对；
// 页面一律不关、不删（还在上传的页面继续留着）。
export async function verifyOnPlatform(session, platform, item, step) {
  const target = MANAGE_LIST[platform]
  const titleKey = normText(String(item.title || '')).slice(0, 8)
  if (!target || !titleKey) return { ok: false, found: false, message: '没有可核对的后台地址或标题太短' }
  await goto(session, target).catch(() => {})
  await prepare(session)
  await sleep(2500)
  await session.send('Page.reload', { ignoreCache: true }).catch(() => {})
  await sleep(4000)
  const readText = async () =>
    evaluate(
      session,
      `(() => {
      const app = document.querySelector('wujie-app')
      const root = app && app.shadowRoot
      const body = (root && root.querySelector('body')) || root
      const fromShadow = body ? String(body.textContent || '') : ''
      const fromDoc = String((document.body && document.body.innerText) || '')
      return (fromShadow.length > fromDoc.length ? fromShadow : fromDoc) || fromShadow || fromDoc
    })()`,
    ).catch(() => '')
  let flat = normText(await readText())
  // 列表是懒加载的：先往下翻几屏再找（用户要求 m07283：刷新页面确认任务是否进了定时发布中）。
  for (let attempt = 0; attempt < 4 && flat.indexOf(titleKey) < 0; attempt += 1) {
    await evaluate(session, `window.scrollTo(0, (window.innerHeight || 900) * ${attempt + 1}); 1`).catch(() => null)
    await sleep(1800)
    flat = normText(await readText())
  }
  const hit = flat.indexOf(titleKey)
  const found = hit >= 0
  const around = found ? flat.slice(Math.max(0, hit - 40), hit + 260) : ''
  const scheduled = found && /定时发布中|将于|待发表|审核中|定时发布|已发表|已发布/.test(around)
  if (step) {
    if (!found) step('回后台没找到这条（可能还在审核队列，晚点再看）')
    else if (scheduled) step(`回后台确认：找到了，状态「${(around.match(/定时发布中|将于[^，。]{0,20}|待发表|审核中|定时发布|已发表|已发布/) || ['已提交'])[0]}」`)
    else step('回后台找到了这条，但没读出定时状态')
  }
  return { ok: found && scheduled, found, scheduled, text: flat.slice(0, 400) }
}

export async function publishDouyin({ port, item, mode, steps, stopBeforeClick = false, expectAccount = '', watch: watchOptions = {} }) {
  const step = (text) => steps && steps.push(text)
  const closed = await closeSiteTabs(port, 'creator.douyin.com').catch(() => 0)
  if (closed > 0) step(`先关掉 ${closed} 个上轮残留的抖音标签页`)
  const { session } = await page(port, DOUYIN_UPLOAD, 'creator.douyin.com')
  await prepare(session)
  step('打开抖音创作中心')
  await goto(session, DOUYIN_UPLOAD)
  await prepare(session)
  if (!(await douyinLoginOk(session))) {
    return { ok: false, needsLogin: true, message: '抖音没登录：请在这个窗口里登录抖音创作者中心，然后再点一次。' }
  }
  let hasInput = await waitFor(session, `document.querySelectorAll('input[type=file]').length > 0`, 20000)
  if (!hasInput) {
    // 只出现导航、没有文件框时，按用户的规矩点左上角「作品发布」把发布页打开。
    const entry = await ensureEntry(session, step)
    hasInput = entry.ok
  }
  if (!hasInput) {
    // 页面首屏有时先渲染首页、上传区稍后才出来；重进一次再等，别急着判失败。
    step('上传区还没出来，重进一次上传页')
    await goto(session, DOUYIN_UPLOAD)
    await prepare(session)
    hasInput = await waitFor(session, `document.querySelectorAll('input[type=file]').length > 0`, 25000)
    if (!hasInput) hasInput = (await ensureEntry(session, step)).ok
  }
  if (!hasInput) return { ok: false, message: '抖音上传页没出现文件框，左上角「作品发布」也没能打开发布页（页面结构可能变了）' }
  step('把视频文件送进上传框')
  await setFiles(session, 'input[type=file]', [item.mediaPath])
  const onPost = await waitFor(session, `location.href.includes('/content/post/video')`, 60000)
  if (!onPost) return { ok: false, message: '文件选了，但抖音没有跳到发布表单（可能是文件格式不支持）' }
  step('等表单出现')
  const titleReady = await waitFor(session, `!!document.querySelector(${JSON.stringify(TITLE_SEL)})`, 30000)
  if (!titleReady) return { ok: false, message: '抖音发布表单没出现标题输入框' }
  step('填标题、简介、话题')
  const account = await readDouyinAccount(session)
  const guard = accountMatches(expectAccount, account)
  if (!guard.ok) {
    return {
      ok: false,
      mode,
      message: `当前登录的抖音是「${guard.actual}」，和设置里登记的「${expectAccount}」不一致，这次没有发（先确认账号再改设置）。`,
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  if (expectAccount && guard.unknown) step('页面没读到账号名，账号核对跳过')
  const filled = await fillDouyinForm(session, item, mode, step)
  if (!filled.ok) {
    return { ok: false, mode, message: filled.message, url: filled.url, screenshot: filled.screenshot }
  }
  let scheduledValue = filled.scheduledValue || ''
  step('等发布按钮可点')
  const deadline = Date.now() + 900000
  let ready = null
  let lastProgress = ''
  let lastReport = 0
  while (Date.now() < deadline) {
    const info = await evaluate(session, 'window.__vpFindPublish()').catch(() => null)
    if (info && info.found && info.enabled) {
      ready = info
      break
    }
    const progress = await readProgress(session)
    if (progress && progress !== lastProgress && Date.now() - lastReport > 5000) {
      step(`上传进度：${progress}`)
      lastProgress = progress
      lastReport = Date.now()
    }
    await sleep(1500)
  }
  if (!ready) {
    return { ok: false, mode, message: '等了 15 分钟，发布按钮一直是灰的（视频还在上传或转码），这次没点发布' }
  }
  step(`发布按钮可点了（「${ready.text}」，屏内 y=${ready.top}，候选 ${ready.count} 个）`)

  // 用户在 2026-11-22 明确要求：先核对全部信息 → 等素材真正传完 → 直接点发布，不再等人工确认。
  // 所以这里先核对，核对不过就停（绝不点发布）；核对通过后再盯上传进度，传完立刻发。
  await sleep(1200)
  let verify = await verifyDouyin(session, item, mode, step)
  if (!verify.ok) {
    // 自动修一次：不通过就按原内容重填，再核；两次都不过才停手（绝不点发布）。
    step(`发布前核对没通过（${verify.failed.join('、')}），按原内容重填一遍`)
    const refilled = await fillDouyinForm(session, item, mode, step, { resetEditor: true })
    if (refilled.ok) {
      scheduledValue = refilled.scheduledValue || scheduledValue
      await sleep(1200)
      verify = await verifyDouyin(session, item, mode, step)
    }
  }
  if (!verify.ok) {
    return {
      ok: false,
      mode,
      message: `发布前核对没通过（${verify.failed.join('、')}），所以**没有点发布**；表单停在窗口里。`,
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }

  // 抖音允许「边上传边发布」：不用等转码 100%，点发布后右下角会出现「正在发布」的进度，
  // 这时候绝不能刷新页面，等它自己跑完就行。所以这里只等很短的一段，等不到也照样往下走。
  step('不等上传转码 100%，按抖音规则直接往下走（点发布后右下角会有「正在发布」进度）')
  const watch = createWatch(session, step, {
    platform: 'douyin',
    intervalMs: watchOptions && watchOptions.intervalMs,
    mediaPath: item.mediaPath,
  })
  const uploadBy = Date.now() + 45000
  let quiet = 0
  let lastNote = ''
  let lastWatchAt = 0
  while (Date.now() < uploadBy) {
    // 只认「进度文字」：页面上的「重新上传」是上传完成后的常驻按钮，不能算还在传。
    const busy = await evaluate(
      session,
      `/已上传\\s*\\d+%|上传中|正在上传|处理中|转码中|上传失败/.test(document.body.innerText || '')`,
    ).catch(() => true)
    const progress = await readProgress(session)
    if (progress && progress !== lastNote) {
      step(`上传进度：${progress}`)
      lastNote = progress
    }
    if (busy === false) {
      quiet += 1
      if (quiet >= 3) break
    } else {
      quiet = 0
    }
    if (Date.now() - lastWatchAt >= (watchOptions && watchOptions.intervalMs ? Math.max(3000, watchOptions.intervalMs) : 10000)) {
      lastWatchAt = Date.now()
      await watch.poll()
    }
    await sleep(2000)
  }
  if (quiet >= 3) step('视频上传完成（页面上的上传进度已经消失）')
  else step(`上传还在跑（${lastNote || '进度还没出来'}），按抖音规则先点发布，发布时它会继续传`)

  // 抖音现在把「封面」标成必填：不设封面点发布是没反应的（页面不动、也没有提示）。
  // 这里自动用「AI生成封面」生成一版并确认，省掉一次人工介入。
  await ensureCover(session, step)

  // 传完之后再核一遍：上传完成时抖音有时会把表单刷回初始状态，这时不是停手等人，
  // 而是按原内容自动重填一遍再核（用户要求：核对完直接发，不需要人盯着）。
  let after = await verifyDouyin(session, item, mode, step)
  if (!after.ok) {
    step(`上传完成后表单变了（${after.failed.join('、')}），按原内容重填一遍`)
    const refilled = await fillDouyinForm(session, item, mode, step, { resetEditor: true })
    if (!refilled.ok) {
      return {
        ok: false,
        mode,
        message: `上传完成后重填失败：${refilled.message || '没填进去'}，所以没有点发布。`,
        url: await evaluate(session, 'location.href'),
        screenshot: await shot(session),
      }
    }
    scheduledValue = refilled.scheduledValue || scheduledValue
    await sleep(1200)
    after = await verifyDouyin(session, item, mode, step)
  }
  if (!after.ok) {
    return {
      ok: false,
      mode,
      message: `上传完成后核对还是不对（${after.failed.join('、')}），所以没有点发布；请在窗口里看一眼。`,
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  if (stopBeforeClick) {
    step('试填并核对模式：已经走到「该点发布了」，按核对要求没有点')
    return {
      ok: true,
      mode,
      stopped: true,
      message: '抖音发布前核对全过、素材已传完，已停在点「发布」之前（试填并核对，没有提交）。',
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  step('核对 100% 对上，点发布')
  // 三平台统一看门狗：可点才点、没回执就再点，直到平台给回执或超时。
  const settle = await clickPublishUntilDone(session, 'douyin', step, {
    clickLabel: '发布',
    intervalMs: Number(watchOptions && watchOptions.intervalMs) > 0 ? Number(watchOptions.intervalMs) : 10_000,
    // 抖音点完发布会一直转圈（提交请求在等服务器），这时页面里的 JS 读不到任何东西。
    // 用户口径（m09325）：不解析页面，直接去内容管理核对。所以点完 2 分钟没跳页也当已提交。
    assumeSubmittedMs: 120_000,
    beforeClick: async () => {
      await ensureCover(session, step)
    },
  })
  const ok = Boolean(settle && settle.ok)
  // 用户口径（m09325 / m10014 以来多次）：点完「发布」不再解析发布页、不刷新、不等右下角进度，
  // 直接去内容管理核对是否进了定时发布。旧代码在这里串 waitPublishQueueDone，页面提交时 JS 一卡
  // evaluate 就挂住（5 分钟无新动作被看门狗判卡住，其实平台已提交）。
  if (ok) step('不看发布页进度，直接去内容管理核对')
  const toast = (settle && settle.toast) || ''
  if (ok && !stopBeforeClick) {
    // 发布页还在转圈时，在同一个页面里读列表必然挂住 → 另开标签页去内容管理核对。
    // 但整台浏览器都在转圈时新标签页也可能打不开，所以核对最多等 90 秒，超时就先记「已提交、待核对」。
    const verified = await Promise.race([
      verifyOnPlatformInNewTab(port, 'douyin', item, step).catch(() => ({ ok: false })),
      sleep(90_000).then(() => ({ ok: false, timedOut: true })),
    ])
    if (!verified.ok) {
      step(verified.timedOut ? '后台核对 90 秒没返回（浏览器还在转圈），先按已提交记，稍后回内容管理再看一眼' : '抖音后台还没看到这条的定时状态，稍后再刷新看一下')
    }
  }
  let url = (settle && settle.signal && settle.signal.url) || ''
  if (!url) {
    url = await Promise.race([
      evaluate(session, 'location.href').catch(() => ''),
      sleep(8000).then(() => ''),
    ]) || '未知（页面转圈，没读到地址）'
  }
  const doneText = mode === 'schedule' ? `抖音定时发布已提交（时间 ${scheduledValue || '见页面'}）` : '抖音已发布成功'
  const failText = settle && settle.message ? settle.message : '点了「发布」，但没读到抖音回执'
  return {
    ok,
    mode,
    message: ok ? `${doneText}${toast ? `（${toast}）` : ''}` : failText,
    url,
    screenshot: await shot(session),
  }
}

async function chDescInfo(session) {
  return evaluate(session, `(() => {
    const node = window.__vpChAll('.input-editor, [contenteditable]').filter((el) => el.getAttribute('contenteditable') !== 'false').find((el) => window.__vpChVisible(el))
    if (!node) return null
    return { spot: window.__vpChRect(node), text: String(node.innerText || '') }
  })()`).catch(() => null)
}

// 视频号的描述框是微前端里的 contenteditable，点不准就完全不收字，所以每次都要读回来确认。
// 视频号页面会残留整屏 .mask（原创权益弹窗、popover 没收干净），所有 CDP 真实点击都会被它吃掉。
// 每次要动表单前先清一遍：Escape → 点弹窗里的 取消/关闭 → 最后才点遮罩本身。
async function dismissChannelsOverlays(session, step) {
  for (let round = 0; round < 3; round += 1) {
    const blocking = await evaluate(session, 'window.__vpChBlockingMask ? window.__vpChBlockingMask() : false').catch(() => false)
    if (!blocking) return { ok: true, rounds: round }
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    }
    await sleep(300)
    const outcome = await evaluate(session, 'window.__vpChDismiss ? window.__vpChDismiss() : null').catch(() => null)
    if (outcome && Array.isArray(outcome.actions) && outcome.actions.length > 0 && step) step(`先收掉挡住的浮层（${outcome.actions.join('、')}）`)
    await sleep(600)
  }
  const left = await evaluate(session, 'window.__vpChBlockingMask ? window.__vpChBlockingMask() : false').catch(() => false)
  if (left && step) step('页面上还有一层挡点击的遮罩，可能点不动，先继续试')
  return { ok: !left, left }
}

/**
 * 三个平台共用的「点到发布成功为止」看门狗（用户 2026-11-25 要求统一）。
 * 每 intervalMs（默认 10 秒）复查一次：先读回执，没结果就清障、读按钮状态；
 * 按钮不可点就等下一轮（不空点），可点就点一次，6 秒后再读回执，没回执继续点。
 * 上限 maxMinutes（默认 40 分钟）/ maxClicks（默认 30 次）。
 */
const PUBLISH_IO = {
  douyin: {
    label: '抖音',
    probe: 'window.__vpFindPublish()',
    click: 'window.__vpClickPublish()',
    signal: 'window.__vpPublishSignal()',
    shape: (p) => ({
      found: Boolean(p && p.found),
      disabled: !(p && p.enabled),
      uploading: false,
      percent: null,
      inView: Boolean(p && p.inView),
      top: Number((p && p.top) || 0),
    }),
    done: (s) => Boolean(s && (s.done || s.managed)),
    failed: (s) => Boolean(s && s.failed && !s.done),
    toast: (s) => String((s && (s.toast || s.modalText)) || ''),
    confirm: 'window.__vpClickModalConfirm()',
  },
  shipinhao: {
    label: '视频号',
    probe: 'window.__vpChPublishProbe()',
    click: 'window.__vpChClickPublish()',
    signal: 'window.__vpChSignal()',
    shape: (p) => ({
      found: Boolean(p && p.found),
      disabled: !p || Boolean(p.disabled),
      uploading: Boolean(p && p.uploading),
      percent: p && typeof p.percent === 'number' ? p.percent : null,
      inView: Boolean(p && p.inView),
      top: Number((p && p.top) || 0),
    }),
    done: (s) => Boolean(s && s.done && !s.failed),
    failed: (s) => Boolean(s && s.failed),
    toast: (s) => String((s && s.toast) || ''),
  },
  xiaohongshu: {
    label: '小红书',
    // 小红书三个探针常量定义在文件后半段，用 getter 延迟取，避免模块初始化时踩 TDZ。
    get probe() {
      return XHS_PUBLISH_PROBE
    },
    get click() {
      return XHS_CLICK_PUBLISH
    },
    get signal() {
      return XHS_SIGNAL
    },
    shape: (p) => ({
      found: Boolean(p && p.found),
      disabled: !p || Boolean(p.disabled),
      uploading: Boolean(p && p.uploading),
      percent: p && typeof p.percent === 'number' ? p.percent : null,
      inView: Boolean(p && p.inView),
      top: Number((p && p.top) || 0),
    }),
    done: (s) => Boolean(s && s.done && !s.failed),
    failed: (s) => Boolean(s && s.failed),
    toast: (s) => String((s && s.toast) || ''),
  },
}

async function clickPublishUntilDone(session, platform, step, options = {}) {
  const io = PUBLISH_IO[platform]
  if (!io) return { ok: false, clicked: 0, rounds: 0, message: `${platform} 没有可用的发布看门狗（内部错误）` }
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 5000
  const maxMinutes = Number(options.maxMinutes) > 0 ? Number(options.maxMinutes) : 45
  const maxClicks = Number(options.maxClicks) > 0 ? Number(options.maxClicks) : 400
  const label = io.label
  const deadline = Date.now() + maxMinutes * 60_000
  const read = async (expression) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const value = await evaluate(session, expression).catch(() => null)
      if (value !== null && value !== undefined) return value
      await sleep(800)
    }
    return null
  }
  // 带超时的读：页面 JS 主线程被弹窗/跳转卡住时，evaluate 会一直挂着，
  // 用它把「卡住」变成 15 秒内可判断的事实，而不是干等 12 分钟。
  const readFast = async (expression, ms = 15000) => {
    const value = await Promise.race([
      evaluate(session, expression).catch(() => null),
      sleep(ms).then(() => null),
    ])
    return value
  }
  let rounds = 0
  let clicks = 0
  let lastReport = 0
  let lastShape = null
  // 点完「发布」平台会立刻跳页（去内容管理 / 列表页）。跳页期间 Runtime.evaluate 会一直挂到超时，
  // 所以这里靠 CDP 的导航事件判断「点成功了」，而不是死等页面里的文字。
  let navUrl = null
  let postUrl = ''
  await session.send('Page.enable').catch(() => null)
  await session.send('Network.enable').catch(() => null)
  session.on((msg) => {
    if (msg.method === 'Page.frameNavigated' && msg.params && msg.params.frame && !msg.params.frame.parentId) {
      navUrl = String(msg.params.frame.url || '')
    }
    if (msg.method === 'Network.requestWillBeSent' && msg.params && msg.params.request) {
      const req = msg.params.request
      const url = String(req.url || '')
      const method = String(req.method || '')
      if (method !== 'POST') return
      // 埋点/日志类请求不算；只有真正的发布接口才算交卷
      if (/mon\.|log|track|report|monitor|\/api\/v1\//i.test(url) && !/publish|create|submit|post/i.test(url)) return
      // 上传分片/初始化/提交（CommitUploadInner、UploadInner 等）只是上传素材，不是「发布」交卷；
      // 放到内容管理后作品确实出现了，这里不能再算。
      if (/vod\.bytedanceapi\.com|Action=(CommitUpload|ApplyUpload|UploadInner)|upload/i.test(url)) return
      if (/publish|create|submit|aweme|article/i.test(url)) postUrl = url
    }
  })

  while (Date.now() < deadline && clicks <= maxClicks) {
    if (globalThis.__videoPublisherAbort) {
      return { ok: false, aborted: true, clicked: clicks, rounds, message: abortedError().message }
    }
    rounds += 1
    let signal = await read(io.signal)
    if (signal && Array.isArray(signal.modalButtons) && signal.modalButtons.length > 0 && io.confirm) {
      const hit = signal.modalButtons.find((text) => /^(确定|确认|继续发布|发布|我知道了)$/.test(text))
      if (hit) {
        await evaluate(session, io.confirm).catch(() => null)
        if (step) step(`点了弹窗里的「${hit}」`)
        await sleep(1200)
        signal = await read(io.signal)
      }
    }
    if (io.done(signal)) {
      const toast = io.toast(signal)
      return { ok: true, clicked: clicks, rounds, signal, toast, message: `${label}已提交${toast ? `（${toast}）` : ''}` }
    }
    if (io.failed(signal)) {
      return { ok: false, clicked: clicks, rounds, signal, message: `${label}报错：${io.toast(signal) || '平台给了失败提示'}` }
    }
    await clickAwayOverlays(session, platform, step).catch(() => null)
    const shape = io.shape(await read(io.probe))
    lastShape = shape
    if (!shape.found || shape.disabled) {
      if (Date.now() - lastReport > 30_000) {
        lastReport = Date.now()
        const why = !shape.found
          ? '发布按钮还没出现'
          : `发布按钮还不可点${shape.uploading ? `（视频已上传 ${shape.percent === null ? '?' : shape.percent}%，还在传）` : ''}`
        if (step) step(`复查第 ${rounds} 次：${why}，${Math.round(intervalMs / 1000)} 秒后再查一次`)
      }
      await sleep(intervalMs)
      continue
    }
    if (options.beforeClick) await options.beforeClick(session, shape).catch(() => null)
    const clicked = await read(io.click)
    if (clicked && clicked.realClick && typeof clicked.x === 'number' && typeof clicked.y === 'number') {
      await cdpClick(session, clicked.x, clicked.y).catch(() => null)
    }
    if (clicked && clicked.clicked === false) {
      if (step) step(`复查第 ${rounds} 次：按钮状态是「可点」，但点击没生效，${Math.round(intervalMs / 1000)} 秒后再试`)
      await sleep(intervalMs)
      continue
    }
    clicks += 1
    const outOfView = clicked && clicked.inView === false
    const top = clicked && clicked.top !== undefined ? `，y=${clicked.top}` : ''
    if (step) step(`点「${options.clickLabel || '发布'}」（第 ${clicks} 次${outOfView ? '，按钮在屏幕外，用 DOM 点击' : ''}${top}）`)
    navUrl = null
    postUrl = ''
    await sleep(7000)
    // 点完发布，页面要么跳页、要么发一个 POST 到发布接口；这两件事都不需要 evaluate，
    // 所以哪怕页面卡住不响应 JS，也能判断出「已经交卷」。
    const submitEnd = Date.now() + (Number(options.assumeSubmittedMs) > 0 ? Number(options.assumeSubmittedMs) : 90_000)
    let submitted = false
    while (Date.now() < submitEnd) {
      if (globalThis.__videoPublisherAbort) {
        return { ok: false, aborted: true, clicked: clicks, rounds, message: abortedError().message }
      }
      if (navUrl || postUrl) { submitted = true; break }
      await sleep(1500)
    }
    if (submitted) {
      if (step) step(`点完「${options.clickLabel || '发布'}」${postUrl ? `已经发出发布请求（${postUrl.slice(0, 90)}）` : `页面跳到了 ${navUrl}`}`)
      return {
        ok: true,
        clicked: clicks,
        rounds,
        toast: postUrl ? '已提交发布请求' : '已跳转',
        message: `${label}已提交${postUrl ? `（发布请求 ${postUrl.slice(0, 80)}）` : `（页面已跳到 ${navUrl}）`}`,
      }
    }
    if (Number(options.assumeSubmittedMs) > 0) {
      if (step) step(`点完「${options.clickLabel || '发布'}」页面一直在转圈，没等到跳页也没读到请求；按约定当作已提交，去内容管理核对`)
      return {
        ok: true,
        clicked: clicks,
        rounds,
        assumed: true,
        toast: '页面转圈',
        message: `${label}已点发布（页面在转圈，回执改为去内容管理核对）`,
      }
    }
    const after = await readFast(io.signal, 15000)
    if (after === null) {
      const picture = await shot(session).catch(() => null)
      if (step) step('点完发布，页面 15 秒没有响应（JS 被弹窗或跳转卡住），这次先停在这里：页面没关，可以直接看')
      return {
        ok: false,
        clicked: clicks,
        rounds,
        message: `${label}：点完「${options.clickLabel || '发布'}」后页面 15 秒无响应（多半弹了确认框或正在跳转），页面已保留在窗口里${picture ? `，截图：${picture}` : ''}`,
        screenshot: picture || undefined,
      }
    }
    if (io.done(after)) {
      const toast = io.toast(after)
      return { ok: true, clicked: clicks, rounds, signal: after, toast, message: `${label}已提交${toast ? `（${toast}）` : ''}` }
    }
    if (io.failed(after)) {
      return { ok: false, clicked: clicks, rounds, signal: after, message: `${label}报错：${io.toast(after) || '平台给了失败提示'}` }
    }
    // 连点几次都没有回执时，把页面当下的样子写进日志，下一次就知道卡在哪
    if (clicks === 3 || clicks === 6) {
      const snap = await read(`(() => {
        const dialogs = [...document.querySelectorAll('[class*=modal],[class*=dialog],[role=dialog]')]
          .filter((n) => n.getBoundingClientRect().height > 0)
          .map((n) => String(n.innerText || '').replace(/\\s+/g, ' ').slice(0, 120)).slice(0, 3)
        return { url: location.href, tail: String(document.body.innerText || '').replace(/\\s+/g, ' ').slice(-240), dialogs }
      })()`).catch(() => null)
      if (step && snap) {
        step(`第 ${clicks} 次点完仍没回执，页面还是：${snap.url}`)
        if (snap.dialogs && snap.dialogs.length > 0) step(`弹窗文字：${snap.dialogs.join(' | ')}`)
        else step(`页面底部文字：${snap.tail}`)
      }
    }
    await sleep(Math.max(0, intervalMs - 6000))
  }

  const last = lastShape
  const why = !last
    ? '一直没读到页面状态'
    : !last.found
      ? '发布按钮始终没出现'
      : last.disabled
        ? `发布按钮始终不可点${last.uploading ? `（视频停在 ${last.percent === null ? '未知' : last.percent}%）` : ''}`
        : '一直没读到平台回执'
  return {
    ok: false,
    clicked: clicks,
    rounds,
    message:
      clicks > maxClicks
        ? `${label}：「${options.clickLabel || '发布'}」点了 ${clicks} 次，平台一直没有回执，没敢再点；请到平台后台看一眼这条是否已经在审核`
        : `${label}：等了 ${maxMinutes} 分钟，${why}`,
  }
}

/**
 * 点完「发布」之后，抖音会在右下角跑一条「正在发布…%」的进度。
 * 用户的口径：这时候**绝对不能刷新页面**，就等它自己跑完。
 * 这里只读文字、不导航、不刷新，进度消失或出现「发布成功/审核中」就返回。
 */
async function waitPublishQueueDone(session, step, timeoutMs = 20 * 60 * 1000) {
  const end = Date.now() + timeoutMs
  let seen = false
  let last = ''
  while (Date.now() < end) {
    const state = await evaluate(session, `(() => {
      const t = document.body.innerText || ''
      const progress = (t.match(/正在发布|发布中/) || [])[0] || ''
      const pct = (t.match(/(\\d{1,3})\\s*%/) || [])[1] || ''
      return { progress, pct, done: /发布成功|审核中|已发布/.test(t) }
    })()`).catch(() => null)
    if (!state) {
      await sleep(3000)
      continue
    }
    if (state.progress) {
      seen = true
      const note = `${state.progress}${state.pct ? ` ${state.pct}%` : ''}`
      if (note !== last) {
        step(`右下角进度：${note}（不刷新页面，等它跑完）`)
        last = note
      }
    }
    if (seen && !state.progress) {
      step(state.done ? '右下角的发布进度跑完了（页面已出现成功/审核字样）' : '右下角的发布进度已经消失')
      return { ok: true, done: state.done }
    }
    await sleep(3000)
  }
  return { ok: false, message: `右下角的发布进度 ${Math.round(timeoutMs / 60000)} 分钟还没结束` }
}

/** 点「发表」的看门狗（视频号）：保留旧入口，内部走三平台统一实现。 */
async function clickChannelsPublishUntilDone(session, step, options = {}) {
  return clickPublishUntilDone(session, 'shipinhao', step, { clickLabel: '发表', ...options })
}

async function fillChannelsDesc(session, text, step) {
  const body = String(text || '')
  if (!body) return false
  const head = body.slice(0, 8)
  for (let round = 0; round < 3; round += 1) {
    const info = await chDescInfo(session)
    if (!info || !info.spot) return false
    if (String(info.text || '').includes(head)) return true
    await cdpClick(session, info.spot.x, info.spot.y)
    await sleep(400)
    if (round > 0) {
      for (const type of ['keyDown', 'keyUp']) {
        await session.send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 })
      }
      await sleep(150)
      for (const type of ['keyDown', 'keyUp']) {
        await session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
      }
      await sleep(300)
    }
    await session.send('Input.insertText', { text: body })
    await sleep(700)
    const after = await chDescInfo(session)
    if (after && String(after.text || '').includes(head)) return true
  }
  if (step) step('描述没写进编辑器（点了 3 次都没收字）')
  return false
}

// 短标题：用户的规则是「覆盖得全才填，覆盖不全就不填」——写进去读回来，整段一致才留。
async function fillChannelsTitle(session, shortTitle, step) {
  // 用户要求：短标题不要标点符号（只留文字和数字）。
  const want = String(shortTitle || '')
    .replace(/[，。！？、；：,.!?;:"'“”‘’（）()《》【】\[\]<>…—－~～·\-_/\\|@#$%^&*+=]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!want) return { ok: false, value: '', reason: 'empty' }
  const read = async () => evaluate(session, `(() => {
    const el = window.__vpChAll('input.weui-desktop-form__input').find((n) => window.__vpChVisible(n) && /短标题/.test(n.placeholder || ''))
    return el ? { spot: window.__vpChRect(el), value: String(el.value || '') } : null
  })()`).catch(() => null)
  const clear = async (spot) => {
    await cdpClick(session, spot.x, spot.y)
    await sleep(200)
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 })
    }
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
    }
    await sleep(300)
  }
  for (let round = 0; round < 2; round += 1) {
    const info = await read()
    if (!info || !info.spot) return { ok: false, value: '', reason: 'no-field' }
    if (String(info.value || '') === want) return { ok: true, value: want }
    if (String(info.value || '')) await clear(info.spot)
    await cdpClick(session, info.spot.x, info.spot.y)
    await sleep(250)
    await session.send('Input.insertText', { text: want })
    await sleep(500)
    const after = await read()
    if (after && String(after.value || '') === want) {
      if (step) step(`填短标题：${want}`)
      return { ok: true, value: want }
    }
    if (after && String(after.value || '')) {
      await clear(after.spot)
      if (step) step(`短标题框放不下整段，按规则留空（只放得下「${String(after.value || '').slice(0, 12)}」）`)
      return { ok: false, value: '', reason: 'truncated' }
    }
  }
  return { ok: false, value: '', reason: 'no-entry' }
}

// 视频号的发表时间控件是 weui 的日历面板：点日格、时分各点一列，读回输入框确认。
// 注意：输入框只在日历真正点下去以后才变，所以每次点完都要读回来判断。
async function setChannelsTime(session, iso, step) {
  const stamp = localStamp(iso)
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp)) return { ok: false, value: '', message: '时间格式不对' }
  const [datePart, timePart] = stamp.split(' ')
  const day = String(Number(datePart.slice(8, 10)))
  const hour = timePart.slice(0, 2)
  let minute = timePart.slice(3, 5)
  const readValue = async () => evaluate(session, `(() => {
    const el = window.__vpChAll('input.weui-desktop-form__input').find((n) => window.__vpChVisible(n) && /发表时间/.test(n.placeholder || ''))
    return el ? String(el.value || '') : ''
  })()`).catch(() => '')
  const daySelected = async () => evaluate(session, `(() => {
    const td = window.__vpChAll('.weui-desktop-picker__table td').find((el) => String(el.textContent || '').trim() === ${JSON.stringify(day)} && /selected/.test(String(el.className)))
    return Boolean(td)
  })()`).catch(() => false)
  const openPanel = async () => evaluate(session, `(() => {
    const el = window.__vpChAll('input.weui-desktop-form__input').find((n) => window.__vpChVisible(n) && /发表时间/.test(n.placeholder || ''))
    return el ? window.__vpChRect(el) : null
  })()`).catch(() => null)
  const wantYear = Number(datePart.slice(0, 4))
  const wantMonth = Number(datePart.slice(5, 7))
  // 月历只显示一个月：目标在别的月份时，先点右上/左上箭头翻过去，
  // 否则「5 号」会点到当月的 5 号（2026-11-29 视频3 就是因为这个没设成）。
  const monthNow = async () => evaluate(session, `(() => {
    const labels = window.__vpChAll('.weui-desktop-picker__panel__label').filter(window.__vpChVisible).map((n) => String(n.textContent || '').replace(/\\s+/g, ''))
    const y = labels.find((t) => /年/.test(t))
    const m = labels.find((t) => /月/.test(t))
    if (!y || !m) return ''
    return y.replace(/[^0-9]/g, '') + '-' + m.replace(/[^0-9]/g, '')
  })()`).catch(() => '')
  const arrowSpot = async (dir) => evaluate(session, `(() => {
    const cls = ${JSON.stringify(dir)} === 'next' ? 'weui-desktop-btn__icon__right' : 'weui-desktop-btn__icon__left'
    const el = window.__vpChAll('button').find((n) => String(n.className || '').includes(cls) && window.__vpChVisible(n))
    return el ? window.__vpChRect(el) : null
  })()`).catch(() => null)
  const gotoMonth = async () => {
    const want = `${wantYear}-${wantMonth}`
    for (let guard = 0; guard < 36; guard += 1) {
      const current = await monthNow()
      if (!current) return false
      if (current === want) return true
      const [cy, cm] = current.split('-').map(Number)
      const dir = (wantYear - cy) * 12 + (wantMonth - cm) > 0 ? 'next' : 'prev'
      const spot = await arrowSpot(dir)
      if (!spot) return false
      await cdpClick(session, spot.x, spot.y)
      await sleep(400)
    }
    return false
  }
  const pickDay = async () => {
    await gotoMonth()
    const spots = await evaluate(session, `(() => {
      const want = ${JSON.stringify(day)}
      return window.__vpChAll('.weui-desktop-picker__table td')
        .filter((td) => window.__vpChVisible(td))
        .filter((td) => String(td.textContent || '').trim() === want)
        .filter((td) => !/disabled|faded/.test(String(td.className)))
        .map((td) => window.__vpChRect(td))
    })()`).catch(() => [])
    for (const spot of spots || []) {
      await cdpClick(session, spot.x, spot.y)
      await sleep(1200)
      const value = await readValue()
      if (String(value).startsWith(datePart) || (await daySelected())) return true
    }
    return false
  }
  // 时/分是「悬停才展开」的滚轮列：点一下 .weui-desktop-picker__time 让 dd__time 打开，
  // 然后在列里把目标项滚到可视区再点它的真实坐标（li 不滚动时 rect 是 0×0）。
  const timePanelOpen = async () => evaluate(session, `(() => {
    const ol = window.__vpChAll('ol').find((o) => /time__hour/.test(String(o.className)))
    if (!ol) return false
    const box = ol.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  })()`).catch(() => false)
  const openTimePanel = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await timePanelOpen()) return true
      const spanSpot = await evaluate(session, `(() => {
        const el = window.__vpChAll('.weui-desktop-picker__time').find((n) => window.__vpChVisible(n))
        return el ? window.__vpChRect(el) : null
      })()`).catch(() => null)
      if (!spanSpot) return false
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spanSpot.x, y: spanSpot.y })
      await sleep(200)
      await cdpClick(session, spanSpot.x, spanSpot.y)
      await sleep(700)
    }
    return timePanelOpen()
  }
  const pickWheel = async (part, want) => {
    if (!(await openTimePanel())) return { ok: false, achieved: '', reason: '时间列没展开' }
    return evaluate(session, `(() => {
      const ol = window.__vpChAll('ol').find((o) => new RegExp('time__${part}').test(String(o.className)))
      if (!ol) return { ok: false, achieved: '', reason: '没找到${part}列' }
      const items = [...ol.querySelectorAll('li')].filter((n) => /^\\d{1,2}$/.test(String(n.textContent || '').trim()))
      const exact = items.find((n) => String(n.textContent || '').trim() === ${JSON.stringify(want)})
      if (!exact) return { ok: false, achieved: '', reason: '没有『${want}』这一项' }
      // 这一列是滚轮式选择器：真实鼠标点 li 不生效（2026-11-30 实测点了没反应），
      // 页内派发 mousedown/mouseup/click 才会真的改选中值。
      const r = exact.getBoundingClientRect()
      const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window }
      for (const type of ['mousedown', 'mouseup', 'click']) exact.dispatchEvent(new MouseEvent(type, opts))
      if (!/selected/.test(String(exact.className || ''))) exact.click()
      const selected = [...ol.querySelectorAll('li')].filter((n) => /selected/.test(String(n.className))).map((n) => String(n.textContent || '').trim())
      return { ok: selected.includes(String(exact.textContent || '').trim()), achieved: String(exact.textContent || '').trim(), selected }
    })()`).catch((err) => ({ ok: false, achieved: '', reason: String(err).slice(0, 80) }))
  }
  const closePanel = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    }
    await sleep(300)
  }
  let lastValue = ''
  for (let round = 0; round < 4; round += 1) {
    const inputSpot = await openPanel()
    if (!inputSpot) return { ok: false, value: lastValue, message: '找不到发表时间输入框' }
    await cdpClick(session, inputSpot.x, inputSpot.y)
    await sleep(1200)
    let current = await readValue()
    if (String(current) === stamp) {
      await closePanel()
      return { ok: true, value: String(current) }
    }
    // 日期不对 → 先点日格；日期对了跳过
    if (!String(current).startsWith(datePart)) {
      const okDay = await pickDay()
      if (!okDay) {
        lastValue = await readValue()
        if (round === 3) return { ok: false, value: lastValue, message: '日历里点不到这个日子' }
        continue
      }
      current = await readValue()
    }
    // 时
    const hourPick = await pickWheel('hour', hour)
    if (hourPick && hourPick.ok) await sleep(700)
    // 分
    const minutePick = await pickWheel('minute', minute)
    if (minutePick && minutePick.ok) await sleep(700)
    lastValue = String(await readValue())
    if (lastValue === stamp) {
      await closePanel()
      return { ok: true, value: lastValue }
    }
    if (round === 3) {
      const reasons = [hourPick && !hourPick.ok ? `时：${hourPick.reason}` : '', minutePick && !minutePick.ok ? `分：${minutePick.reason}` : ''].filter(Boolean).join('；')
      return { ok: false, value: lastValue, message: `点完面板后是「${lastValue}」，想要「${stamp}」${reasons ? `（${reasons}）` : ''}` }
    }
    await closePanel()
  }
  return { ok: false, value: lastValue, message: '没设置成功' }
}

// 位置：视频号默认就带一个位置（肇庆市），要改成别的才动它。
async function fillChannelsLocation(session, keyword, step) {
  const want = String(keyword || '').trim()
  const current = async () => evaluate(session, `(() => {
    const el = window.__vpChAll('.location-name').find((n) => window.__vpChVisible(n))
    return el ? String(el.textContent || '').trim() : ''
  })()`).catch(() => '')
  const now = await current()
  if (!want) return { ok: true, value: now, unchanged: true }
  if (now && now.includes(want)) return { ok: true, value: now, unchanged: true }
  const nameSpot = await evaluate(session, `(() => {
    const el = window.__vpChAll('.location-name').find((n) => window.__vpChVisible(n))
    return el ? window.__vpChRect(el) : null
  })()`).catch(() => null)
  if (!nameSpot) return { ok: false, value: now, message: '没找到位置那一行' }
  await cdpClick(session, nameSpot.x, nameSpot.y)
  await sleep(1200)
  const inputSpot = await evaluate(session, `(() => {
    const el = window.__vpChAll('input.weui-desktop-form__input').find((n) => window.__vpChVisible(n) && /搜索附近位置/.test(n.placeholder || ''))
    return el ? window.__vpChRect(el) : null
  })()`).catch(() => null)
  if (!inputSpot) {
    if (step) step(`位置没改：没出现搜索框（保持「${now || '默认'}」）`)
    return { ok: true, value: now, unchanged: true }
  }
  await cdpClick(session, inputSpot.x, inputSpot.y)
  await sleep(300)
  await session.send('Input.insertText', { text: want })
  await sleep(2500)
  const option = await evaluate(session, `(() => {
    const want = ${JSON.stringify(normText(want))}
    const vis = window.__vpChVisible
    const nodes = window.__vpChAll('*').filter((el) => vis(el) && el.children.length === 0 && String(el.textContent || '').trim())
    const score = (text) => {
      const key = String(text).replace(/[\\s()（）·,，。:：、\\-—]/g, '')
      if (key === want) return 100
      if (key.includes(want)) return 90
      if (want.includes(key)) return 75
      return 0
    }
    let best = null
    for (const el of nodes) {
      const text = String(el.textContent || '').trim()
      if (text.length > 30) continue
      if (/搜索附近位置|不显示位置|位置/.test(text)) continue
      const sc = score(text)
      if (sc > 0 && (!best || sc > best.score)) best = { text, score: sc, spot: window.__vpChRect(el) }
    }
    return best
  })()`).catch(() => null)
  if (!option || !option.spot) {
    if (step) step(`位置没改：候选里没有和「${want}」吻合的地址（保持「${now || '默认'}」）`)
    return { ok: true, value: now, unchanged: true }
  }
  await cdpClick(session, option.spot.x, option.spot.y)
  await sleep(1500)
  const after = await current()
  if (after && after.includes(want.slice(0, 2))) {
    if (step) step(`位置：${after}（匹配度 ${option.score}）`)
    return { ok: true, value: after }
  }
  if (step) step(`位置没改：点完还是「${after || '默认'}」`)
  return { ok: true, value: after, unchanged: true }
}

// 声明原创：用户要求一律打钩（视频号默认不勾）。
async function checkChannelsOrigin(session, step) {
  // 先把日历浮层收掉，否则它盖在「声明原创」上面，点了等于点在面板上。
  const openPanel = await evaluate(session, `(() => {
    const dds = window.__vpChAll('.weui-desktop-picker__dd').filter((el) => getComputedStyle(el).display !== 'none')
    return dds.length
  })()`).catch(() => 0)
  if (openPanel) {
    for (let i = 0; i < 2; i += 1) {
      for (const type of ['keyDown', 'keyUp']) {
        await session.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      }
      await sleep(300)
    }
    await cdpClick(session, 900, 300)
    await sleep(500)
  }
  const state = async () => evaluate(session, `(() => {
    const box = window.__vpChAll('input.ant-checkbox-input').find((n) => window.__vpChVisible(n))
    return box ? Boolean(box.checked) : null
  })()`).catch(() => null)
  let checked = await state()
  if (checked === null) return { ok: false, checked: false, message: '没找到声明原创的勾选框' }
  if (checked) {
    if (step) step('声明原创：已是勾选状态')
    return { ok: true, checked: true }
  }
  for (let round = 0; round < 3; round += 1) {
    // 1) 点表单里的「声明原创」那一行（会弹出「原创权益」说明弹窗）
    const row = await evaluate(session, `(() => {
      const boxes = window.__vpChAll('input.ant-checkbox-input').filter((n) => window.__vpChVisible(n))
      const box = boxes.find((n) => String((n.closest('label') || n.parentElement || {}).textContent || '').includes('声明后')) || boxes[0]
      if (!box) return null
      const target = box.closest('[class*=declare-original]') || box.closest('label') || box
      return window.__vpChRect(target)
    })()`).catch(() => null)
    if (!row) break
    await cdpClick(session, row.x, row.y)
    await sleep(900)
    // 2) 弹窗里先勾「我已阅读并同意…」，再点弹窗底部的「声明原创」
    const dialog = await evaluate(session, `(() => {
      const vis = window.__vpChVisible
      const dlg = window.__vpChAll('.weui-desktop-dialog').filter(vis).find((el) => String(el.textContent || '').includes('原创权益'))
      if (!dlg) return null
      const boxes = window.__vpChAll('input.ant-checkbox-input').filter(vis)
      const readBox = boxes.find((el) => !String((el.closest('label') || el.parentElement || {}).textContent || '').includes('声明后')) || boxes[boxes.length - 1]
      const agree = readBox ? { checked: Boolean(readBox.checked), ...window.__vpChRect(readBox) } : null
      const btn = window.__vpChAll('button').filter(vis).find((el) => String(el.textContent || '').trim() === '声明原创')
      return { agree, confirm: btn ? window.__vpChRect(btn) : null }
    })()`).catch(() => null)
    if (dialog) {
      if (dialog.agree && !dialog.agree.checked) {
        await cdpClick(session, dialog.agree.x, dialog.agree.y)
        await sleep(400)
      }
      if (dialog.confirm) {
        await cdpClick(session, dialog.confirm.x, dialog.confirm.y)
        await sleep(900)
      }
      if (step) step('声明原创：弹窗里勾了「我已阅读」并确认')
    }
    checked = await state()
    if (checked) break
  }
  if (checked && step) step('声明原创：已勾选')
  return { ok: Boolean(checked), checked: Boolean(checked) }
}

// 合集：打开「选择合集」→ 把候选读回 Node 打分（部分字/包含都算）→ 点最高分 → 确定。
async function pickChannelsCollection(session, name, step) {
  const want = normText(name)
  if (!want) return { ok: false, reason: 'empty' }
  const open = await evaluate(session, `window.__vpChClickText('选择合集')`).catch(() => null)
  if (!open || typeof open.x !== 'number') {
    if (step) step('视频号没有合集入口，跳过合集（不影响发布）')
    return { ok: false, reason: 'no-entry' }
  }
  await cdpClick(session, open.x, open.y)
  await sleep(2500)
  // 必须真的弹出面板才继续；否则整页的文字都会被当成"候选"。
  const popup = await evaluate(session, `(() => {
    const hits = window.__vpChAll('*').filter((el) => {
      if (!window.__vpChVisible(el)) return false
      const cls = String(el.className || '')
      if (!/modal|dialog|popup|drawer|layer/i.test(cls)) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 200 && rect.height > 120
    })
    return hits.length
  })()`).catch(() => 0)
  if (!popup) {
    if (step) step('视频号合集入口没打开，跳过合集（不影响发布）')
    return { ok: false, reason: 'no-popup' }
  }
  const rows = await evaluate(session, `(() => {
    const vis = window.__vpChVisible
    const out = []
    for (const el of window.__vpChAll('*')) {
      if (!vis(el)) continue
      if (el.children.length > 0) continue
      const text = String(el.textContent || '').trim()
      if (!text || text.length > 24) continue
      if (/选择合集|添加到合集|确定|取消|创建|新建|暂无/.test(text)) continue
      const spot = window.__vpChRect(el)
      if (!spot) continue
      out.push({ text, score: 0, x: spot.x, y: spot.y })
    }
    return out.slice(0, 40)
  })()`).catch(() => []) || []
  const clean = (value) => String(value || '').split('').filter((ch) => ' \t\n()（）·,，。:：、-—【】'.indexOf(ch) < 0).join('')
  let best = null
  for (const row of rows) {
    const key = clean(normText(row.text))
    if (!key) continue
    let score = 0
    if (key === want) score = 100
    else if (key.includes(want)) score = 90
    else if (want.includes(key)) score = 80
    else {
      let longest = 0
      for (let i = 0; i < want.length; i += 1) {
        for (let j = i + 2; j <= want.length; j += 1) {
          if (key.includes(want.slice(i, j)) && j - i > longest) longest = j - i
        }
      }
      if (longest >= 2) score = 60 + longest
    }
    if (score > 0 && (!best || score > best.score)) best = { ...row, score }
  }
  if (!best || best.score < 60) {
    const names = rows.map((row) => row.text).slice(0, 10).join(' / ') || '空'
    if (step) step(`合集没选成：候选里没有像「${name}」的（现有：${names}）`)
    await evaluate(session, `window.__vpChClickText('取消')`).catch(() => null)
    return { ok: false, reason: 'no-match' }
  }
  await cdpClick(session, best.x, best.y)
  await sleep(1200)
  await evaluate(session, `window.__vpChClickText('确定') || window.__vpChClickText('添加') || null`).catch(() => null)
  await sleep(1200)
  // 读回页面上的合集值，真的挂上了才算选上（否则当成"没有入口"，不阻断发布）。
  const landed = await evaluate(session, `(() => {
    const form = window.__vpChReadForm ? window.__vpChReadForm() : null
    return form && form.collection ? String(form.collection) : ''
  })()`).catch(() => '')
  const landedText = String(landed || '')
  const key = clean(normText(best.text))
  if (!landedText || !(clean(normText(landedText)).includes(key) || key.includes(clean(normText(landedText))))) {
    if (step) step(`合集没落到页面上（「${best.text}」点了没生效），这次不设合集`)
    return { ok: false, reason: 'not-landed' }
  }
  if (step) step(`合集选中：${best.text}（匹配度 ${best.score}）`)
  return { ok: true, name: best.text, score: best.score }
}

export async function publishChannels({ port, item, mode = 'schedule', steps, stopBeforeClick = false, watch: watchOptions = {} }) {
  const step = (text) => steps && steps.push(text)
  const closed = await closeSiteTabs(port, 'channels.weixin.qq.com').catch(() => 0)
  if (closed > 0) step(`先关掉 ${closed} 个上轮残留的视频号标签页`)
  const { session } = await page(port, CHANNELS_HOME, 'channels.weixin.qq.com')
  await prepare(session)
  step('打开视频号助手')
  await goto(session, CHANNELS_HOME)
  await prepare(session)
  let url = await evaluate(session, 'location.href')
  if (typeof url === 'string' && url.includes('login.html')) {
    return { ok: false, needsLogin: true, message: '视频号的登录状态过期了：点「打开浏览器」扫码登录一次，然后再点发布。' }
  }

  // 进发表页：直接开 create；如果没出现文件框，再回到视频列表点右上角「发表视频」。
  step('打开发表视频页')
  await goto(session, CHANNELS_CREATE)
  await prepare(session)
  const hasVideoInput = () =>
    evaluate(session, `Boolean(window.__vpChAll('input[type=file]').find((el) => /video/.test(el.accept)))`).catch(() => false)
  let ready = await waitFor(session, `Boolean(window.__vpChAll('input[type=file]').find((el) => /video/.test(el.accept)))`, 20000)
  if (ready !== true) {
    await goto(session, CHANNELS_LIST)
    await prepare(session)
    await waitFor(session, `Boolean(window.__vpChClickText)`, 15000)
    await sleep(3000)
    const spot = await evaluate(session, `window.__vpChClickText('发表视频')`).catch(() => null)
    if (spot && typeof spot.x === 'number') {
      await cdpClick(session, spot.x, spot.y)
      step('点「发表视频」进入发表页')
      // 列表页本身也有上传 input，所以必须等 URL 真的切到 create 再送文件。
      await waitFor(session, `location.href.includes('/post/create')`, 20000)
      await sleep(2000)
      await prepare(session)
    }
    ready = await hasVideoInput()
  }
  if (ready !== true) {
    return {
      ok: false,
      message: '视频号没打出发表视频页：可能是登录状态掉了，或者页面结构变了。页面留在窗口里，可以手动点一下。',
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }

  // 送文件：微前端的 input 在 shadow root 里，只能拿 objectId 交给 DOM.setFileInputFiles。
  step('把视频文件送进上传框')
  const handle = await session.send('Runtime.evaluate', {
    expression: `window.__vpChAll('input[type=file]').find((el) => /video/.test(el.accept)) || null`,
    returnByValue: false,
  })
  const objectId = handle && handle.result && handle.result.objectId
  if (!objectId) return { ok: false, message: '视频号上传框没找到（页面结构可能变了）' }
  await session.send('DOM.setFileInputFiles', { files: [item.mediaPath], objectId })

  // 等编辑器出现（视频号先把文件挂上去，再渲染描述框）
  const editorSelector = `window.__vpChAll('.input-editor, [contenteditable]').filter((el) => el.getAttribute('contenteditable') !== 'false').length > 0`
  const editorReady = await waitFor(session, editorSelector, 120000)
  if (!editorReady) return { ok: false, message: '视频号上传后没出现描述框（上传可能被拒了，页面留在窗口里）' }
  step('等表单出现')
  await dismissChannelsOverlays(session, step)

  // 描述：标题 + 正文 + 话题标签
  const descLines = []
  if (item.title) descLines.push(item.title)
  if (item.description) descLines.push(item.description)
  const tags = (item.tags || []).map((tag) => `#${tag}`).join(' ')
  if (tags) descLines.push(tags)
  const descText = descLines.join('\n')
  let descFilled = await fillChannelsDesc(session, descText, step)
  if (descFilled) step('填描述和话题')

  // 用户要求（m07283）：视频号不填「短标题」，只保留描述。
  const shortTitleFilled = ''

  // 位置：视频号默认自带一个位置（肇庆市），只有填了别的才去改
  const locFill = await fillChannelsLocation(session, item.location, step)
  const locationValue = (locFill && locFill.value) || ''

  // 合集：和抖音一样按部分字匹配；视频号入口有时要等上传完才开，所以上传后还有一次补选
  let collectionPicked = ''
  if (item.collection) {
    step(`选合集：${item.collection}`)
    const picked = await pickChannelsCollection(session, item.collection, step)
    if (picked && picked.ok) collectionPicked = picked.name
  }

  // 定时发表：点「定时」→ 日历面板选日 → 时分各滚一列 → 读回输入框确认
  let scheduledValue = ''
  if (mode === 'schedule' && item.shipinhaoAt) {
    await dismissChannelsOverlays(session, step)
    const timerSpot = await evaluate(session, `window.__vpChClickText('定时', true)`).catch(() => null)
    if (timerSpot && typeof timerSpot.x === 'number') {
      await cdpClick(session, timerSpot.x, timerSpot.y)
      await sleep(1500)
      step('切到定时发表')
      const timeSet = await setChannelsTime(session, item.shipinhaoAt, step)
      scheduledValue = (timeSet && timeSet.value) || ''
      if (timeSet && timeSet.ok) step(`定时发表时间填成 ${scheduledValue}`)
      else step(`定时时间没填成：${(timeSet && timeSet.message) || '原因不明'}（页面上是「${scheduledValue || '空'}」）`)
    } else {
      step('没找到「定时」这个选项')
    }
  }

  // 声明原创：用户要求一律打钩
  await dismissChannelsOverlays(session, step)
  const origin = await checkChannelsOrigin(session, step)

  // 等上传完：视频号上传中会出现百分比；每 10 秒复查一次，卡住就清遮罩/重传。
  const watch = createWatch(session, step, {
    platform: 'shipinhao',
    intervalMs: watchOptions && watchOptions.intervalMs,
    mediaPath: item.mediaPath,
  })
  let lastWatchAt = 0
  for (let round = 0; round < 120; round += 1) {
    const form = await evaluate(session, `window.__vpChReadForm()`).catch(() => null)
    if (form && !form.uploading) break
    if (form && round % 20 === 19) step(`上传进度：${(form.texts.find((t) => /%|上传/.test(t)) || '上传中')}`)
    if (Date.now() - lastWatchAt >= (watchOptions && watchOptions.intervalMs ? Math.max(3000, watchOptions.intervalMs) : 10000)) {
      lastWatchAt = Date.now()
      await watch.poll()
    }
    await sleep(3000)
  }
  const afterUpload = await evaluate(session, `window.__vpChReadForm()`).catch(() => null)
  step('视频上传完成（页面上的上传进度已经消失）')

  // 上传结束后微前端可能重渲染，描述会被清掉，这里补填一遍再核对。
  if (descText && !String((afterUpload && afterUpload.desc) || '').includes(descText.slice(0, 8))) {
    step('上传完成后描述被清空了，重新填一遍')
    descFilled = await fillChannelsDesc(session, descText, step)
    if (descFilled) step('描述已重新填好')
  }
  if (shortTitleFilled && !String((afterUpload && afterUpload.title) || '').includes(shortTitleFilled.slice(0, 6))) {
    const refill = await fillChannelsTitle(session, shortTitleFilled, step)
    if (!refill.ok) step('短标题上传后被清掉，按规则留空')
  }
  if (item.collection && !collectionPicked) {
    const retry = await pickChannelsCollection(session, item.collection, step)
    if (retry && retry.ok) collectionPicked = retry.name
  }
  // 视频号当前版本没有合集入口：没选上就不当失败项（用户要求「没有合集就不用设置」）。
  if (item.collection && !collectionPicked) {
    step(`视频号没有可用的合集入口，「${item.collection}」这次不设，不影响发表`)
  }

  // 发布前核对：描述 / 短标题（填了才核）/ 位置（改过才核）/ 合集（选上才核）/ 定时 / 时间 / 声明原创
  // 三个平台同时开时，视频号的 wujie 子应用偶尔还没把表单渲染完就来读，会误判成「描述空 / 时间空 / 原创没勾」。
  // 读出问题先等几秒重读，最多 3 轮，仍然不对才算失败。
  const assess = (form) => {
    const list = []
    const bad = []
    const descOk = descText ? String(form.desc || '').includes(String(item.title || '').slice(0, 8)) : true
    list.push(`描述${descOk ? '✓' : '✗'}`)
    if (!descOk) bad.push(`描述：页面上是「${String(form.desc || '').slice(0, 40)}」`)
    if (shortTitleFilled) {
      const ok = String(form.title || '').includes(shortTitleFilled.slice(0, 6))
      list.push(`短标题${ok ? '✓' : '✗'}`)
      if (!ok) bad.push(`短标题：应为「${shortTitleFilled}」，页面上是「${form.title || '空'}」`)
    }
    if (item.location && locFill && !locFill.unchanged && locationValue) {
      const ok = normText(String(form.location || '')).includes(normText(item.location).slice(0, 3))
      list.push(`位置${ok ? '✓' : '✗'}`)
      if (!ok) bad.push(`位置：应为「${item.location}」，页面上是「${form.location || '空'}」`)
    }
    if (item.collection && collectionPicked) {
      const key = normText(collectionPicked)
      const got = normText(form.collection || '')
      const ok = Boolean(got) && (got.includes(key) || key.includes(got))
      list.push(`合集${ok ? '✓' : '✗'}`)
      if (!ok) bad.push(`合集：应为「${collectionPicked}」，页面上是「${form.collection || '空'}」`)
    }
    if (mode === 'schedule') {
      const timerOk = form.timerChecked === true
      list.push(`定时${timerOk ? '✓' : '✗'}`)
      if (!timerOk) bad.push('发布方式：没有选中「定时」')
      // 逐字核对到分钟：日期和时间都必须和条目里的发布时间一模一样（18:00 ≠ 20:00 也算错）。
      const wantStamp = localStamp(item.shipinhaoAt)
      const gotStamp = String(form.time || '').trim()
      const timeOk = Boolean(wantStamp) && gotStamp === wantStamp
      list.push(`时间${timeOk ? '✓' : '✗'}`)
      if (!timeOk) bad.push(`定时时间：应为「${wantStamp || '（条目里没有时间）'}」，页面上是「${gotStamp || '空'}」`)
    }
    const originOk = Boolean(origin && origin.checked)
    list.push(`原创${originOk ? '✓' : '✗'}`)
    if (!originOk) bad.push('声明原创：没有勾上')
    return { list, bad }
  }
  let checks = []
  let failures = []
  for (let round = 0; round < 3; round += 1) {
    const form = await evaluate(session, `window.__vpChReadForm()`).catch(() => null) || {}
    const verdict = assess(form)
    checks = verdict.list
    failures = verdict.bad
    if (failures.length === 0) break
    if (round < 2) {
      step(`核对有 ${failures.length} 项没对上，等 6 秒重读一次（${round + 1}/2）`)
      await sleep(6000)
    }
  }
  step(`发布前核对（${checks.length} 项）：${checks.join(' ')}`)
  if (failures.length > 0) {
    return {
      ok: false,
      mode,
      message: `视频号发布前核对没通过（${failures.map((f) => f.split('：')[0]).join('、')}），所以没有点发表；表单停在窗口里。`,
      failures,
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  if (stopBeforeClick) {
    return {
      ok: true,
      mode,
      stopped: true,
      message: '视频号发布前核对全过，已停在点「发表」之前（试填并核对，没有提交）。',
      url: await evaluate(session, 'location.href'),
    }
  }

  step('核对 100% 对上，交给看门狗点「发表」')
  const clickedResult = await clickPublishUntilDone(session, 'shipinhao', step, {
    clickLabel: '发表',
    intervalMs: Number(watchOptions && watchOptions.intervalMs) > 0 ? Number(watchOptions.intervalMs) : 10_000,
  })
  const signal = clickedResult.signal || null
  const ok = Boolean(clickedResult.ok)
  if (ok) step(`视频号确认：${(signal && signal.toast) || clickedResult.toast || '已提交'}（共点 ${clickedResult.clicked} 次）`)
  if (ok && !stopBeforeClick) {
    const verified = await verifyOnPlatform(session, 'shipinhao', item, step)
    if (!verified.ok) step('视频号后台还没看到这条的发表状态，稍后再刷新看一下')
  }
  return {
    ok,
    mode,
    message: ok
      ? `视频号已${mode === 'schedule' ? `定时提交（时间 ${scheduledValue}）` : '发表'}${signal && signal.toast ? `（${signal.toast}）` : ''}`
      : (clickedResult.message || '点了「发表」，平台始终没给回执'),
    url: await evaluate(session, 'location.href'),
    screenshot: await shot(session),
  }
}

// 页面快照：给「每 10 秒复查」用。抖音在 iframe 外的普通 DOM，视频号在 wujie 的 shadow root 里，
// 所以这里的文字同时取 body.innerText 与 wujie shadowRoot 的 textContent。
async function pageSnapshot(session) {
  return evaluate(
    session,
    `(() => {
      const body = document.body || {}
      const text = String(body.innerText || '')
      const host = document.querySelector('wujie-app')
      const shadowText = host && host.shadowRoot ? String(host.shadowRoot.textContent || '') : ''
      const merged = text + ' ' + shadowText
      const prog = merged.match(/已上传\\s*(\\d+)\\s*%/)
      const visible = (node) => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const big = (node, minW, minH) => { const r = node.getBoundingClientRect(); return r.width >= minW && r.height >= minH }
      const masks = [...document.querySelectorAll('.mask,[class*=mask],[class*=Mask]')].filter((n) => visible(n) && big(n, 900, 500)).length
      const dialogs = [...document.querySelectorAll('[class*=dialog],[class*=modal],[class*=popup]')].filter((n) => visible(n) && big(n, 180, 80)).length
      return {
        href: location.href,
        progress: prog ? Number(prog[1]) : null,
        masks,
        dialogs,
        busy: /上传中|正在上传|处理中|转码中|已上传\\s*\\d+%|发布中|发表中/.test(merged),
        text: merged.replace(/\\s+/g, ' ').slice(0, 240),
      }
    })()`,
  ).catch(() => null)
}

/** 把视频文件重新送进上传框（上传卡住时用来重传）。 */
async function setVideoFile(session, platform, mediaPath) {
  if (!mediaPath) return false
  // 注意 accept：抖音写 video/*，小红书写的是一串扩展名（.mp4,.mov,…），
  // 之前只按 /video/ 配，小红书上永远拿不到 input（2026-11-27 修）。
  const list = platform === 'shipinhao'
    ? `window.__vpChAll('input[type=file]')`
    : `[...document.querySelectorAll('input[type=file]')]`
  const expression = `(() => {
    const list = ${list}
    const isVideo = (el) => {
      const accept = String(el.accept || '')
      if (!accept) return true
      return /video|mp4|mov|mkv|m4v|f4v|flv|avi|wmv|ts|mpeg/i.test(accept)
    }
    const videos = list.filter(isVideo)
    return videos[0] || list[0] || null
  })()`
  const handle = await session.send('Runtime.evaluate', { expression }).catch(() => null)
  const objectId = handle && handle.result && handle.result.objectId
  if (!objectId) return false
  try {
    await session.send('DOM.setFileInputFiles', { files: [mediaPath], objectId })
  } catch {
    return false
  }
  return true
}

/** 点掉挡事儿的弹窗：先按 Escape，再点「确定/确认/我知道了」，最后点遮罩本身。 */
async function clickAwayOverlays(session, platform, step) {
  if (platform === 'shipinhao') {
    await dismissChannelsOverlays(session, step).catch(() => {})
    return
  }
  await session
    .send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    .catch(() => {})
  await session
    .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    .catch(() => {})
  await evaluate(
    session,
    `(() => {
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const hit = [...document.querySelectorAll('button,[role=button],span,div')]
        .filter((n) => visible(n) && /^(确定|确认|我知道了|知道了|继续发布)$/.test(String(n.textContent || '').trim()))
      const target = hit.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0]
      if (target) { target.click(); return true }
      const mask = [...document.querySelectorAll('.mask,[class*=mask]')].find((n) => visible(n) && n.getBoundingClientRect().width > 900)
      if (mask) { mask.click(); return true }
      return false
    })()`,
  ).catch(() => false)
}

/**
 * 每 intervalMs 复查一次页面：记录变化，连续多次没变化就判断「卡住了」并自动修一次。
 * 用户 2026-11-25 要求：每 10 秒复查一次页面，了解哪一步卡住，解决问题继续，直到点发布为止。
 */
function createWatch(session, step, options = {}) {
  const platform = options.platform || 'douyin'
  const intervalMs = Math.max(3000, Number(options.intervalMs) || 10000)
  let signature = ''
  let stall = 0
  let polls = 0
  return {
    get polls() {
      return polls
    },
    get stalled() {
      return stall
    },
    async poll() {
      polls += 1
      const snap = await pageSnapshot(session)
      if (!snap) return { snap: null, stall }
      const sig = `${snap.href}|${snap.progress}|${snap.masks}|${snap.dialogs}|${snap.busy}`
      if (sig === signature) stall += 1
      else {
        stall = 0
        signature = sig
      }
      if (stall === 2) {
        step(`复查：${Math.round((intervalMs * 2) / 1000)} 秒没变化（上传 ${snap.progress === null ? '没有进度条' : `${snap.progress}%`}），继续等`)
      }
      if (stall >= 4) {
        // 连续 40 秒一动不动：先清遮罩/弹窗，再按需要重传一次。
        await clickAwayOverlays(session, platform, step)
        if (snap.progress !== null && options.mediaPath) {
          const reset = await setVideoFile(session, platform, options.mediaPath)
          if (reset) step(`复查：上传像是卡住了（停在 ${snap.progress}%），把文件重新送进上传框重传一次`)
        }
        stall = 0
        signature = ''
      }
      return { snap, stall }
    },
  }
}

// ───────────────────────────── 小红书 ─────────────────────────────
// 小红书创作服务平台（creator.xiaohongshu.com/publish/publish）。页面结构每版都会挪，
// 所以这里全部按「可见文字 + placeholder + 读回确认」来找控件；核对不过就绝不点发布。
const XHS_PUBLISH = 'https://creator.xiaohongshu.com/publish/publish?source=official'

const XHS_STATE = `(() => {
  const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const text = String((document.body && document.body.innerText) || '')
  const fileInputs = [...document.querySelectorAll('input[type=file]')].filter((el) => !el.accept || /video|mp4/i.test(el.accept))
  const titleInput = [...document.querySelectorAll('input[type=text],input:not([type])')]
    .find((el) => visible(el) && /标题/.test(String(el.placeholder || '')))
  const editors = [...document.querySelectorAll('[contenteditable=true],[contenteditable=""],.ql-editor,textarea')].filter(visible)
  const timeInput = [...document.querySelectorAll('input')]
    .filter(visible)
    .find((el) => /^\\d{4}-\\d{2}-\\d{2}/.test(String(el.value || '')) || /日期|时间|date/i.test(String(el.placeholder || '')))
  const buttons = [...document.querySelectorAll('button,[role=button],div,span,a')].filter(visible)
  const publishBtn = buttons
    .filter((n) => /^发布$/.test(String(n.textContent || '').trim()))
    .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0]
  return {
    href: location.href,
    fileInputs: fileInputs.length,
    title: titleInput ? String(titleInput.value || '') : '',
    desc: editors.length > 0 ? String(editors[0].innerText || editors[0].value || '') : '',
    time: timeInput ? String(timeInput.value || '') : '',
    hasTimeInput: Boolean(timeInput),
    publish: publishBtn ? { disabled: Boolean(publishBtn.disabled) || /disabled/i.test(String(publishBtn.className || '')) } : null,
    uploading: /上传中|正在上传|处理中|转码中|已上传\\s*\\d+%/.test(text),
    texts: text.replace(/\\s+/g, ' ').slice(0, 240),
  }
})()`

async function xhsState(session) {
  return evaluate(session, XHS_STATE).catch(() => null)
}

// 小红书「发布」按钮的看门狗探针：只看状态，不点击。
const XHS_FIND_PUBLISH = `(() => {
  const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const norm = (s) => String(s || '').replace(/\\s+/g, '').trim()
  // 小红书页脚的发布按钮是一个自定义元素 <xhs-publish-btn>，文字放在属性里（submit-text）
  const host = document.querySelector('xhs-publish-btn')
  if (host && visible(host)) {
    const r = host.getBoundingClientRect()
    const text = String(host.getAttribute('submit-text') || '发布')
    const disabled = host.getAttribute('submit-disabled') === 'true' || host.getAttribute('submit-loading') === 'true'
    // 这个自定义元素内部是封闭的 shadow 渲染，只能按位置点：红色提交按钮在右侧约 61% 处，左边是「暂存离开」
    const submitX = Math.round(r.left + r.width * 0.61)
    return {
      found: true,
      host: 'xhs-publish-btn',
      text,
      disabled,
      inView: r.top > 0 && r.bottom <= window.innerHeight,
      top: Math.round(r.top),
      x: submitX,
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width),
    }
  }
  const want = /^(定时发布|立即发布|发布)$/
  const cands = [...document.querySelectorAll('button,[role=button],div,span,a')]
    .filter((n) => visible(n) && want.test(norm(n.textContent)))
    .map((n) => ({ n, r: n.getBoundingClientRect() }))
  if (cands.length === 0) return { found: false, disabled: true, inView: false, top: 0 }
  cands.sort((a, b) => (b.r.top - a.r.top) || (b.r.width - a.r.width))
  const top = cands[0]
  const cls = String(top.n.className || '')
  return {
    found: true,
    host: 'text',
    disabled: Boolean(top.n.disabled) || /disabled/i.test(cls),
    inView: top.r.top > 0 && top.r.bottom <= window.innerHeight,
    top: Math.round(top.r.top),
    text: norm(top.n.textContent),
    x: Math.round(top.r.left + top.r.width / 2),
    y: Math.round(top.r.top + top.r.height / 2),
    w: Math.round(top.r.width),
  }
})()`

const XHS_PUBLISH_PROBE = `(() => {
  const text = String((document.body && document.body.innerText) || '')
  const percent = text.match(/已上传\\s*(\\d+)\\s*%/)
  const base = ${XHS_FIND_PUBLISH}
  return Object.assign({}, base, {
    uploading: Boolean(percent) || /上传中|正在上传|处理中|转码中/.test(text),
    percent: percent ? Number(percent[1]) : null,
  })
})()`

const XHS_CLICK_PUBLISH = `(() => {
  const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const norm = (s) => String(s || '').replace(/\\s+/g, '').trim()
  const pop = [...document.querySelectorAll('.d-popover,[class*=popover]')].filter((n) => visible(n) && n.getBoundingClientRect().height > 80)
  if (pop.length > 0) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    const blank = document.elementFromPoint(20, 20)
    if (blank) { for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) blank.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) }
  }
  const host = document.querySelector('xhs-publish-btn')
  const send = (el, x, y) => { for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })); if (typeof el.click === 'function') el.click() }
  if (host && visible(host)) {
    const r = host.getBoundingClientRect()
    const x = Math.round(r.left + r.width * 0.61)
    const y = Math.round(r.top + r.height / 2)
    const disabled = host.getAttribute('submit-disabled') === 'true' || host.getAttribute('submit-loading') === 'true'
    send(host, x, y)
    return { clicked: !disabled, disabled, inView: r.top > 0 && r.bottom <= window.innerHeight, top: Math.round(r.top), x, y, text: String(host.getAttribute('submit-text') || ''), popoverClosed: pop.length > 0, host: 'xhs-publish-btn', realClick: true }
  }
  const want = /^(定时发布|立即发布|发布)$/
  const cands = [...document.querySelectorAll('button,[role=button],div,span,a')]
    .filter((n) => visible(n) && want.test(norm(n.textContent)))
    .map((n) => ({ n, r: n.getBoundingClientRect() }))
  if (cands.length === 0) return { clicked: false, reason: 'no-button', disabled: true, inView: false, top: 0 }
  cands.sort((a, b) => (b.r.top - a.r.top) || (b.r.width - a.r.width))
  const top = cands[0]
  const btn = top.n
  btn.scrollIntoView({ block: 'center' })
  const r = btn.getBoundingClientRect()
  const inView = r.top > 0 && r.bottom <= window.innerHeight
  const disabled = Boolean(btn.disabled) || /disabled/i.test(String(btn.className || ''))
  const x = Math.round(r.left + r.width / 2)
  const y = Math.round(r.top + r.height / 2)
  if (!disabled) send(btn, x, y)
  return { clicked: !disabled, disabled, inView, top: Math.round(r.top), x, y, text: norm(btn.textContent), popoverClosed: pop.length > 0, host: 'text' }
})()`

const XHS_SIGNAL = `(() => {
  const text = String((document.body && document.body.innerText) || '')
  const hit = text.match(/(发布成功|提交成功|发布失败|违规|请上传[^\\n]{0,20})/)
  const href = location.href
  return {
    url: href,
    toast: hit ? hit[0] : '',
    done: /发布成功|提交成功|审核中/.test(text) || !/publish/.test(href),
    failed: /发布失败|违规/.test(text),
  }
})()`

/** 按可见文字点一下（先滚进视野，再用 CDP 真实鼠标点）。 */
async function xhsClickText(session, text, exact = true) {
  const spot = await evaluate(
    session,
    `(() => {
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const want = ${JSON.stringify(text)}
      const hit = [...document.querySelectorAll('button,[role=button],a,div,span,label')]
        .filter((n) => visible(n) && (${exact ? 'String(n.textContent || "").trim() === want' : 'String(n.textContent || "").includes(want)'}))
        .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0]
      if (!hit) return null
      hit.scrollIntoView({ block: 'center' })
      const r = hit.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`,
  ).catch(() => null)
  if (!spot || typeof spot.x !== 'number') return null
  await cdpClick(session, spot.x, spot.y)
  return spot
}

/** 聚焦标题框 → 清空 → 写入 → 读回；真鼠标点击在这页上抢不到焦点，所以先用 focus()+click()。 */
async function xhsSetInput(session, text, step = () => {}) {
  const findTitle = `(() => {
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const el = [...document.querySelectorAll('input[type=text],input:not([type])')]
        .find((n) => visible(n) && /标题/.test(String(n.placeholder || '')))
      if (!el) return null
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), value: String(el.value || '') }
    })()`
  const focusTitle = `(() => {
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const el = [...document.querySelectorAll('input[type=text],input:not([type])')]
        .find((n) => visible(n) && /标题/.test(String(n.placeholder || '')))
      if (!el) return false
      el.focus()
      el.click()
      return document.activeElement === el
    })()`
  let spot = await evaluate(session, findTitle).catch(() => null)
  if (!spot || typeof spot.x !== 'number') return { ok: false, value: '', message: '页面上没有标题输入框' }
  for (let round = 0; round < 3; round += 1) {
    await evaluate(session, focusTitle).catch(() => false)
    await sleep(200)
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
    await session.send('Input.insertText', { text }).catch(() => {})
    await sleep(400)
    let state = await xhsState(session)
    let value = String((state && state.title) || '')
    if (value === text) return { ok: true, value }
    // 兜底一：一字符一字符打（这页上 insertText 偶尔不落地）
    if (!value) {
      for (const ch of text) {
        await session.send('Input.dispatchKeyEvent', { type: 'char', text: ch }).catch(() => {})
        await sleep(25)
      }
      await sleep(400)
      state = await xhsState(session)
      value = String((state && state.title) || '')
      if (value === text) return { ok: true, value }
    }
    // 兜底二：原生 setter + input/change 事件
    const wrote = await evaluate(
      session,
      `(() => {
        const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const el = [...document.querySelectorAll('input[type=text],input:not([type])')]
          .find((n) => visible(n) && /标题/.test(String(n.placeholder || '')))
        if (!el) return ''
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(text)})
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return String(el.value || '')
      })()`,
    ).catch(() => '')
    await sleep(400)
    state = await xhsState(session)
    value = String((state && state.title) || wrote || '')
    if (value === text) return { ok: true, value }
    spot = (await evaluate(session, findTitle).catch(() => null)) || spot
  }
  const state = await xhsState(session)
  const value = String((state && state.title) || '')
  if (!value) step('标题没写进去（读回是「空」）')
  return { ok: value === text, value }
}

/** 正文编辑器：点进去 → 全选 → 输入 → 读回。 */
async function xhsSetDesc(session, text, step = () => {}) {
  const findEditor = `(() => {
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const el = [...document.querySelectorAll('[contenteditable=true],[contenteditable=""],.ql-editor')].filter(visible)[0]
      if (!el) return null
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + Math.min(r.width / 2, 200)), y: Math.round(r.top + r.height / 2) }
    })()`
  const want = String(text.slice(0, Math.min(10, text.length)))
  for (let round = 0; round < 3; round += 1) {
    const spot = await evaluate(session, findEditor).catch(() => null)
    if (!spot || typeof spot.x !== 'number') return { ok: false, text: '', message: '页面上没有正文编辑器' }
    await cdpClick(session, spot.x, spot.y)
    await sleep(400)
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
    await sleep(250)
    await session.send('Input.insertText', { text }).catch(() => {})
    await sleep(700)
    let state = await xhsState(session)
    let got = String((state && state.desc) || '').trim()
    if (got.includes(want)) return { ok: true, text: got }
    // 兜底：一字符一字符打（这页重新渲染后 insertText 偶尔不落地）
    for (const ch of text) {
      await session.send('Input.dispatchKeyEvent', { type: 'char', text: ch }).catch(() => {})
      await sleep(15)
    }
    await sleep(600)
    state = await xhsState(session)
    got = String((state && state.desc) || '').trim()
    if (got.includes(want)) return { ok: true, text: got }
    step(`正文没写进去（读回是「${got.slice(0, 40) || '空'}」），再试一次`)
  }
  const state = await xhsState(session)
  return { ok: false, text: String((state && state.desc) || '') }
}

/**
 * 定时发布：小红书「定时发布」是一个 .custom-switch-card 里的 .d-switch 开关，
 * 点文字不会切换，必须点开关本身；打开后才出现时间输入框（占位空、值为 now+2h）。
 * 写时间用「点输入框 → Ctrl+A → 输入 yyyy-MM-dd HH:mm → Enter」，面板会自动跟着跳。
 */
async function xhsSetTime(session, iso, step = () => {}) {
  const stamp = localStamp(iso)
  if (!stamp) return { ok: false, value: '', message: '这条没有小红书发布时间' }

  const readToggle = `(() => {
    const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const card = [...document.querySelectorAll('.custom-switch-card')]
      .find((n) => visible(n) && /定时发布/.test(String(n.textContent || '')))
    if (!card) return { ok: false, why: 'no-card' }
    card.scrollIntoView({ block: 'center' })
    const sw = card.querySelector('.custom-switch-switch .d-switch') || card.querySelector('.d-switch')
    const target = sw || card
    const sim = ourSim(sw)
    const box = sw && sw.querySelector('input[type=checkbox]')
    const checked = Boolean((sim && /(^|\\s)checked(\\s|$)/.test(String(sim.className || ''))) || (box && box.checked))
    const r = target.getBoundingClientRect()
    return { ok: true, checked, cls: String(target.className || ''), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`.replace('ourSim(sw)', '(sw && sw.querySelector(".d-switch-simulator"))')
  const toggle = await evaluate(session, readToggle).catch(() => null)
  if (!toggle || !toggle.ok) return { ok: false, value: '', message: '没找到「定时发布」开关' }

  step('切到定时发布')

  const findTimeInput = `(() => {
    const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const all = [...document.querySelectorAll('input')].filter(visible)
    const byValue = all.find((n) => /^\\d{4}-\\d{2}-\\d{2}/.test(String(n.value || '')))
    const byHint = all.find((n) => /时间|日期/.test(String(n.placeholder || '')))
    // 开关打开后时间框可能既没值也没占位符：排除上传框/标题框/合集搜索框后剩下的那个就是它。
    const byShape = all.find((n) => {
      const type = String(n.type || '').toLowerCase()
      if (type === 'file' || type === 'checkbox' || type === 'radio') return false
      if (/标题/.test(String(n.placeholder || ''))) return false
      if (/--color-text-title/.test(String(n.className || ''))) return false
      return true
    })
    const el = byValue || byHint || byShape
    if (!el) return null
    el.scrollIntoView({ block: 'center' })
    const r = el.getBoundingClientRect()
    return { value: String(el.value || ''), ph: String(el.placeholder || ''), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`

  let spot = null
  const pollInput = async (rounds) => {
    for (let round = 0; round < rounds && !spot; round += 1) {
      spot = await evaluate(session, findTimeInput).catch(() => null)
      if (!spot) await sleep(500)
    }
    return spot
  }
  // 开关要「点一下 → 等它渲染出时间框」，中间可能被平台拖延（大文件还在处理）。
  // 只点「此刻是关着的」那一次，绝不连着点两下，否则会把它又关回去。
  // 另：真实鼠标点必须在滚动**结束之后**量坐标——小红书页面的滚动是平滑的，先量后滚会点偏。
  const jsToggle = `(() => {
    const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const card = [...document.querySelectorAll('.custom-switch-card')]
      .find((n) => visible(n) && /定时发布/.test(String(n.textContent || '')))
    if (!card) return false
    const sw = card.querySelector('.custom-switch-switch .d-switch') || card.querySelector('.d-switch')
    const box = sw && sw.querySelector('input[type=checkbox]')
    if (box) { box.click(); return true }
    if (sw) { sw.click(); return true }
    card.click()
    return true
  })()`
  for (let attempt = 0; attempt < 3 && !spot; attempt += 1) {
    const state = await evaluate(session, readToggle).catch(() => null)
    if (!state || !state.ok) {
      return { ok: false, value: '', message: '没找到「定时发布」开关（这条笔记的定时入口没渲染出来）' }
    }
    if (!state.checked) {
      await sleep(300)
      const fresh = await evaluate(session, readToggle).catch(() => null)
      const spotOfClick = fresh && fresh.ok ? fresh : state
      await cdpClick(session, spotOfClick.x, spotOfClick.y)
      await sleep(900)
      let now = await evaluate(session, readToggle).catch(() => null)
      if (now && now.ok && !now.checked) {
        // 真实鼠标这次没吃到（坐标偏了/被挡了）：直接在页面里点开关本身。
        await evaluate(session, jsToggle).catch(() => null)
        await sleep(900)
        now = await evaluate(session, readToggle).catch(() => null)
      }
    }
    await pollInput(20)
  }
  if (!spot) {
    const diag = await evaluate(session, readToggle).catch(() => null)
    const nowOn = Boolean(diag && diag.ok && diag.checked)
    return {
      ok: false,
      value: '',
      message: nowOn
        ? '「定时发布」已打开，但时间输入框一直没出现（视频可能还在处理，稍后重试即可）'
        : '「定时发布」开关点不动（视频可能还在处理，稍后重试即可）',
    }
  }

  const current = String(spot.value || '')
  if (normText(current) === normText(stamp)) return { ok: true, value: current }

  // 小红书的时间框是受控的 d-datepicker 输入框：真实鼠标点经常落在已弹出的日历面板上，
  // 焦点抢不到 → 打字不落地。可靠做法是页面内 el.focus()+el.select()，再走 CDP 输入。
  const focusTimeInput = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const all = [...document.querySelectorAll('input')].filter(vis)
    const el = all.find((n) => /^\\d{4}-\\d{2}-\\d{2}/.test(String(n.value || ''))) || all.find((n) => {
      const t = String(n.type || '').toLowerCase()
      if (t === 'file' || t === 'checkbox' || t === 'radio') return false
      if (/标题/.test(String(n.placeholder || ''))) return false
      if (/--color-text-title/.test(String(n.className || ''))) return false
      return true
    })
    if (!el) return null
    el.focus()
    try { el.select() } catch (err) {}
    const r = el.getBoundingClientRect()
    return { value: String(el.value || ''), focused: document.activeElement === el, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`
  for (let round = 0; round < 4; round += 1) {
    // 日历面板开着会吃掉键盘事件：先收掉。
    await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
    await sleep(300)
    const focused = await evaluate(session, focusTimeInput).catch(() => null)
    if (!focused) break
    await sleep(150)
    if (round >= 2) {
      // 后两轮换一种写法：逐字符发 char 事件（和标题那条路一样）。
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
      for (const ch of stamp) {
        await session.send('Input.dispatchKeyEvent', { type: 'char', text: ch }).catch(() => {})
        await sleep(20)
      }
    } else {
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
      await session.send('Input.insertText', { text: stamp }).catch(() => {})
    }
    await sleep(400)
    let now = await evaluate(session, findTimeInput).catch(() => null)
    let value = String((now && now.value) || '')
    if (normText(value) === normText(stamp)) {
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }).catch(() => {})
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => {})
      await sleep(600)
      now = await evaluate(session, findTimeInput).catch(() => null)
      value = String((now && now.value) || value)
      if (normText(value) === normText(stamp)) return { ok: true, value }
    }
    if (now) spot = now
  }
  const finalState = await evaluate(session, findTimeInput).catch(() => null)
  return { ok: false, value: String((finalState && finalState.value) || ''), message: '时间没写进去' }
}

/**
 * 读正文里的「真话题」（小红书选中的话题是 a.tiptap-topic[data-topic]）→ [{name, text}]
 * 只打了 # 没选中的只是普通文字 / span.suggestion，不算话题。
 */
async function xhsChips(session) {
  return evaluate(
    session,
    `(() => {
      const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const ed = [...document.querySelectorAll('.tiptap,[contenteditable=true]')].filter(vis)[0]
      const root = ed || document
      return [...root.querySelectorAll('a.tiptap-topic')].map((a) => {
        let name = ''
        try { name = String((JSON.parse(a.getAttribute('data-topic') || '{}') || {}).name || '') } catch (err) {}
        const text = String(a.textContent || '').replace(/\\[话题\\]#?$/g, '').trim()
        return { name, text }
      })
    })()`,
  ).catch(() => [])
}

/**
 * 把一条标签挂成小红书的话题（蓝字）。
 * 做法和抖音一致：在正文末尾打 #名字 → 等候选 → **只点时名字完全等于 #名字 的那一条** →
 * 落成 a.tiptap-topic 才算成功；没有同名候选就不挂（并回滚刚打的字符）。
 */
async function typeXhsTagChip(session, tag, step = () => {}) {
  const want = String(tag || '').replace(/^#/, '').trim()
  if (!want) return { ok: false, name: '', reason: 'empty' }
  const before = await xhsChips(session)
  if (before.some((chip) => chip.name === want)) return { ok: true, name: want, already: true }

  const focusEnd = await evaluate(
    session,
    `(() => {
      const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const ed = [...document.querySelectorAll('.tiptap,[contenteditable=true]')].filter(vis)[0]
      if (!ed) return null
      ed.scrollIntoView({ block: 'center' })
      ed.focus()
      const sel = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(ed)
      range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
      const r = ed.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom - 16) }
    })()`,
  ).catch(() => null)
  if (!focusEnd) return { ok: false, name: want, reason: 'no-editor' }
  await cdpClick(session, focusEnd.x, focusEnd.y)
  await sleep(250)
  await session.send('Input.insertText', { text: ` #${want}` }).catch(() => {})

  // 等候选浮层：只认名字完全等于「#want」的那一行
  const findCand = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const wanted = ${JSON.stringify('#' + want)}
    const nodes = [...document.querySelectorAll('span.name,[class*=name]')].filter((n) => vis(n) && String(n.textContent || '').trim() === wanted)
    if (nodes.length > 0) {
      const el = nodes[0]
      const row = el.closest('li') || el.parentElement || el
      row.scrollIntoView({ block: 'center' })
      const r = (row && row.getBoundingClientRect()) || el.getBoundingClientRect()
      return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: String(el.textContent || '').trim() }
    }
    const cands = [...document.querySelectorAll('span.name,[class*=name]')].filter((n) => vis(n) && /^#/.test(String(n.textContent || '').trim()))
      .map((n) => String(n.textContent || '').trim()).slice(0, 6)
    return { found: false, cands }
  })()`

  let pick = null
  for (let round = 0; round < 12; round += 1) {
    await sleep(400)
    const res = await evaluate(session, findCand).catch(() => null)
    if (res && res.found) { pick = res; break }
    if (res && round === 11) {
      const cands = (res.cands || []).join(' / ') || '无'
      await step(`标签「#${want}」没有完全同名的话题（候选：${cands}），这次不挂`)
      // 回滚刚打的「 #xx」，别把普通文字留在正文里
      for (let i = 0; i < 4; i += 1) {
        await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
      }
      return { ok: false, name: want, reason: 'no-same-name', cands: res.cands || [] }
    }
  }

  // 先按 Enter 接受候选（平台把高亮的候选变成话题最稳），核对名字不对再用鼠标点同名行
  let landed = false
  for (let attempt = 0; attempt < 2 && !landed; attempt += 1) {
    if (attempt === 0) {
      await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => {})
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => {})
    } else if (pick && pick.found) {
      await cdpClick(session, pick.x, pick.y)
    }
    await sleep(900)
    for (let round = 0; round < 10; round += 1) {
      const chips = await xhsChips(session)
      if (chips.some((chip) => chip.name === want)) { landed = true; break }
      await sleep(400)
    }
  }
  if (landed) {
    await step(`标签「#${want}」已挂成话题（#${want}）`)
    return { ok: true, name: want }
  }
  return { ok: false, name: want, reason: 'not-landed' }
}

/**
 * 小红书「原创声明」：内容设置里的开关（.custom-switch-card → .d-switch）。
 * 真实勾选状态看 card 里的 span.d-switch-simulator 是否带 checked /
 * 里面的 input[type=checkbox] 是否 checked（d-switch 自身class不会变，别再按 d-switch-checked 判断）。
 * 打开开关后平台会弹「原创权益」弹窗，要先勾「我已阅读」再点「声明原创」才会生效。
 */
async function xhsSetOrigin(session, step = () => {}) {
  const readSwitch = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const card = [...document.querySelectorAll('.custom-switch-card')].filter(vis).find((c) => /原创声明/.test(String(c.textContent || '')))
    if (!card) return null
    const sw = card.querySelector('.custom-switch-switch .d-switch') || card.querySelector('.d-switch')
    if (!sw) return null
    const sim = sw.querySelector('.d-switch-simulator')
    const box = sw.querySelector('input[type=checkbox]')
    const checked = (sim && /(^|\\s)checked(\\s|$)/.test(String(sim.className || ''))) || Boolean(box && box.checked)
    // 开关带 disabled 时点了不动（2026-12-10 实测：视频还在处理阶段，simulator 上挂着 disabled）
    const disabled = Boolean(sim && /(^|\\s)disabled(\\s|$)/.test(String(sim.className || '')))
    card.scrollIntoView({ block: 'center' })
    const r = sw.getBoundingClientRect()
    return { checked, disabled, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`

  // 原创权益弹窗（可能正开着）：勾「我已阅读」→ 点「声明原创」
  const settleDialog = async () => {
    for (let round = 0; round < 3; round += 1) {
      const info = await evaluate(
        session,
        `(() => {
          const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
          const modal = [...document.querySelectorAll('.d-modal,[class*=modal]')]
            .filter((m) => vis(m) && /原创|我已阅读/.test(String(m.innerText || '')))[0]
          if (!modal) return null
          const boxes = [...modal.querySelectorAll('input[type=checkbox],.d-checkbox')].filter(vis)
          const box = boxes[0] || null
          const br = box ? box.getBoundingClientRect() : null
          const btn = [...modal.querySelectorAll('button,[class*=btn]')]
            .filter((n) => vis(n) && /^(声明原创|确定|确认|同意)$/.test(String(n.textContent || '').trim()))[0]
          const r = btn ? btn.getBoundingClientRect() : null
          return {
            agreed: box ? (box.checked !== undefined ? Boolean(box.checked) : /checked/.test(String(box.className || ''))) : true,
            box: br ? { x: Math.round(br.left + br.width / 2), y: Math.round(br.top + br.height / 2) } : null,
            btn: r ? { text: String(btn.textContent || '').trim(), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null,
          }
        })()`,
      ).catch(() => null)
      if (!info) return true
      if (info.box && !info.agreed) {
        await cdpClick(session, info.box.x, info.box.y)
        await sleep(400)
      }
      if (info.btn) {
        await cdpClick(session, info.btn.x, info.btn.y)
        await sleep(900)
      } else {
        return false
      }
    }
    const stillOpen = await evaluate(
      session,
      `Boolean([...document.querySelectorAll('.d-modal,[class*=modal]')].filter((m) => { const r = m.getBoundingClientRect(); return r.width > 0 && r.height > 0 && /原创|我已阅读/.test(String(m.innerText || '')) }).length)`,
    ).catch(() => false)
    if (!stillOpen && step) step('原创声明：弹窗里勾了「我已阅读」并确认')
    return !stillOpen
  }

  // 开关是上传完成后才渲染的；而且视频还在「处理/检测」时开关会挂 disabled，点了没反应。
  // 所以先等它出现，再等它变成可点（最多 3 分钟）。
  let state = null
  for (let round = 0; round < 20; round += 1) {
    state = await evaluate(session, readSwitch).catch(() => null)
    if (state) break
    await sleep(3000)
  }
  if (!state) return { ok: false, checked: false, message: '没找到「原创声明」开关（等了 60 秒，上传可能没完成）' }
  if (state.disabled) {
    for (let round = 0; round < 20; round += 1) {
      await sleep(9000)
      state = (await evaluate(session, readSwitch).catch(() => null)) || state
      if (!state.disabled || state.checked) break
    }
    if (state.disabled && !state.checked) {
      return { ok: false, checked: false, message: '「原创声明」开关一直是灰的（平台判定这条视频不支持原创声明），这次没有勾上' }
    }
  }
  if (!state.checked) {
    await cdpClick(session, state.x, state.y)
    await sleep(1200)
    await settleDialog()
    state = (await evaluate(session, readSwitch).catch(() => null)) || state
    if (!state.checked) {
      // 坐标点偏了（页面在平滑滚动）就改成页面内点开关本身。
      await evaluate(
        session,
        `(() => {
          const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
          const card = [...document.querySelectorAll('.custom-switch-card')].filter(vis).find((c) => /原创声明/.test(String(c.textContent || '')))
          if (!card) return false
          const sw = card.querySelector('.custom-switch-switch .d-switch') || card.querySelector('.d-switch')
          const box = sw && sw.querySelector('input[type=checkbox]')
          card.scrollIntoView({ block: 'center', behavior: 'instant' })
          if (box) { box.click(); return true }
          if (sw) { sw.click(); return true }
          return false
        })()`,
      ).catch(() => null)
      await sleep(1200)
      await settleDialog()
      state = (await evaluate(session, readSwitch).catch(() => null)) || state
    }
  } else {
    // 已经是开的，但弹窗可能还挂着（上次没确认完），补一次
    await settleDialog()
    state = (await evaluate(session, readSwitch).catch(() => null)) || state
  }
  // 兜底：再点一次开关（只在还没勾时）并处理弹窗
  if (!state.checked) {
    await cdpClick(session, state.x, state.y)
    await sleep(1200)
    await settleDialog()
    state = (await evaluate(session, readSwitch).catch(() => null)) || state
  }
  if (state.checked && step) step('原创声明：已勾选')
  return { ok: Boolean(state && state.checked), checked: Boolean(state && state.checked), message: state && state.checked ? '' : '原创声明的开关没打开（可能还在上传中）' }
}

/** 清空正文编辑器（清空后重新写正文+话题，避免重复 chip）。 */
async function xhsClearEditor(session) {
  const spot = await evaluate(
    session,
    `(() => {
      const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const ed = [...document.querySelectorAll('.tiptap,.ProseMirror,[contenteditable=true],[contenteditable=""]')].filter(vis)[0]
      if (!ed) return null
      ed.scrollIntoView({ block: 'center' })
      const r = ed.getBoundingClientRect()
      return { x: Math.round(r.left + Math.min(r.width / 2, 200)), y: Math.round(r.top + r.height / 2) }
    })()`,
  ).catch(() => null)
  if (!spot) return false
  await cdpClick(session, spot.x, spot.y)
  await sleep(300)
  for (const type of ['keyDown', 'keyUp']) {
    await session.send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }).catch(() => {})
  }
  for (const type of ['rawKeyDown', 'keyUp']) {
    await session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
  }
  await sleep(400)
  const after = await xhsState(session)
  return !String((after && after.desc) || '').trim()
}

/**
 * 小红书地点：添加组件里的「添加地点」→ 弹层搜索 → 选名字最贴近的一条。
 * 入口没有/搜不到就返回 ok:false，由调用方决定是不是阻断。
 */
async function xhsSetLocation(session, keyword, step = () => {}) {
  const want = String(keyword || '').trim()
  if (!want) return { ok: false, message: '条目里没有地点' }
  // 「添加地点」在页面下方的「添加组件」里，页面没滚到那里时这一段是懒渲染的，
  // 直接查会查不到。先把「定时发布」那张卡片滚进视野（它在添加组件下面），再找。
  const scrollToComponents = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const anchor = [...document.querySelectorAll('.custom-switch-card')]
      .find((n) => vis(n) && /定时发布/.test(String(n.textContent || '')))
      || [...document.querySelectorAll('.custom-switch-card')].filter(vis).pop()
    if (!anchor) return false
    anchor.scrollIntoView({ block: 'center', behavior: 'instant' })
    return true
  })()`
  let entry = null
  // 入口文案这一版是「标记地点或标记朋友」（class setting-card-text），旧版是「添加地点」，
  // 所以按关键词匹配，不能只认一个字符串。
  const ENTRY_RE = '/^(添加地点|标记地点|标记地点或标记朋友|添加位置|地点)$/'
  const findEntry = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const re = ${ENTRY_RE}
    const leaf = [...document.querySelectorAll('*')].filter((n) => vis(n) && n.children.length === 0 && re.test(String(n.textContent || '').trim()))[0]
    if (!leaf) return null
    // 视频还在处理时这一行是 .setting-card.is-disabled：点了没反应，要等它变成可点。
    const card = leaf.closest('.setting-card')
    if (card && /is-disabled/.test(String(card.className || ''))) return null
    const row = leaf.closest('[class*=component],[class*=cell],[class*=item],[class*=btn],div') || leaf
    row.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = (row || leaf).getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label: String(leaf.textContent || '').trim() }
  })()`
  for (let attempt = 0; attempt < 30 && !entry; attempt += 1) {
    await evaluate(session, scrollToComponents).catch(() => null)
    await sleep(2000)
    entry = await evaluate(session, findEntry).catch(() => null)
  }
  if (!entry) {
    // 还是找不到：在页面内直接点那一行的祖先，跳过坐标。
    const clicked = await evaluate(
      session,
      `(() => {
        const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const re = ${ENTRY_RE}
        const leaf = [...document.querySelectorAll('*')].filter((n) => n.children.length === 0 && re.test(String(n.textContent || '').trim()))[0]
        if (!leaf) return false
        const row = leaf.closest('[class*=component],[class*=cell],[class*=item],[class*=btn]') || leaf
        row.scrollIntoView({ block: 'center', behavior: 'instant' })
        row.click()
        if (leaf.click) leaf.click()
        return true
      })()`,
    ).catch(() => false)
    if (clicked) {
      await sleep(1200)
      entry = { x: 0, y: 0, viaJs: true }
    }
  }
  if (!entry) return { ok: false, reason: 'no-entry', message: '页面上没有地点入口（添加地点 / 标记地点），可能还在上传中' }
  if (!entry.viaJs) {
    await cdpClick(session, entry.x, entry.y)
    await sleep(1200)
  }

  const findBox = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    // 点开「添加地点」后，那一行本身就变成了输入框（class 含 --color-text-title），
    // 页面里没有 placeholder 含「搜索/地点」的 input，所以按「可见 + 当前为空 + 在添加地点附近」找。
    const inputs = [...document.querySelectorAll('input')].filter(vis)
    const byPlaceholder = inputs.find((n) => /搜索|地点|位置/.test(String(n.placeholder || '')))
    if (byPlaceholder) {
      const r = byPlaceholder.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    }
    const row = inputs.find((n) => /--color-text-title/.test(String(n.className || '')) && !String(n.value || '').trim())
    if (!row) return null
    const r = row.getBoundingClientRect()
    return { x: Math.round(r.left + Math.min(r.width / 2, 120)), y: Math.round(r.top + r.height / 2) }
  })()`
  let box = null
  for (let round = 0; round < 10 && !box; round += 1) {
    box = await evaluate(session, findBox).catch(() => null)
    if (!box) await sleep(400)
  }
  if (box) {
    await cdpClick(session, box.x, box.y)
    await sleep(250)
  }
  // 用户两条要求合并（m08057 + m08178）：
  // ① 一次把「要搜的关键词」写进去，不做任何逐字删减（越删越搜不中）；
  // ② 候选一出现就选第一个——小红书返回的店名常带前后缀（「示例餐饮店」→「示例餐饮店」、
  //    「示例食品」→「端州区示例食品经营部」），名字不完全相同也照选。
  // 所以先把输入框内容整体选中再写，避免多次尝试后拼成「欢喜河悲家宴示例餐饮店」这种废串。
  const fillBox = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const el = [...document.querySelectorAll('input')].filter(vis)
      .find((n) => /--color-text-title/.test(String(n.className || '')) || /搜索|地点|位置/.test(String(n.placeholder || '')))
    if (!el) return false
    el.focus()
    el.select()
    if (el.setRangeText) { try { el.setRangeText('') } catch (error) { /* 忽略 */ } }
    return true
  })()`
  // 候选区 = 「输入框下面那块区域里，打完字之后**新出现**的行」。
  // 只靠几何范围会把「添加投票 / 添加路线 / 引用笔记」这些常驻组件行当成候选（2026-12-09 连中两次），
  // 所以打字前先记一份该区域已有文字，打完字把没见过的行当成候选。
  const regionTexts = async () => {
    const rect = await inputRect()
    if (!rect) return []
    return evaluate(
      session,
      `(() => {
        const rect = ${JSON.stringify(rect)}
        const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const midX = Math.round((rect.left + rect.right) / 2)
        const out = []
        for (const n of document.querySelectorAll('*')) {
          if (!vis(n) || n.children.length > 0) continue
          const text = String(n.textContent || '').trim()
          if (text.length < 2 || text.length > 60) continue
          const r = n.getBoundingClientRect()
          const cx = Math.round(r.left + r.width / 2)
          const cy = Math.round(r.top + r.height / 2)
          if (cy <= rect.bottom - 40 || cy > rect.bottom + 600) continue
          if (Math.abs(cx - midX) > 380) continue
          out.push(text)
        }
        return out
      })()`,
    ).catch(() => [])
  }
  const baseline = await regionTexts()
  await evaluate(session, fillBox).catch(() => false)
  for (const type of ['keyDown', 'keyUp']) {
    await session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => null)
  }
  await sleep(300)
  const countOpts = async () =>
    Number((await evaluate(session, "(() => document.querySelectorAll('.option-name,[class*=option-name]').length)()").catch(() => 0)) || 0)
  const typeByKeys = async () => {
    for (const ch of want) {
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }).catch(() => null)
      await session.send('Input.dispatchKeyEvent', { type: 'char', text: ch }).catch(() => null)
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, text: ch, unmodifiedText: ch }).catch(() => null)
      await sleep(150)
    }
  }
  // 三种打字方式依次试，哪种能把下拉叫出来就用哪种（2026-12-10 实测：只 insertText 时下拉永远是空的）：
  // ① 真实按键逐字（这一版的下拉真监听 keydown）；② 页内原生 setter + input/compositionend（受控输入）；
  // ③ 最后才用 insertText 兜底。
  await typeByKeys()
  await sleep(800)
  if ((await countOpts()) === 0) {
    const setNativeValue = `(() => {
      const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const el = [...document.querySelectorAll('input')].filter(vis)
        .find((n) => /--color-text-title|d-select_input-mirror/.test(String(n.className || '')))
      if (!el) return false
      el.focus()
      el.select()
      const text = ${JSON.stringify(want)}
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      if (setter && setter.set) setter.set.call(el, text); else el.value = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      try { el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text })) } catch (error) { /* 忽略 */ }
      return true
    })()`
    await evaluate(session, fillBox).catch(() => false)
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => null)
    }
    await sleep(150)
    await evaluate(session, setNativeValue).catch(() => false)
    await sleep(800)
  }
  if ((await countOpts()) === 0) {
    await evaluate(session, fillBox).catch(() => false)
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => null)
    }
    await sleep(150)
    await session.send('Input.insertText', { text: want }).catch(() => {})
  }

  // 关键一步（2026-12-12 实测）：上面几种打字方式在中文上经常只落进前 1~2 个字，
  // 搜索框的实际值跟发布台填的词对不上，下拉就回一堆无关的店（例如「欢喜」→ 北京欢欢喜喜…）。
  // 所以打完字必须回读输入框，值不对就「聚焦 → Ctrl+A → insertText」重来，直到和发布台完全一致。
  const readQuery = async () =>
    String(
      (await evaluate(
        session,
        `(() => {
          const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
          const el = [...document.querySelectorAll('input')].filter(vis)
            .find((n) => /--color-text-title|d-select_input-mirror/.test(String(n.className || '')))
          return el ? String(el.value || '') : ''
        })()`,
      ).catch(() => '')) || '',
    )
  const focusQueryInput = `(() => {
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const el = [...document.querySelectorAll('input')].filter(vis)
      .find((n) => /--color-text-title|d-select_input-mirror/.test(String(n.className || '')))
    if (!el) return false
    el.focus(); el.click(); el.select()
    return true
  })()`
  let query = await readQuery()
  for (let attempt = 0; attempt < 3 && normText(query) !== normText(want); attempt += 1) {
    await evaluate(session, focusQueryInput).catch(() => false)
    await sleep(150)
    for (const type of ['keyDown', 'keyUp']) {
      await session.send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => null)
    }
    await sleep(100)
    await session.send('Input.insertText', { text: want }).catch(() => null)
    await sleep(1000)
    query = await readQuery()
  }
  if (step) step(`地点搜索词：「${query || '空'}」（发布台填的是「${want}」）`)
  if (normText(query) !== normText(want)) {
    return {
      ok: false,
      reason: 'query-mismatch',
      message: `地点搜索框只写进去了「${query || '空'}」，跟发布台填的「${want}」不一致，不敢拿别的店凑数，这次不点发布`,
    }
  }
  // 小红书返回的店名常带前后缀（「示例餐饮店」→「示例餐饮店」、「示例食品」→「端州区示例食品经营部」），
  // 所以不做「完全同名」判断，优先取「包含关键词」的第一条，没有就取列表第一条。
  // 用函数声明而不是 const：下面「打字前先记一份区域文字」要用它，必须能提升。
  function inputRect() {
    return evaluate(
      session,
      `(() => {
        const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const el = [...document.querySelectorAll('input')].filter(vis)
          .find((n) => /--color-text-title/.test(String(n.className || '')) || /搜索|地点|位置/.test(String(n.placeholder || '')))
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom) }
      })()`,
    ).catch(() => null)
  }
  // 不依赖下拉的 class（平台换过 class，旧的 .d-dropdown-content 经常取不到），
  // 改成「在输入框正下方 600px、左右 ±360px 之内的可见叶子文字」——用户眼睛看到的那一列就是候选。
  const readRows = async () => {
    const rect = await inputRect()
    if (!rect) return []
    return evaluate(
      session,
      `(() => {
        const rect = ${JSON.stringify(rect)}
        const want = ${JSON.stringify(normText(want))}
        const seenBefore = new Set(${JSON.stringify(baseline.map((text) => String(text).trim()))})
        const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const inMenu = (n) => Boolean(n.closest('.menu-container,[class*=menu-panel],[class*=d-menu],[class*=sidebar]'))
        const midX = Math.round((rect.left + rect.right) / 2)
        // 只有「像地址」的才算候选：带 省/市/区/路/街/号… 或者文本里含搜索关键词。
        // 「添加投票 / 引用笔记 / 虚拟地点」这些组件行就在同一片区域，光靠几何范围会把它们当成候选。
        const looksLikePlace = (text) => /[省市区县路街号道巷村镇弄坊]/.test(text) || (Boolean(want) && text.replace(/\\s+/g, '').includes(want))
        const rows = []
        // 这一版小红书的地点下拉是「<div class="option-name">店名</div> + <div class="option-subname">地址</div>」。
        // 先按 class 收（不能用 seenBefore 过滤：上一次发布留下的页面里下拉本来就开着，会全被滤掉）。
        for (const n of document.querySelectorAll('.option-name,[class*=option-name]')) {
          if (!vis(n)) continue
          const text = String(n.textContent || '').trim()
          if (!text) continue
          const r = n.getBoundingClientRect()
          rows.push({ text, fromSelect: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })
        }
        if (rows.length > 0) {
          const seenOption = new Set()
          return rows
            .sort((a, b) => a.y - b.y)
            .filter((row) => { const key = row.text + '@' + Math.round(row.y / 4); if (seenOption.has(key)) return false; seenOption.add(key); return true })
            .slice(0, 20)
        }
        for (const n of document.querySelectorAll('*')) {
          if (!vis(n) || n.children.length > 0 || inMenu(n)) continue
          const text = String(n.textContent || '').trim()
          if (text.length < 2 || text.length > 60) continue
          if (seenBefore.has(text)) continue
          if (/^(添加地点|搜索|取消|确定|加载中|请先输入并搜索地点|请输入地点)$/.test(text)) continue
          if (/^(引用笔记|关联笔记|引用|虚拟|自定义|不显示|不出示|不展示|附近|当前|全部|更多|创建|新增)/.test(text)) continue
          if (/(引用笔记|关联笔记)/.test(text)) continue
          if (!looksLikePlace(text)) continue
          const r = n.getBoundingClientRect()
          const cx = Math.round(r.left + r.width / 2)
          const cy = Math.round(r.top + r.height / 2)
          if (cy <= rect.bottom || cy > rect.bottom + 600) continue
          if (Math.abs(cx - midX) > 360) continue
          rows.push({ text, fromSelect: false, x: cx, y: cy })
        }
        const seen = new Set()
        return rows
          .sort((a, b) => a.y - b.y)
          .filter((row) => { const key = row.text + '@' + row.y; if (seen.has(key)) return false; seen.add(key); return true })
          .slice(0, 20)
      })()`,
    ).catch(() => [])
  }
  let list = []
  for (let round = 0; round < 40; round += 1) {
    await sleep(500)
    const rows = await readRows()
    list = Array.isArray(rows) ? rows : []
    // 用户 m07518 的规矩：下拉弹出来就直接选第一个。
    // 所以只要出现「下拉里的店名行」(fromSelect) 就停；几何兜底抓到的常驻行（添加路线 等）不算数。
    if (list.some((row) => row.fromSelect)) break
    const key = normText(want)
    if (list.some((row) => { const t = normText(row.text); return key && (t.includes(key) || key.includes(t)) })) break
    if (round === 16) {
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => null)
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => null)
    }
  }
  if (list.length === 0) return { ok: false, reason: 'no-candidates', message: '地点候选是空的（搜索没有返回结果），这次按不带地点发布' }
  // 地点挑选口径（用户 m09663 明确要求）：
  // 1) 必须按「发布台填的关键词」去匹配，不能选一个只是字面像、语义不对的店（比如「欢欢喜喜…」）；
  // 2) 店名以关键词开头即算命中（「示例餐饮店」→「示例餐饮店 / 餐厅 / 营业部」都可以）；
  // 3) 匹配度低于 80% 一律不选——宁可这次不发布，也不许把地点打错。
  const LOC_MIN_SCORE = 0.8
  const simScore = (text) => {
    const a = normText(text)
    const b = normText(want)
    if (!a || !b) return 0
    if (a === b) return 1
    if (a.startsWith(b)) return 0.95
    if (a.includes(b)) return 0.9
    if (b.includes(a)) return 0.85
    const grams = (s) => {
      const out = new Set()
      for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
      return out
    }
    const ga = grams(a)
    const gb = grams(b)
    if (ga.size === 0 || gb.size === 0) return 0
    let inter = 0
    for (const g of ga) if (gb.has(g)) inter += 1
    return (2 * inter) / (ga.size + gb.size)
  }
  const JUNK_ROW = /^(添加路线|添加投票|引用笔记|关联笔记|选择群聊|添加章节|创建合集|添加内容类型声明|不显示)$/
  // 只认「下拉里的店名行」，几何兜底抓到的常驻组件行直接剔除（它们不是地点）。
  const selectRows = list.filter((row) => row.fromSelect && !JUNK_ROW.test(String(row.text || '').trim()))
  const candidates = selectRows.length > 0 ? selectRows : list.filter((row) => !JUNK_ROW.test(String(row.text || '').trim()))
  if (candidates.length === 0) {
    const preview = list.slice(0, 6).map((row) => row.text).join(' / ')
    return {
      ok: false,
      reason: 'no-candidates',
      message: `地点候选里只有功能项、没有真实地址（${preview || '无'}），这次按不带地点发布`,
    }
  }
  let best = candidates[0]
  let bestScore = simScore(best.text)
  for (const row of candidates.slice(1)) {
    const score = simScore(row.text)
    if (score > bestScore) {
      best = row
      bestScore = score
    }
  }
  if (bestScore < LOC_MIN_SCORE) {
    const preview = candidates.slice(0, 6).map((row) => `「${row.text}」${Math.round(simScore(row.text) * 100)}%`).join(' / ')
    return {
      ok: false,
      reason: 'low-match',
      message: `候选里没有匹配度 ≥80% 的地点（关键词「${want}」，候选：${preview}），按“地点必须打对”的规矩这次不点发布`,
    }
  }
  const writeBack = `(() => {
      const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const leaf = [...document.querySelectorAll('*')]
        .filter((n) => vis(n) && n.children.length === 0)
        .map((n) => String(n.textContent || '').trim())
        .filter((text) => text.length > 1 && text.length < 60 && !/^添加地点$/.test(text))
      const target = ${JSON.stringify(String(best.text || ''))}
      return leaf.find((text) => text === target) || leaf.find((text) => text.includes(target)) || ''
    })()`
  await cdpClick(session, best.x, best.y)
  await sleep(1200)
  let value = String((await evaluate(session, writeBack).catch(() => '')) || '')
  if (!value) {
    // 真实鼠标没点中时，在页面内对**同一个文本**派发一次点击（不点别的，避免点到无关条目）。
    const clicked = await evaluate(
      session,
      `(() => {
        const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const target = ${JSON.stringify(String(best.text || ''))}
        const row = [...document.querySelectorAll('*')]
          .filter((n) => vis(n) && n.children.length === 0 && String(n.textContent || '').trim() === target)[0]
        if (!row) return false
        for (const type of ['mousedown', 'mouseup', 'click']) {
          row.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }))
        }
        row.click()
        return true
      })()`,
    ).catch(() => false)
    if (clicked) {
      await sleep(1200)
      value = String((await evaluate(session, writeBack).catch(() => '')) || '')
    }
  }
  // 用户要求：只要这一行不再是「添加地点」就算设上了；但选到「引用笔记」这种功能项不算。
  if (!value || /^添加地点$/.test(value) || /(引用笔记|关联笔记|虚拟|不显示)/.test(value)) {
    return { ok: false, value, message: `点了候选「${best.text}」但还是没变成地点（页面上是「${value || '空'}」）` }
  }
  if (step) step(`地点：${value}（关键词「${want}」，取到 ${candidates.length} 条候选，选「${best.text}」，匹配度 ${Math.round(bestScore * 100)}%）`)
  return { ok: true, value, score: Math.round(bestScore * 100) }
}

export async function publishXiaohongshu({ port, item, mode = 'schedule', steps, stopBeforeClick = false, watch: watchOptions = {} }) {
  const step = (text) => steps && steps.push(text)
  const closed = await closeSiteTabs(port, 'creator.xiaohongshu.com').catch(() => 0)
  if (closed > 0) step(`先关掉 ${closed} 个上轮残留的小红书标签页`)
  const { session } = await page(port, XHS_PUBLISH, 'creator.xiaohongshu.com')
  await prepare(session)
  step('打开小红书创作服务平台')
  await goto(session, XHS_PUBLISH)
  await prepare(session)
  await sleep(1500)
  let state = await xhsState(session)
  const url = String((state && state.href) || '')
  if (/login|passport/i.test(url)) {
    return { ok: false, needsLogin: true, message: '小红书的登录状态过期了：点「打开浏览器」登录一次，然后再点发布。' }
  }
  step('打开发布页')

  // 上传页有时先给「上传视频 / 写图文」两个 tab，视频 tab 才有 file input。
  if (!state || !state.fileInputs) {
    await xhsClickText(session, '上传视频', false)
    await sleep(1500)
    state = await xhsState(session)
  }
  if (!state || !state.fileInputs) {
    return {
      ok: false,
      mode,
      message: '小红书没找到视频上传框（页面结构可能变了，或者要先点「上传视频」）',
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  step('把视频文件送进上传框')
  const sent = await setVideoFile(session, 'xiaohongshu', item.mediaPath)
  if (!sent) return { ok: false, mode, message: '小红书上传框拿到了，但文件没送进去' }

  // 等表单（标题框或编辑器）出现
  const formReady = await waitFor(
    session,
    `(() => {
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      const title = [...document.querySelectorAll('input[type=text],input:not([type])')].some((el) => visible(el) && /标题/.test(String(el.placeholder || '')))
      const editor = [...document.querySelectorAll('[contenteditable=true],[contenteditable=""],.ql-editor')].some(visible)
      return title || editor
    })()`,
    120000,
  )
  if (!formReady) {
    return {
      ok: false,
      mode,
      message: '小红书上传后没出现标题/正文（可能是上传被拒或页面变了）',
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  step('等表单出现')

  // 标题：小红书限制 20 字，超了会被截断，所以按规则只写能整段放下的。
  const fullTitle = String(item.title || '').trim()
  const shortTitle = fullTitle.length > 20 ? fullTitle.slice(0, 20) : fullTitle
  const titleFill = shortTitle ? await xhsSetInput(session, shortTitle, step) : { ok: false, value: '' }
  if (titleFill.ok) step(`填标题：${shortTitle}`)

  // 正文：只写正文，不复制标题（用户要求 m07283：内容不需要复制一样的标题）
  const descLines = []
  if (item.description) descLines.push(item.description)
  const descText = descLines.join('\n')
  const descFill = await xhsSetDesc(session, descText, step)
  if (descFill.ok) step('填正文')

  // 话题：逐条挂成蓝字话题（规则同抖音：只认完全同名的话题，没有就不挂）
  const wantedTags = (item.tags || []).map((tag) => String(tag || '').replace(/^#/, '').trim()).filter(Boolean).slice(0, 5)
  const tagResults = []
  const typeAllTags = async () => {
    for (const tag of wantedTags) {
      const res = await typeXhsTagChip(session, tag, step)
      const hit = tagResults.find((row) => row.tag === tag)
      if (hit) hit.ok = Boolean(res.ok)
      else tagResults.push({ tag, ...res })
    }
  }
  // 话题数量必须「每条恰好一次」；多挂/漏挂就把正文清空重写一遍（否则会出现重复 chip）
  const chipsExactlyOnce = async () => {
    const chips = await xhsChips(session)
    const names = chips.map((chip) => chip.name)
    return names.length === wantedTags.length && wantedTags.every((tag) => names.filter((name) => name === tag).length === 1)
  }
  await typeAllTags()
  if (wantedTags.length > 0 && !(await chipsExactlyOnce())) {
    step('话题数量不对（重复或缺失），清空正文重写一遍')
    if (await xhsClearEditor(session)) {
      await xhsSetDesc(session, descText, step)
      tagResults.length = 0
      await typeAllTags()
    }
  }

  // 「内容设置」（原创 / 定时 / 添加地点）要等上传完成后才出现，所以这些放在上传之后做。

  // 等上传完（每 10 秒复查，卡住就清障/重传）
  const watch = createWatch(session, step, {
    platform: 'xiaohongshu',
    intervalMs: watchOptions && watchOptions.intervalMs,
    mediaPath: item.mediaPath,
  })
  let lastWatchAt = 0
  for (let round = 0; round < 120; round += 1) {
    state = await xhsState(session)
    if (state && !state.uploading) break
    if (round % 20 === 19) step('上传进度：还在上传/处理中')
    if (Date.now() - lastWatchAt >= (watchOptions && watchOptions.intervalMs ? Math.max(3000, watchOptions.intervalMs) : 10000)) {
      lastWatchAt = Date.now()
      await watch.poll()
    }
    await sleep(3000)
  }
  step('视频上传完成（页面上的上传进度已经消失）')

  // 上传完成后重渲染可能清掉输入，补一次
  state = await xhsState(session)
  if (titleFill.ok && !String(state.title || '').includes(shortTitle.slice(0, 4))) {
    step('上传完成后标题被清空了，重新填一遍')
    await xhsSetInput(session, shortTitle, step)
  }
  if (descFill.ok && !String(state.desc || '').includes(descText.slice(0, 8))) {
    step('上传完成后正文被清空了，重新填一遍')
    await xhsSetDesc(session, descText, step)
  }
  // 内容设置（原创 / 地点 / 定时）要等上传完成后才出现，统一放在这里设置
  state = await xhsState(session)
  const originAfter = await xhsSetOrigin(session, step)
  // 平台有时会把这条视频的原创开关置灰（视频处理中/被判不支持），这不是我们能改的：
  // 这种情况按「平台不支持」记录，不拦发布（用户要的是「能发出去」，原创是加分项）。
  const originDisabled = /一直是灰的|不支持原创声明/.test(String((originAfter && originAfter.message) || ''))
  const originOk = Boolean(originAfter && originAfter.checked) || originDisabled
  if (!originOk) step(`原创声明没勾上：${(originAfter && originAfter.message) || '原因不明'}`)

  let locationValue = ''
  let locationSkipped = false
  if (item.location) {
    const loc = await xhsSetLocation(session, item.location, step)
    if (loc.ok) {
      locationValue = loc.value
      step(`地点：${locationValue}${loc.score ? `（匹配度 ${loc.score}）` : ''}`)
    } else {
      // 用户口径（m08696）：小红书的设置必须 100% 对上才允许点「发布」，
      // 地点没打上就不许发——宁可在窗口里停下来说清楚，也不要发出一条缺地点的笔记。
      step(`地点没设成：${loc.message || '没找到入口'}；核对没过，这次不点发布`)
      return {
        ok: false,
        mode,
        message: `小红书地点没设成（${loc.message || '没找到入口'}），按「全部设置 100% 对上才点发布」的规矩这次没有提交；页面留在窗口里，可以直接改。`,
        url: await evaluate(session, 'location.href'),
        screenshot: await shot(session),
      }
    }
  } else {
    step('条目里没填地点，这次不加地点')
  }

  let scheduledValue = ''
  if (mode === 'schedule' && item.xiaohongshuAt) {
    const timeSet = await xhsSetTime(session, item.xiaohongshuAt, step)
    scheduledValue = (timeSet && timeSet.value) || ''
    if (timeSet && timeSet.ok) step(`定时发布时间填成 ${scheduledValue}`)
    else step(`定时时间没填成：${(timeSet && timeSet.message) || '原因不明'}（页面上是「${scheduledValue || '空'}」）`)
  }
  // 上传完成后的重渲染可能把话题清掉或重复挂，按「恰好一次」对齐
  if (wantedTags.length > 0 && !(await chipsExactlyOnce())) {
    const chipsNow = await xhsChips(session)
    const namesNow = chipsNow.map((chip) => chip.name)
    const dup = wantedTags.filter((tag) => namesNow.filter((name) => name === tag).length > 1)
    const missing = wantedTags.filter((tag) => !namesNow.includes(tag))
    if (dup.length > 0) {
      step(`上传完成后话题重复了（${dup.map((tag) => `#${tag}`).join(' ')}），清空正文重写一遍`)
      if (await xhsClearEditor(session)) {
        await xhsSetDesc(session, descText, step)
        tagResults.length = 0
        await typeAllTags()
      }
    } else if (missing.length > 0) {
      step(`上传完成后话题「${missing.map((tag) => `#${tag}`).join(' ')}」没了，重新挂一次`)
      for (const tag of missing) {
        const again = await typeXhsTagChip(session, tag, step)
        const hit = tagResults.find((row) => row.tag === tag)
        if (hit) hit.ok = Boolean(again.ok)
      }
    }
  }
  // 发布前核对：逐项读回，100% 对上才点发布
  state = await xhsState(session)
  const chipsFinal = await xhsChips(session)
  const checks = []
  const failures = []
  const titleOk = !shortTitle || String(state.title || '').trim() === shortTitle
  checks.push(`标题${titleOk ? '✓' : '✗'}`)
  if (!titleOk) failures.push(`标题：应为「${shortTitle}」，页面上是「${state.title || '空'}」`)
  const descOk = !descText || normText(state.desc || '').includes(normText(descText).slice(0, 8))
  checks.push(`正文${descOk ? '✓' : '✗'}`)
  if (!descOk) failures.push(`正文：应为「${descText.slice(0, 20)}」，页面上是「${String(state.desc || '').slice(0, 30) || '空'}」`)
  if (wantedTags.length > 0) {
    const namesFinal = chipsFinal.map((chip) => chip.name)
    const missing = wantedTags.filter((tag) => !namesFinal.includes(tag))
    const dup = wantedTags.filter((tag) => namesFinal.filter((name) => name === tag).length > 1)
    const tagsOk = missing.length === 0 && dup.length === 0
    checks.push(`话题${tagsOk ? '✓' : '✗'}`)
    if (!tagsOk) {
      const got = chipsFinal.map((chip) => `#${chip.name}`).join(' ') || '空'
      const parts = []
      if (missing.length > 0) parts.push(`没挂成蓝字话题 ${missing.map((tag) => `#${tag}`).join(' ')}`)
      if (dup.length > 0) parts.push(`重复挂了 ${dup.map((tag) => `#${tag}`).join(' ')}`)
      failures.push(`话题：${parts.join('；')}（页面上是「${got}」）`)
    }
  }
  const originCheck = Boolean(originOk)
  checks.push(originDisabled ? '原创—（平台不支持，跳过）' : `原创${originCheck ? '✓' : '✗'}`)
  if (!originCheck) failures.push('声明原创：开关没有打开')
  if (item.location) {
    // 核对口径（m09663）：地点必须按关键词打对，匹配度 ≥80% 才算过
    // （「示例餐饮店」→「示例餐饮店」= 95%，选到「欢欢喜喜科技有限公司」= 13%，直接判 ✗）。
    const locKey = normText(item.location)
    const locGot = normText(locationValue)
    const locDice = (() => {
      if (!locKey || !locGot) return 0
      const grams = (s) => {
        const out = new Set()
        for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
        return out
      }
      const ga = grams(locGot)
      const gb = grams(locKey)
      if (ga.size === 0 || gb.size === 0) return 0
      let inter = 0
      for (const g of ga) if (gb.has(g)) inter += 1
      return (2 * inter) / (ga.size + gb.size)
    })()
    const locScore =
      locGot && locKey
        ? locGot === locKey
          ? 1
          : locGot.startsWith(locKey)
            ? 0.95
            : locGot.includes(locKey)
              ? 0.9
              : locKey.includes(locGot)
                ? 0.85
                : locDice
        : 0
    const locOk = Boolean(locGot) && locScore >= 0.8 && !/(引用笔记|关联笔记|添加路线|添加投票|选择群聊|不显示)/.test(locGot)
    if (locationSkipped) {
      checks.push('地点—（平台搜不到，按不带地点发布）')
    } else {
      checks.push(`地点${locOk ? '✓' : '✗'}`)
      if (!locOk) failures.push(`地点：关键词「${item.location}」，页面上是「${locationValue || '空'}」（匹配度 ${Math.round(locScore * 100)}%，低于 80% 不算过）`)
    }
  }
  if (mode === 'schedule') {
    const wantStamp = localStamp(item.xiaohongshuAt)
    const gotStamp = String(state.time || '').trim()
    const timeOk = Boolean(wantStamp) && normText(gotStamp) === normText(wantStamp)
    checks.push(`时间${timeOk ? '✓' : '✗'}`)
    if (!timeOk) failures.push(`定时时间：应为「${wantStamp || '（条目里没有时间）'}」，页面上是「${gotStamp || '空'}」`)
  }
  step(`发布前核对（${checks.length} 项）：${checks.join(' ')}`)
  if (failures.length > 0) {
    return {
      ok: false,
      mode,
      message: `小红书发布前核对没通过（${failures.map((f) => f.split('：')[0]).join('、')}），所以没有点发布；表单停在窗口里。`,
      failures,
      url: await evaluate(session, 'location.href'),
      screenshot: await shot(session),
    }
  }
  if (stopBeforeClick) {
    return {
      ok: true,
      mode,
      stopped: true,
      message: '小红书发布前核对全过，已停在点「发布」之前（试填并核对，没有提交）。',
      url: await evaluate(session, 'location.href'),
    }
  }

  step('核对 100% 对上，点「发布」')
  const settle = await clickPublishUntilDone(session, 'xiaohongshu', step, {
    clickLabel: '发布',
    intervalMs: Number(watchOptions && watchOptions.intervalMs) > 0 ? Number(watchOptions.intervalMs) : 10_000,
  })
  const ok = Boolean(settle && settle.ok)
  const toast = (settle && settle.toast) || ''
  if (ok) step(`小红书确认：${toast || '已发布'}`)
  if (ok && !stopBeforeClick) {
    const verified = await verifyOnPlatform(session, 'xiaohongshu', item, step)
    if (!verified.ok) step('小红书笔记管理还没看到这条的定时状态，稍后再刷新看一下')
  }
  return {
    ok,
    mode,
    message: ok
      ? `小红书已${mode === 'schedule' ? `定时提交（时间 ${scheduledValue}）` : '发布'}${toast ? `（${toast}）` : ''}`
      : (settle && settle.message) || '点了「发布」，但没读到小红书的回执',
    url: await evaluate(session, 'location.href'),
    screenshot: await shot(session),
  }
}

export async function status({ dir, port }) {
  const info = await version(port)
  const exe = exeOf(dir)
  const kind = kindOf(exe)
  const profile = currentProfile || (kind === 'chrome' ? DEFAULT_CHROME_PROFILE : kind === '360ChromeX' ? profileFor(dir) : DEFAULT_360_PROFILE)
  const running = await hasOurProcess(profile)
  return {
    exe,
    dir,
    port,
    profile,
    browser: kind,
    browserRunning: running,
    cdp: info ? info.Browser : '',
    tabs: info ? (await targets(port)).filter((t) => t.type === 'page').map((t) => ({ title: t.title, url: t.url })) : [],
  }
}

// 仅供联调脚本使用的内部工具（插件本身不依赖它）。
export const debug = { evaluate, waitFor, setFiles, click, shot, sleep, localStamp, prepare }
