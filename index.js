/**
 * dsh-session-delete-ng 的宿主端。
 *
 * POST /_dsh-session-delete-ng/delete { sessionId }
 *
 * 仅面向 DeepSeek Harness 0.4+。确认会话空闲后，关闭本进程内由 Web 控制器
 * 打开的活会话，再调用宿主 workspaceRegistry.deleteSession（一并删除子代理
 * 会话与旁路对话），最后清理投影缓存和 spill 残留，并复查会话记录已经消失。
 *
 * 逻辑源自 GTilor/dsh-session-delete（MIT）的 0.4 宿主删除路径。
 */

import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { appendFileSync, mkdirSync } from 'node:fs'
import { createWebAgentAccess } from './web-agents.js'

const DELETE_ROUTE = '/_dsh-session-delete-ng/delete'
const SESSION_ID_RE = /^session-[0-9a-fA-F-]{36}$/
const SPILL_ROOT_RE = /^dsh-spill-[A-Za-z0-9_-]{6}$/
const SPILL_SESSION_RE = /^session-[0-9a-f]{12}$/

const dshHome = () => {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? homedir()
  return process.env.DSH_HOME ?? join(home, '.dsh')
}
const projcacheSessionsDir = () => join(dshHome(), 'storages', 'session_projcache', 'sessions')
const opLogPath = () => join(dshHome(), 'logs', 'session-delete-ng.log')
const spillBase = () => process.env.DSH_SESSION_DELETE_TMP ?? tmpdir()

const uuidOf = (sessionId) => sessionId.slice('session-'.length)
const spillSessionDirName = (sessionId) =>
  `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`

