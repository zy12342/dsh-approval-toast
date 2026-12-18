/**
 * Windows toast notifications for DeepSeek Harness.
 *
 * Approval requests show a toast with 允许一次 / 拒绝 buttons. Clicking a button
 * activates the registered `dshnotify://` protocol, which calls a small local
 * HTTP endpoint owned by this plugin and settles the approval without bringing
 * DSH to the foreground.
 *
 * The active conversation is reported by the client reporter (composer dock),
 * not guessed from the window title. While DSH is focused on that session the
 * toast is skipped because the in-app prompt is already visible; other sessions
 * still notify, including when DSH is not focused. If the toast path cannot
 * answer, the in-app dialog is composed as the fallback.
 * The two prompts are deliberately NOT shown at the same time: the browser
 * approval panel can only dismiss itself through its own answer or through the
 * tool call's AbortSignal, so answering from the toast while that panel is open
 * would leave a stale prompt on screen.
 *
 * Task completion and errors produce plain informational toasts.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['webServer']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const WSCRIPT = 'C:\\Windows\\System32\\wscript.exe'
const LAUNCH_VBS = join(PLUGIN_DIR, 'notify-launch.vbs')
const DECISION_LAUNCH_VBS = join(PLUGIN_DIR, 'decision-launch.vbs')
const CREATE_NO_WINDOW = 0x08000000
const TOAST_SCRIPT = join(PLUGIN_DIR, 'toast.ps1')
const DECISION_SCRIPT = join(PLUGIN_DIR, 'decision.ps1')
const LOGO_PATH = join(PLUGIN_DIR, 'assets', 'icon.png')
const LOGO_ICO = join(PLUGIN_DIR, 'assets', 'icon.ico')
const HERO_PATH = join(PLUGIN_DIR, 'assets', 'hero.jpg')
const APPROVAL_TIMEOUT_MS = 60000
const ACTIVE_SESSION_FRESH_MS = 60 * 1000
// Brief focus blips (clicking a notification, alt-tabbing and back) are not
// "leaving the conversation". Wait this long before showing a reminder.
const REMINDER_GRACE_MS = 1500

// Reported by the client reporter (composer dock) so we never have to guess the
// active conversation from the window title. Empty/false means "unknown", which
// deliberately falls back to showing notifications.
let activeSessionId = ''
let activeSessionFocused = false
let activeSessionAt = 0
// When the last real state change happened (not merely a heartbeat / same-state POST).
let activeStateChangedAt = 0

let openRequest = null
let openSeq = 0
let openPollLogged = false

const OPEN_TOKEN_MS = 10 * 60 * 1000
const openTokens = new Map()
const sseClients = new Set()

function cleanExpiredOpenTokens() {
  const now = Date.now()
  for (const [token, entry] of openTokens) {
    if (!entry || entry.expiresAt <= now) openTokens.delete(token)
  }
}

function broadcastOpenSession(sessionId) {
  const payload = 'data: ' + JSON.stringify({ type: 'open-session', sessionId: String(sessionId) }) + '\n\n'
  for (const client of Array.from(sseClients)) {
    try {
      client.write(payload)
    } catch (_) {
      sseClients.delete(client)
    }
  }
}

function isActiveConversation(sessionId) {
  if (!sessionId || !activeSessionId || !activeSessionFocused) return false
  if (Date.now() - activeSessionAt > ACTIVE_SESSION_FRESH_MS) return false
  return String(sessionId) === String(activeSessionId)
}

function logHost(message) {
  try {
    appendFileSync(join(tmpdir(), 'dsh-notify.log'), '[' + new Date().toISOString() + '] host ' + message + '\n', 'utf8')
  } catch (_) {
    /* logging is best-effort */
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}
/**
 * These routes are served by DSH's own web server. Only the DSH Web UI (same
 * origin) may call them; a webpage open in the browser must not be able to
 * change the reported active session or subscribe to open-session events.
 */
function isSameOriginRequest(req) {
  try {
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin') return false
    const origin = req.headers.origin
    if (origin) {
      const host = req.headers.host
      if (!host || origin === 'null') return false
      if (new URL(origin).host !== host) return false
    }
    return true
  } catch (_) {
    return false
  }
}