/** 写一行诊断日志。日志自己绝不能把请求搞挂，所以整段都吞异常。 */
function opLog(line) {
  try {
    mkdirSync(dirname(opLogPath()), { recursive: true })
    appendFileSync(opLogPath(), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 写不进去就算了 */
  }
}

export const name = 'session-delete-ng'
export const inject = ['agents']

/** 0.4 起宿主提供正式删除；旧版直接拒绝，本插件不再自己搬移 JSONL。 */
function hostOwnsDeletion(ctx) {
  return typeof ctx.workspaceRegistry?.deleteSession === 'function' &&
    typeof ctx.sessionPersistence?.capabilities === 'function'
}

function sessionChanging() {
  return Object.assign(new Error('会话正在打开或删除，请稍后重试'), { statusCode: 409, code: 'session-changing' })
}

function unsupportedStorage() {
  return { status: 409, body: {
    ok: false,
    code: 'unsupported-storage',
    error: '此会话没有可单独删除的 JSONL 文件。SQLite 等共享存储暂不支持删除。',
  } }
}

function unsupportedVersion() {
  return { status: 409, body: {
    ok: false,
    code: 'unsupported-version',
    error: '这个插件需要 DeepSeek Harness 0.4 及以上版本。',
  } }
}

function officialDeleteError(error) {
  const name = error?.name
  if (name === 'WorkspaceSessionDeleteUnsupportedError' || error?.code === 'SESSION_DELETE_UNSUPPORTED') {
    return Object.assign(new Error('此会话没有可单独删除的 JSONL 文件。SQLite 等共享存储暂不支持删除。'), {
      statusCode: 409, code: 'unsupported-storage',
    })
  }
  if (name === 'SessionAlreadyOwnedError') {
    return Object.assign(new Error('另一个进程正在使用这个会话，结束后可以重试'), { statusCode: 409, code: 'writer-held' })
  }
  if (name === 'WorkspaceSessionReleaseTimeoutError') {
    return Object.assign(new Error('会话仍由其他组件持有，释放后可以重试'), { statusCode: 409, code: 'session-held' })
  }
  if (name === 'WorkspaceSessionDeleteOriginError') {
    return Object.assign(new Error('子代理会话只能随创建它的会话一起删除'), { statusCode: 409, code: 'session-held' })
  }
  if (name === 'WorkspaceUnknownSessionError') return sessionChanging()
  return error
}

/** 清理宿主删除后仍可能残留的投影缓存、spill 目录等旁路数据。 */
async function eraseDeletedSideData(ctx, sessionId) {
  const sideData = await Promise.all([
    eraseProjcache(ctx.storageDomain, sessionId),
    eraseSessionDirs(spillBase(), spillSessionDirName(sessionId), SPILL_ROOT_RE),
    (async () => {
      const configured = ctx.get?.('spillStore')?.root
      return typeof configured === 'string' && isAbsolute(configured)
        ? eraseSpillSessionDirs(configured, sessionId)
        : true
    })(),
  ])
  return sideData.every(Boolean)
}

async function deleteWithHost(ctx, sessionId, live) {
  if (!hostOwnsDeletion(ctx)) return unsupportedVersion()
  if (ctx.sessionPersistence.capabilities()?.delete !== true) return unsupportedStorage()

  const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  assertIdle(ctx.agents, sessionId, activity)

  // Web 控制器仍会丢掉关闭句柄；宿主的 session-stop 只取消回合，不会释放这条活会话。
  if (!await unloadLiveSession(ctx, sessionId, live)) {
    opLog(`会话仍由其他组件持有 ${sessionId}`)
    return { status: 409, body: { ok: false, code: 'session-held', error: '会话仍由其他组件持有，释放后可以重试' } }
  }

  const stored = await ctx.sessionPersistence.stat(sessionId)
  let deletedIds = [sessionId]
  if (stored != null || stillLoaded(ctx, sessionId)) {
    try {
      deletedIds = [...await ctx.workspaceRegistry.deleteSession(sessionId)]
    } catch (error) {
      if (error?.name === 'WorkspaceSessionDeleteFailedError') {
        opLog(`未完整删除 ${sessionId}`)
        return { status: 207, body: { ok: false, partial: true } }
      }
      throw officialDeleteError(error)
    }
  }
  if (await ctx.sessionPersistence.stat(sessionId) != null || stillLoaded(ctx, sessionId)) {
    opLog(`未完整删除 ${sessionId}`)
    return { status: 207, body: { ok: false, partial: true } }
  }

  const cleaned = await Promise.all(deletedIds.map(id => eraseDeletedSideData(ctx, id)))
  if (!cleaned.every(Boolean)) {
    opLog(`未完整删除 ${sessionId}`)
    return { status: 207, body: { ok: false, partial: true } }
  }
  opLog(`已删除 ${sessionId}（连同 ${deletedIds.length} 条会话记录）`)
  return { status: 200, body: { ok: true, deletedCount: deletedIds.length } }
}

/** 宿主在真正删除前再查一次活动状态。 */
function assertIdle(agents, sessionId, activity = []) {
  const agent = agents.get(sessionId)
  const snapshot = agent?.session?.getSnapshot?.() ?? agent?.getSnapshot?.()
  if (activity.length > 0 || agent?.status === 'running' || agent?.inbox?.nextTurn?.length > 0 ||
      agent?.inbox?.nextStep?.some(message => message.source?.kind === 'user') ||
      snapshot?.running === true || snapshot?.pendingInteraction != null) {
    opLog(`会话正忙 ${sessionId}`)
    throw Object.assign(new Error('会话仍有进行中的工作，无法删除'), { statusCode: 409, code: 'session-busy' })
  }
}

/** 走 DSH 自己的拆解路径，让宿主发出会话移除事件。 */
async function unloadLiveSession(ctx, sessionId, expected) {
  const sessions = ctx.sessions
  const session = sessions.get(sessionId)
  if (session !== expected) return false
  const agent = ctx.agents.get(sessionId)
  if (agent != null) {
    const handle = ctx.sessionDeleteNgAgents.handleFor(agent)
    if (!handle || agent.session !== expected || expected == null || expected.header?.origin === 'subagent') return false
    await handle.dispose()
    return !stillLoaded(ctx, sessionId)
  }
  if (session == null) return true
  const entry = sessions.liveEntryFor?.(session)
  if (entry == null || typeof sessions.detachEntered !== 'function') return false
  sessions.detachEntered(entry)
  return sessions.get(sessionId) == null
}

function stillLoaded(ctx, sessionId) {
  return ctx.sessions.get(sessionId) != null || ctx.agents.get(sessionId) != null
}

/** 记录单项失败，让后面的清理继续，并把结果带回确认框。 */
async function cleanupStep(label, operation) {
  try {
    await operation()
    return true
  } catch (error) {
    opLog(`${label}: ${error?.message ?? error}`)
    return false
  }
}

async function readEntries(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

async function listDirectories(path) {
  const entries = await readEntries(path)
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
}

/** 在 spill 根目录中只清理目标会话的子目录。 */
async function eraseSessionDirs(root, sessionDir, parentPattern) {
  let dirs
  try {
    dirs = await listDirectories(root)
  } catch (error) {
    opLog(`目录读取失败 ${root}: ${error?.message ?? error}`)
    return false
  }

  let complete = true
  for (const dir of dirs) {
    if (parentPattern && !parentPattern.test(dir)) continue
    const target = join(root, dir, sessionDir)
    const removed = await cleanupStep(`目录删除失败 ${target}`, () => rm(target, { recursive: true, force: true }))
    if (!removed) complete = false
  }
  return complete
}

/** 直接清理自定义 spill root 下的目标会话目录。 */
async function eraseSpillSessionDirs(root, sessionId) {
  let dirs
  try {
    dirs = await listDirectories(root)
  } catch (error) {
    opLog(`spill 目录读取失败 ${root}: ${error?.message ?? error}`)
    return false
  }

  const sessionDir = spillSessionDirName(sessionId)
  let complete = true
  for (const dir of dirs) {
    if (!SPILL_SESSION_RE.test(dir) || dir !== sessionDir) continue
    const target = join(root, dir)
    const removed = await cleanupStep(`spill 目录删除失败 ${target}`, () => rm(target, { recursive: true, force: true }))
    if (!removed) complete = false
  }
  return complete
}

/** 清理投影缓存的存储域和文件，两种会话键都可能存在。 */
async function eraseProjcache(storageDomain, sessionId) {
  let table
  let complete = await cleanupStep('读取投影缓存域失败', () => {
    table = storageDomain.get('session_projcache')?.table('sessions')
  })
  for (const key of [sessionId, uuidOf(sessionId)]) {
    if (table) {
      const removed = await cleanupStep(`投影缓存记录删除失败 ${key}`, () => table.delete(key))
      if (!removed) complete = false
    }
    const file = join(projcacheSessionsDir(), `${key}.json`)
    const removed = await cleanupStep(`投影缓存文件删除失败 ${file}`, () => rm(file, { force: true }))
    if (!removed) complete = false
  }
  return complete
}

/**
 * WebServer 的已认证 peer 由 0.3+ 传入。没有 peer 时向 Connection 补一次准入：
 * 0.2.3 起提供 admit()；更早只有 requestRejection()。缺少服务时按 503 失败关闭。
 */
function hostAdmissionRejection(req, connection) {
  if (connection === undefined || connection === null) return 503
  if (typeof connection.admit === 'function') {
    try {
      const admission = connection.admit(req)
      if (admission !== null && typeof admission === 'object') {
        if ('rejection' in admission) return admission.rejection
        if ('peer' in admission) return undefined
      }
      return 503
    } catch {
      return 503
    }
  }
  if (typeof connection.requestRejection !== 'function') return 503
  try {
    return connection.requestRejection(req) ?? undefined
  } catch {
    return 503
  }
}

/** 读一个 JSON 请求体；空体当 {}。 */
async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 })
  }
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

export function apply(ctx) {
  ctx.provide('sessionDeleteNgAgents', createWebAgentAccess(ctx.agents))
  ctx.inject(['webServer', 'connection', 'sessions', 'sessionPersistence', 'storageDomain', 'workspaceRegistry'], registerDeleteRoute)
}

function registerDeleteRoute(ctx) {
  const route = {
    kind: 'exact',
    path: DELETE_ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer === undefined) {
        const rejection = hostAdmissionRejection(req, ctx.connection)
        if (rejection !== undefined) {
          return sendJson(res, rejection, {
            ok: false,
            code: 'host-admission',
            error: rejection === 401 ? '未通过宿主认证' : rejection === 403 ? '请求来源不被允许' : '宿主准入暂不可用',
          })
        }
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        return sendJson(res, 405, { ok: false, error: '请使用 POST' })
      }
      try {
        const body = await readJsonBody(req)
        const sessionId = body?.sessionId
        if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
          return sendJson(res, 400, { ok: false, error: '非法的 sessionId' })
        }
        const endDelete = ctx.sessionDeleteNgAgents.beginDelete(sessionId)
        try {
          assertIdle(ctx.agents, sessionId)
          const live = ctx.sessions.get(sessionId)
          // 新会话可能还没有文件。先让这条会话的缓冲记录落盘，再问宿主要位置。
          if (live != null) await ctx.sessions.flush(live)
          const result = await deleteWithHost(ctx, sessionId, live)
          return sendJson(res, result.status, result.body)
        } finally {
          endDelete()
        }
      } catch (error) {
        const status = Number(error?.statusCode) || 500
        const message = error instanceof Error ? error.message : String(error)
        opLog(`ERROR ${req.method} ${req.url} → ${status}: ${message}`)
        sendJson(res, status, { ok: false, code: error?.statusCode ? error.code : undefined, error: message })
      }
    },
  }

  ctx.effect(() => ctx.webServer.register(route), 'session-delete-ng: route')
  console.log(`[session-delete-ng] 删除接口已注册 ${DELETE_ROUTE}`)
  opLog('plugin activated (session-delete-ng)')
}