const TOAST_GAP_MS = 3000
const TOAST_APPROVAL_WAIT_MS = 60000
const TOAST_ADVANCE_GAP_MS = 600
const PROTOCOL = 'dshnotify'
const AUMID = 'DSH.Notify'
function run(file, args) {
  try {
    const child = spawn(file, args, { windowsHide: true, stdio: 'ignore', detached: false, creationFlags: CREATE_NO_WINDOW })
    child.on('error', () => {})
    return child
  } catch {
    return undefined
  }
}

function runPowerShell(args) {
  return run(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ...args])
}

/**
 * Run the toast script and report whether it actually displayed a toast.
 * toast.ps1 exits 0 after Show(), 5 when it deliberately skips (DSH in the
 * foreground), and non-zero on any failure; the caller falls back to the
 * in-app dialog whenever the notification path cannot answer.
 */
function psQuote(value) {
  return "'" + String(value ?? '').replace(/'/g, "''") + "'"
}

function toastCommand(args) {
  let command = '& ' + psQuote(TOAST_SCRIPT)
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]
    if (flag === '-Approval' || flag === '-Remove') {
      command += ' ' + flag
      continue
    }
    command += ' ' + flag + ' ' + psQuote(args[i + 1])
    i += 1
  }
  return command
}

function runToastScript(command, wait) {
  const scriptPath = join(tmpdir(), 'dsh-toast-' + process.pid + '-' + Date.now() + '-' + randomBytes(4).toString('hex') + '.ps1')
  try {
    writeFileSync(scriptPath, '\ufeff' + command + '\n', 'utf8')
  } catch {
    return undefined
  }
  let child
  try {
    child = spawn(WSCRIPT, ['//nologo', '//B', LAUNCH_VBS, scriptPath], {
      windowsHide: true,
      stdio: 'ignore',
      creationFlags: CREATE_NO_WINDOW,
    })
  } catch {
    try { unlinkSync(scriptPath) } catch {}
    return undefined
  }
  const cleanup = () => {
    try { unlinkSync(scriptPath) } catch {}
  }
  child.on('error', cleanup)
  if (!wait) {
    child.on('exit', cleanup)
    child.unref()
    return undefined
  }
  child.on('exit', cleanup)
  return child
}

let toastWaiters = new Map()
const cancelledTags = new Set()
let highPriorityActive = 0
let infoRunning = false
const infoQueue = []
const infoKeys = new Set()

function tagFromArgs(args) {
  const index = args.indexOf('-Tag')
  return index >= 0 ? args[index + 1] : ''
}

function valueFromArgs(args, flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? String(args[index + 1] ?? '') : ''
}

function markCancelled(tag) {
  if (!tag) return
  cancelledTags.add(tag)
  const timer = setTimeout(() => cancelledTags.delete(tag), 120000)
  if (timer && typeof timer.unref === 'function') timer.unref()
}

function advanceToast(tag) {
  const waiter = toastWaiters.get(tag)
  if (!waiter) return
  toastWaiters.delete(tag)
  waiter()
}

function runToastOnce(args, isApproval) {
  const tag = tagFromArgs(args)
  return new Promise((resolve) => {
    if (tag && cancelledTags.has(tag)) return resolve(5)
    const child = runToastScript(toastCommand(args), true)
    if (!child) return resolve(-1)
    child.on('error', () => resolve(-1))
    child.on('exit', (code) => {
      const value = code ?? -1
      if (value !== 0) return resolve(value)
      if (tag && cancelledTags.has(tag)) return resolve(value)
      if (!isApproval) {
        setTimeout(() => resolve(value), TOAST_GAP_MS)
        return
      }
      let finished = false
      let timer
      const finish = (delay) => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        if (tag) toastWaiters.delete(tag)
        setTimeout(() => resolve(value), delay)
      }
      if (tag) {
        toastWaiters.set(tag, () => finish(TOAST_ADVANCE_GAP_MS))
        timer = setTimeout(() => finish(TOAST_ADVANCE_GAP_MS), TOAST_APPROVAL_WAIT_MS)
      } else {
        setTimeout(() => resolve(value), TOAST_GAP_MS)
      }
    })
  })
}

function infoKey(args) {
  return [tagFromArgs(args), valueFromArgs(args, '-Title'), valueFromArgs(args, '-Body')].join('|')
}

function pumpInfoQueue() {
  if (infoRunning || infoQueue.length === 0) return
  infoRunning = true
  const item = infoQueue.shift()
  infoKeys.delete(item.key)
  runToastOnce(item.args, false).then(item.resolve, item.reject).finally(() => {
    infoRunning = false
    setTimeout(pumpInfoQueue, 0)
  })
}

function enqueueInfoToast(args) {
  const key = infoKey(args)
  if (infoKeys.has(key)) return Promise.resolve(5)
  infoKeys.add(key)
  return new Promise((resolve, reject) => {
    infoQueue.push({ args, key, resolve, reject })
    pumpInfoQueue()
  })
}

/**
 * Approval and question toasts bypass the info queue so they are never delayed
 * by completion/error notifications. Info toasts are shown one at a time with
 * a short gap and duplicate pending entries are dropped. A pending approval
 * does not hold the whole info queue: Windows stacks toasts independently, and
 * holding it made completion/error notices from other conversations wait up to
 * the approval's 60-second timeout.
 */
function showToastProcess(args) {
  const isApproval = args.includes('-Approval')
  const isQuestion = !isApproval && args.includes('-OpenUri')
  if (isApproval || isQuestion) {
    highPriorityActive += 1
    const task = runToastOnce(args, isApproval)
    task.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      highPriorityActive = Math.max(0, highPriorityActive - 1)
      pumpInfoQueue()
    })
    return task
  }
  return enqueueInfoToast(args)
}

function registerProtocol() {
  const command =
    `"${WSCRIPT}" //nologo //B "${DECISION_LAUNCH_VBS}" "%1"`
  try {
    run('reg', ['add', `HKCU\\Software\\Classes\\${PROTOCOL}`, '/ve', '/d', 'URL:DSH Notification', '/f'])
    run('reg', ['add', `HKCU\\Software\\Classes\\${PROTOCOL}`, '/v', 'URL Protocol', '/d', '', '/f'])
    run('reg', ['add', `HKCU\\Software\\Classes\\${PROTOCOL}\\shell\\open\\command`, '/ve', '/d', command, '/f'])
    // Windows 11 refuses toasts from processes without a registered AppUserModelId.
    run('reg', ['add', `HKCU\\Software\\Classes\\AppUserModelId\\${AUMID}`, '/v', 'DisplayName', '/d', 'DeepSeek Harness', '/f'])
    run('reg', ['add', `HKCU\\Software\\Classes\\AppUserModelId\\${AUMID}`, '/v', 'IconUri', '/d', LOGO_ICO, '/f'])
  } catch {
    // Notifications degrade to plain toasts when the protocol cannot be registered.
  }
}

function showToast({ title, body, allowUri, denyUri, openUri, tag, hero, sessionTitle, approval }) {
  const args = ['-Title', title || '', '-Body', body, '-Tag', tag || 'dsh']
  if (hero) args.push('-HeroPath', HERO_PATH)
  if (sessionTitle) args.push('-SessionTitle', sessionTitle)
  if (approval) args.push('-Approval')
  if (allowUri && denyUri) args.push('-AllowUri', allowUri, '-DenyUri', denyUri)
  if (openUri) args.push('-OpenUri', openUri)
  return showToastProcess(args).then((code) => {
    return code === 0
  })
}

function removeToast(tag) {
  markCancelled(tag)
  advanceToast(tag)
  runToastScript(toastCommand(['-Remove', '-Tag', tag]), false)
}

/**
 * Shorten display copy without cutting a sentence in the middle of a phrase.
 * Preference order: a complete sentence, then a clause boundary (comma,
 * colon, space), and only as the last resort a hard cut at the code-point
 * limit. Counting by code points keeps emoji/surrogate pairs intact.
 */
function truncate(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(value)
  if (chars.length <= limit) return value
  const head = chars.slice(0, limit)
  const sentenceEnders = new Set(['。', '！', '？', '!', '?', '；', ';'])
  const minSentence = Math.max(1, Math.floor(limit * 0.4))
  for (let i = head.length - 1; i >= minSentence - 1; i -= 1) {
    if (sentenceEnders.has(head[i])) return head.slice(0, i + 1).join('') + '…'
  }
  const clauseEnders = new Set(['，', ',', '、', '：', ':', ' ', '·', '）', ')', '】', ']'])
  const minClause = Math.max(1, Math.floor(limit * 0.5))
  for (let i = head.length - 1; i >= minClause - 1; i -= 1) {
    if (clauseEnders.has(head[i])) return head.slice(0, i).join('') + '…'
  }
  return head.join('') + '…'
}

function sessionLabel(agent) {
  try {
    const session = agent?.session
    // The durable title is the latest `session/title` event (last wins); the
    // Session object exposes no direct title property. Fold it from the log.
    if (session && typeof session.eventAt === 'function' && typeof session.seq === 'number') {
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        const event = session.eventAt(seq)
        if (event?.type === 'session/title') {
          const title = event.data?.title
          if (typeof title === 'string' && title.trim()) return title.trim().slice(0, 200)
          break
        }
      }
    }
    // Tolerate other runtime shapes (older/newer session objects).
    for (const path of [
      () => agent?.session?.header?.title,
      () => agent?.session?.title,
      () => agent?.session?.header?.name,
    ]) {
      try {
        const value = path()
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return ''
}

/**
 * True for sessions created by a subagent (child agent) rather than a normal
 * top-level conversation. Subagent notifications are intentionally silent:
 * their approvals stay in-app and their completion/error toasts are skipped.
 */
function isSubagentSession(agent) {
  try {
    const header = agent && agent.session && agent.session.header
    if (!header) return false
    if (header.origin === 'subagent') return true
    return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
  } catch {
    return false
  }
}

function approvalBody(req) {
  const lines = []
  const label = sessionLabel(req?.agent)
  if (label) lines.push(`会话：${truncate(label, 60)}`)
  lines.push(`工具：${truncate(req?.toolName || '未知工具', 40)}`)
  const reason = req?.displayReason?.zh ?? req?.displayReason?.en ?? req?.reason
  if (reason) lines.push(`内容：${truncate(reason, 160)}`)
  return lines.join('\n')
}

export const name = 'desktop-notify'

export function apply(ctx) {
  try {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'prefix',
          path: '/desktop-notify/api',
          handler: async (req, res) => {
            try {
              const url = new URL(req.url || '/', 'http://desktop-notify.internal')
              if (url.pathname.endsWith('/events')) {
                logHost('events request method=' + req.method + ' site=' + String(req.headers['sec-fetch-site'] || '') + ' origin=' + String(req.headers.origin || '') + ' cookie=' + (req.headers.cookie ? 'yes' : 'no'))
              }
              const send = (status, value) => {
                res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                res.end(JSON.stringify(value))
              }
              if (!isSameOriginRequest(req)) {
                send(403, { ok: false, error: 'forbidden' })
                return
              }
              if (url.pathname.endsWith('/active') && req.method === 'POST') {
                const body = await readJsonBody(req)
                const prevSessionId = activeSessionId
                const prevFocused = activeSessionFocused
                activeSessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
                activeSessionFocused = body.focused === true
                activeSessionAt = Date.now()
                if (prevSessionId !== activeSessionId || prevFocused !== activeSessionFocused) {
                  activeStateChangedAt = activeSessionAt
                  logHost('active session=' + String(activeSessionId) + ' focused=' + String(activeSessionFocused))
                }
                cleanExpiredOpenTokens()
                scheduleActiveReevaluate()
                armFreshTimer()
                send(200, { ok: true })
                return
              }
              if (url.pathname.endsWith('/events') && req.method === 'GET') {
                res.writeHead(200, {
                  'content-type': 'text/event-stream; charset=utf-8',
                  'cache-control': 'no-cache, no-transform',
                  connection: 'keep-alive',
                })
                res.write('retry: 3000\n\n')
                sseClients.add(res)
                logHost('sse connect clients=' + sseClients.size)
                const ping = setInterval(() => {
                  try {
                    res.write(': ping\n\n')
                  } catch (_) {
                    /* ignore */
                  }
                }, 25000)
                let closed = false
                const cleanup = () => {
                  if (closed) return
                  closed = true
                  clearInterval(ping)
                  sseClients.delete(res)
                  logHost('sse close clients=' + sseClients.size)
                }
                req.on('close', cleanup)
                res.on('close', cleanup)
                return
              }
              if (url.pathname.endsWith('/active') && req.method === 'GET') {
                send(200, { ok: true, sessionId: activeSessionId, focused: activeSessionFocused, updatedAt: activeSessionAt })
                return
              }
              if (url.pathname.endsWith('/open-request') && req.method === 'GET') {
                if (openRequest && Date.now() - openRequest.at > OPEN_TOKEN_MS) openRequest = null
                if (!openPollLogged) {
                  openPollLogged = true
                  logHost('open poll active')
                }
                send(200, { ok: true, request: openRequest })
                return
              }
              if (url.pathname.endsWith('/open-ack') && req.method === 'POST') {
                let body
                try {
                  body = await readJsonBody(req)
                } catch {
                  send(400, { ok: false, error: 'bad body' })
                  return
                }
                if (openRequest && openRequest.id === Number(body && body.id)) openRequest = null
                send(200, { ok: true })
                return
              }
              send(404, { ok: false, error: 'not found' })
            } catch (error) {
              try {
                res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ ok: false, error: String(error && error.message ? error.message : error) }))
              } catch (_) {
                /* ignore */
              }
            }
          },
        }),
      'desktop-notify: active-session route',
    )
  } catch (error) {
    try {
      ctx.logger?.warn?.('desktop-notify active-session route failed: ' + String(error && error.message ? error.message : error))
    } catch (_) {
      /* ignore */
    }
  }

  const pending = new Map()
  let port = 0
  let listening
  let disposed = false
  const runningAgents = new Map()
  // Approvals currently waiting in DSH's in-app dialog, keyed by a Symbol.
  // Each entry remembers whether a reminder toast was already shown after the
  // user left this session, so one departure reminds once.
  const inAppPending = new Map()
  // Approval toasts currently waiting for a button; entering the session they
  // belong to withdraws the toast and lets the in-app dialog take over.
  const toastApprovals = new Set()
  let reevalTimer = null
  let freshTimer = null

  function scheduleActiveReevaluate(delay = 350) {
    if (reevalTimer) clearTimeout(reevalTimer)
    reevalTimer = setTimeout(() => {
      reevalTimer = null
      reevaluateActiveState()
    }, delay)
    if (reevalTimer && typeof reevalTimer.unref === 'function') reevalTimer.unref()
  }

  function armFreshTimer() {
    if (freshTimer) clearTimeout(freshTimer)
    freshTimer = setTimeout(() => {
      freshTimer = null
      reevaluateActiveState()
    }, ACTIVE_SESSION_FRESH_MS + 250)
    if (freshTimer && typeof freshTimer.unref === 'function') freshTimer.unref()
  }

  function showApprovalReminder(item) {
    try {
      if (disposed || item.done) return
      logHost('approval reminder session=' + String(item.sessionId))
      cleanExpiredOpenTokens()
      const token = randomBytes(16).toString('hex')
      const tag = 'approval-remind-' + randomBytes(4).toString('hex')
      item.reminderTag = tag
      openTokens.set(token, { sessionId: item.sessionId, expiresAt: Date.now() + OPEN_TOKEN_MS })
      listening.then((readyPort) => {
        if (!readyPort || disposed || item.done) {
          openTokens.delete(token)
          if (item.reminderTag === tag) item.reminderTag = ''
          return
        }
        showToast({
          title: 'DSH 有待处理的审批',
          body: item.body || '有一个审批请求等待处理',
          tag,
          sessionTitle: item.sessionTitle || '',
          openUri: `dshnotify://open?port=${readyPort}&token=${token}`,
        })
      })
    } catch (_) {
      /* best effort */
    }
  }

  /**
   * Re-decide pending approvals after the visible conversation / focus moved.
   * - in-app approval: left its session (or window unfocused/stale) -> remind
   *   once with a toast whose button opens the session (no allow/deny buttons:
   *   the in-app dialog is still the answer surface).
   * - toast approval: the user focused its session -> withdraw toast and let
   *   the pending approval handler fall back to the in-app dialog.
   */
  function reevaluateActiveState() {
    try {
      const fresh = !!(activeSessionId && activeSessionFocused && Date.now() - activeSessionAt <= ACTIVE_SESSION_FRESH_MS)
      const active = fresh ? String(activeSessionId) : ''
      const awaySince = activeStateChangedAt || activeSessionAt
      let deferred = false
      for (const [, item] of inAppPending) {
        const onIt = active !== '' && String(item.sessionId) === active
        if (onIt) {
          item.reminded = false
          if (item.reminderTag) {
            try {
              removeToast(item.reminderTag)
            } catch (_) {
              /* ignore */
            }
            item.reminderTag = ''
          }
          continue
        }
        if (item.reminded) continue
        // Clicking a Windows toast briefly takes focus away from DSH. Do not
        // treat such a blip as "left the conversation": wait until the away
        // state has lasted REMINDER_GRACE_MS.
        if (awaySince && Date.now() - awaySince < REMINDER_GRACE_MS) {
          deferred = true
          continue
        }
        item.reminded = true
        showApprovalReminder(item)
      }
      if (deferred) {
        scheduleActiveReevaluate(Math.max(50, REMINDER_GRACE_MS - (Date.now() - awaySince) + 30))
      }
      if (active !== '') {
        for (const item of Array.from(toastApprovals)) {
          if (String(item.sessionId) === active) {
            try {
              logHost('approval toast withdrawn for active session=' + active)
              item.cancel()
            } catch (_) {
              /* ignore */
            }
          }
        }
      }
    } catch (_) {
      /* never let routing state break notifications */
    }
  }

  async function awaitInAppApproval(req, sessionId, next) {
    const key = Symbol('approval')
    const item = {
      sessionId,
      body: approvalBody(req),
      sessionTitle: sessionLabel(req?.agent),
      reminded: false,
      reminderTag: '',
      done: false,
    }
    inAppPending.set(key, item)
    try {
      return await next()
    } finally {
      item.done = true
      if (item.reminderTag) {
        try {
          removeToast(item.reminderTag)
        } catch (_) {
          /* ignore */
        }
        item.reminderTag = ''
      }
      inAppPending.delete(key)
    }
  }









  const server = createServer((request, response) => {
    try {
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (url.pathname === '/open') {
        const token = url.searchParams.get('token') || ''
        const entry = openTokens.get(token)
        if (!entry || entry.expiresAt <= Date.now()) {
          logHost('open token invalid or expired')
          response.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('expired')
          return
        }
        openTokens.delete(token)
        openRequest = { id: ++openSeq, sessionId: String(entry.sessionId), at: Date.now() }
        logHost('open session=' + String(entry.sessionId) + ' sse=' + sseClients.size)
        broadcastOpenSession(entry.sessionId)
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('ok')
        return
      }
      if (url.pathname !== '/decision') {
        response.writeHead(404)
        response.end()
        return
      }
      const token = url.searchParams.get('token') || ''
      const rid = url.searchParams.get('rid') || ''
      const choice = url.searchParams.get('choice') || ''
      const entry = pending.get(token)
      if (!entry || entry.rid !== rid || (choice !== 'allow' && choice !== 'deny')) {
        response.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('expired')
        return
      }
      pending.delete(token)
      clearTimeout(entry.timer)
      removeToast(entry.tag)
      entry.resolve(choice === 'allow' ? 'allowed-once' : 'rejected')
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('ok')
    } catch {
      try {
        response.writeHead(500)
        response.end()
      } catch {
        /* ignore */
      }
    }
  })

  try {
    server.on('error', () => {})
    server.listen(0, '127.0.0.1')
    listening = new Promise((resolve) => {
      server.once('listening', () => {
        try {
          port = server.address().port
        } catch {
          port = 0
        }
        resolve(port)
      })
      setTimeout(() => resolve(0), 3000)
    })
    registerProtocol()
  } catch {
    port = 0
    listening = Promise.resolve(0)
  }

  function questionText(request) {
    const questions = Array.isArray(request?.questions) ? request.questions : []
    const first = questions[0] || {}
    const raw = first.question ?? first.prompt ?? first.text ?? first.title ?? ''
    if (typeof raw === 'string' && raw.trim()) return truncate(raw.trim(), 160)
    if (questions.length > 1) return '共有 ' + questions.length + ' 个问题需要回答'
    return 'DSH 在等你回答一个问题'
  }

  function notifyQuestion(request) {
    try {
      const sessionId = request?.agent?.session?.header?.id
      if (!sessionId || isActiveConversation(sessionId)) return
      cleanExpiredOpenTokens()
      const token = randomBytes(16).toString('hex')
      openTokens.set(token, { sessionId, expiresAt: Date.now() + OPEN_TOKEN_MS })
      listening.then((readyPort) => {
        if (!readyPort || disposed) {
          openTokens.delete(token)
          return
        }
        showToast({
          title: 'DSH 需要你回答',
          body: questionText(request),
          tag: 'question-' + randomBytes(4).toString('hex'),
          sessionTitle: sessionLabel(request?.agent),
          openUri: `dshnotify://open?port=${readyPort}&token=${token}`,
        })
      })
    } catch {
      /* best effort */
    }
  }

  function notifyApproval(req) {
    let cancel = () => {}
    const promise = new Promise((resolve) => {
      if (disposed) return resolve(null)
      const token = randomBytes(16).toString('hex')
      const rid = randomBytes(8).toString('hex')
      const tag = `approval-${rid}`
      let timer
      let ended = false
      function settle(value) {
        try {
          clearTimeout(timer)
        } catch {
          /* ignore */
        }
        resolve(value)
      }
      function cleanup(value) {
        if (ended) return
        ended = true
        if (pending.get(token) === entry) pending.delete(token)
        removeToast(tag)
        settle(value)
      }
      const entry = {
        rid,
        tag,
        resolve: (outcome) => settle(outcome),
        timer: undefined,
      }
      cancel = () => cleanup(null)
      entry.timer = setTimeout(() => cleanup(null), APPROVAL_TIMEOUT_MS)
      pending.set(token, entry)
      listening.then((readyPort) => {
        if (ended || !readyPort || disposed) return cleanup(null)
        const base = `dshnotify://decision?port=${readyPort}&rid=${rid}&token=${token}`
        showToast({
          // The toast header already shows the brand name; no extra title text line.
          title: '',
          body: approvalBody(req),
          allowUri: `${base}&choice=allow`,
          denyUri: `${base}&choice=deny`,
          tag,
          hero: false,
          sessionTitle: sessionLabel(req?.agent),
          approval: true,
        }).then((shown) => {
          if (!shown) {
            cleanup(null)
          }
        })
      })
      const signal = req?.signal
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => cleanup(null)
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    return { promise, cancel: () => cancel() }
  }

  // Notification-first: the toast answers the request on its own, and the in-app
  // dialog is only composed when the notification path cannot answer (timeout,
  // aborted call, or no listener port). Showing both at once would leave a stale
  // in-app prompt behind whenever the toast won the decision: the browser panel
  // only settles through its own answer or the call's AbortSignal, so a
  // host-side early answer can never dismiss it.
  //
  // The toast script decides whether to appear: when the foreground window is
  // this request's session, the in-app UI already carries the prompt and the
  // toast is skipped; toasts for other sessions still appear.
  ctx.on(
    'approval/request',
    async (req, next) => {
      let requestSession
      let active = false
      try {
        requestSession = req?.agent?.session?.header?.id
        active = isActiveConversation(requestSession)
        logHost('approval decision request=' + String(requestSession) + ' active=' + String(activeSessionId) + ' focused=' + String(activeSessionFocused) + ' action=' + (active ? 'in-app' : 'toast'))
      } catch {
        active = false
      }
      if (isSubagentSession(req?.agent)) return await next()
      if (active) return await awaitInAppApproval(req, requestSession, next)
      const note = notifyApproval(req)
      const record = { sessionId: requestSession, cancel: note.cancel }
      toastApprovals.add(record)
      let outcome = null
      try {
        outcome = await note.promise
      } catch {
        outcome = null
      } finally {
        toastApprovals.delete(record)
      }
      if (outcome) {
        return outcome
      }
      // Toast timed out / was cancelled (e.g. the user focused this session)
      // or could not be shown: compose the in-app dialog and track it so that
      // leaving this session still produces a reminder toast.
      return await awaitInAppApproval(req, requestSession, next)
    },
    { prepend: true },
  )

  ctx.on(
    'user-questions/request',
    async (request, next) => {
      try {
        if (!isSubagentSession(request?.agent)) notifyQuestion(request)
      } catch {
        /* never block the question flow */
      }
      return await next()
    },
    { prepend: true },
  )

  ctx.on('agent/status', (payload) => {
    try {
      const agent = payload?.agent
      if (!agent) return
      // Key by session id, not by the agent object: payloads for the same
      // session may carry a fresh object, and object-keyed Sets leaked agents
      // that never became idle.
      const sessionId = agent?.session?.header?.id
      const agentKey = sessionId ? String(sessionId) : agent
      if (payload.status === 'running') {
        if (!isSubagentSession(agent)) runningAgents.set(agentKey, Date.now())
        return
      }
      if (payload.status === 'idle') {
        const wasRunning = runningAgents.delete(agentKey)
        if (!wasRunning || isSubagentSession(agent)) return
        if (isActiveConversation(sessionId)) return
        const label = sessionLabel(agent)
        showToast({
          title: 'DSH 任务完成',
          body: label ? `会话：${truncate(label, 60)}` : '当前会话已完成',
          tag: 'done' + (sessionId ? '-' + String(sessionId) : ''),
          sessionTitle: label,
        })
      }
    } catch {
      /* ignore */
    }
  })

  ctx.on('agent/error', (payload) => {
    try {
      if (isSubagentSession(payload?.agent)) return
      if (isActiveConversation(payload?.agent?.session?.header?.id)) return
      const message = payload?.error?.message ?? payload?.error ?? '未知错误'
      const sid = payload?.agent?.session?.header?.id
      showToast({
        title: 'DSH 出错了',
        body: truncate(message, 180),
        tag: 'error' + (sid ? '-' + String(sid) : ''),
        sessionTitle: payload?.agent ? sessionLabel(payload.agent) : '',
      })
    } catch {
      /* ignore */
    }
  })

  ctx.effect(() => () => {
    disposed = true
    openRequest = null
    if (reevalTimer) {
      clearTimeout(reevalTimer)
      reevalTimer = null
    }
    if (freshTimer) {
      clearTimeout(freshTimer)
      freshTimer = null
    }
    for (const [, entry] of pending) {
      try {
        clearTimeout(entry.timer)
      } catch {
        /* ignore */
      }
      try {
        removeToast(entry.tag)
      } catch {
        /* ignore */
      }
      try {
        entry.resolve(null)
      } catch {
        /* ignore */
      }
    }
    pending.clear()
    toastApprovals.clear()
    for (const [, item] of inAppPending) {
      item.done = true
      if (item.reminderTag) {
        try {
          removeToast(item.reminderTag)
        } catch (_) {
          /* ignore */
        }
      }
    }
    inAppPending.clear()
    // Close SSE clients explicitly: their ping intervals are cleared by the
    // close handler, and a re-enabled plugin must not broadcast to old pages.
    for (const client of Array.from(sseClients)) {
      sseClients.delete(client)
      try {
        client.end()
      } catch {
        /* ignore */
      }
    }
    try {
      server.close()
    } catch {
      /* ignore */
    }
  }, 'desktop-notify: lifetime')
}
