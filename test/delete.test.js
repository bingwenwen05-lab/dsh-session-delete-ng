import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../index.js'
import { apply as bindWebAgents } from '../web-agents.js'

const target = 'session-11111111-1111-4111-8111-111111111111'
const sibling = 'session-22222222-2222-4222-8222-222222222222'
const child = 'session-33333333-3333-4333-8333-333333333333'

const spillDirName = sessionId => `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`

async function writeLog(path, text) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-delete-ng-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const home = join(dir, 'home')
  const spillRoot = join(dir, 'tmp')
  const customSpill = join(dir, 'custom-spill')
  for (const [key, value] of Object.entries({ DSH_HOME: home, DSH_SESSION_DELETE_TMP: spillRoot })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const root = join(home, 'sessions')
  const log = id => join(root, 'project', id, 'session.v4.jsonl')
  await writeLog(log(target), 'target history')
  await writeLog(log(child), 'subagent history')
  await writeLog(log(sibling), 'sibling history')

  const workspace = {
    sessionIds: [target, child, sibling],
    detachSession(id) { this.sessionIds = this.sessionIds.filter(member => member !== id) },
  }
  const live = new Map()
  const agents = new Map()
  const projcacheRecords = new Map([[target, 'target projection']])
  const registry = {
    [Symbol.for('cordis.extend')](methods) { return Object.assign(Object.create(this), methods) },
    get: id => agents.get(id),
    set: (id, agent) => agents.set(id, agent),
    async create({ sessionId }) {
      const agent = { id: sessionId, session: { id: sessionId, header: { id: sessionId } }, status: 'idle' }
      agents.set(sessionId, agent)
      live.set(sessionId, agent.session)
      return { agent, async dispose() { live.delete(sessionId); agents.delete(sessionId) } }
    },
    resume({ resumeSessionId }) { return registry.create({ sessionId: resumeSessionId }) },
    createFromData(data) { return registry.create({ sessionId: data.header.id }) },
  }
  let route
  const ctx = {
    effect(effect) { effect() },
    provide(name, value) { this[name] = value },
    inject(_services, register) { register(this) },
    webServer: { register(value) { route = value } },
    connection: { admit: () => ({ peer: {} }) },
    get(name) { return name === 'spillStore' ? { root: customSpill } : undefined },
    waterfall: (_event, _request, next) => next(),
    agents: registry,
    sessions: {
      get: id => live.get(id),
      flush: async () => true,
      liveEntryFor: session => session,
      detachEntered: session => live.delete(session.id),
    },
    sessionPersistence: {
      config: { root },
      async open() { throw new Error('the 0.4 flow must not open the JSONL history itself') },
      async stat(id) {
        try { await access(log(id)) } catch (error) {
          if (error.code === 'ENOENT') return undefined
          throw error
        }
        return { header: { id }, location: { kind: 'jsonl', path: log(id) } }
      },
      capabilities: () => ({ delete: true }),
    },
    workspaceRegistry: {
      list: () => [workspace],
      unpinSession() {},
      unarchiveSession() {},
      async deleteSession(id) {
        const deleted = id === target ? [target, child] : [id]
        for (const member of deleted) {
          await rm(dirname(log(member)), { recursive: true, force: true })
          workspace.detachSession(member)
        }
        return deleted
      },
    },
    storageDomain: new Map([
      ['session_projcache', { table: () => projcacheRecords }],
    ]),
  }
  // 主插件提供共享的 web-agent 访问对象；隔离作用域内的 web-agents 插件
  // 再把自己的 wrapped registry 提供为 `agents`。
  apply(ctx)
  const web = Object.create(ctx)
  bindWebAgents(web)
  const webRegistry = web.agents
  async function request({ method = 'POST', body = JSON.stringify({ sessionId: target }), peer } = {}) {
    const req = Readable.from(body === undefined || body === '' ? [] : [Buffer.from(body)])
    req.method = method
    req.url = route.path
    req.headers = { host: '127.0.0.1:3080' }
    const headers = {}
    const res = {
      setHeader(name, value) { headers[name] = value },
      end(json) { this.body = json === undefined ? undefined : JSON.parse(json) },
    }
    await route.handler(req, res, peer)
    return { status: res.statusCode, headers, body: res.body }
  }
  async function remove(sessionId = target, peer) {
    const result = await request({ body: JSON.stringify({ sessionId }), peer })
    return { status: result.status, ...result.body }
  }
  return { dir, ctx, home, live, agents, log, request, remove, workspace, webRegistry, registry, spillRoot, customSpill, projcacheRecords }
}

test('host admission rejection prevents deletion before touching history', async t => {
  const { ctx, log, remove, workspace } = await fixture(t)
  ctx.connection = { admit: () => ({ rejection: 403 }) }
  assert.deepEqual(await remove(), {
    status: 403,
    ok: false,
    code: 'host-admission',
    error: '请求来源不被允许',
  })
  assert.deepEqual(workspace.sessionIds, [target, child, sibling])
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('a missing connection service fails closed', async t => {
  const { ctx, log, remove } = await fixture(t)
  delete ctx.connection
  assert.deepEqual(await remove(), {
    status: 503,
    ok: false,
    code: 'host-admission',
    error: '宿主准入暂不可用',
  })
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('a peer admitted by WebServer skips duplicate connection admission', async t => {
  const { ctx, remove } = await fixture(t)
  ctx.connection = { admit: () => { throw new Error('must not be called') } }
  assert.equal((await remove(target, {})).status, 200)
})

test('rejects non-POST, malformed JSON and invalid session ids', async t => {
  const { log, request, remove } = await fixture(t)
  const get = await request({ method: 'GET' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')
  const badJson = await request({ body: '{not json' })
  assert.equal(badJson.status, 400)
  const empty = await request({ body: '' })
  assert.equal(empty.status, 400)
  assert.equal((await remove('not-a-session')).status, 400)
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('deletes the session through the host API, closes the Web agent and cleans side data', async t => {
  const { ctx, live, log, remove, workspace, webRegistry, spillRoot, customSpill, projcacheRecords, dir } = await fixture(t)
  const handle = await webRegistry.resume({ resumeSessionId: target })
  const dispose = t.mock.method(handle, 'dispose')
  const hostDelete = t.mock.method(ctx.workspaceRegistry, 'deleteSession')

  const targetSpill = join(spillRoot, 'dsh-spill-abc123', spillDirName(target), 'tool-result.spill')
  const siblingSpill = join(spillRoot, 'dsh-spill-abc123', spillDirName(sibling), 'keep.spill')
  const customSpillFile = join(customSpill, spillDirName(target), 'custom.spill')
  const cacheFile = join(dir, 'home', 'storages', 'session_projcache', 'sessions', `${target}.json`)
  for (const file of [targetSpill, siblingSpill, customSpillFile, cacheFile]) await writeLog(file, 'x')

  assert.deepEqual(await remove(), { status: 200, ok: true, deletedCount: 2 })
  assert.equal(dispose.mock.callCount(), 1)
  assert.equal(hostDelete.mock.callCount(), 1)
  assert.equal(live.has(target), false)
  assert.deepEqual(workspace.sessionIds, [sibling])
  await assert.rejects(readFile(log(target)), { code: 'ENOENT' })
  await assert.rejects(readFile(log(child)), { code: 'ENOENT' })
  assert.equal(await readFile(log(sibling), 'utf8'), 'sibling history')
  await assert.rejects(access(targetSpill), { code: 'ENOENT' })
  await assert.rejects(access(customSpillFile), { code: 'ENOENT' })
  await assert.rejects(access(cacheFile), { code: 'ENOENT' })
  assert.equal(await readFile(siblingSpill, 'utf8'), 'x')
  assert.equal(projcacheRecords.has(target), false)
})

test('a busy Web agent is refused before host deletion', async t => {
  const { ctx, log, remove, workspace, webRegistry } = await fixture(t)
  const handle = await webRegistry.resume({ resumeSessionId: target })
  handle.agent.status = 'running'
  const deleted = t.mock.method(ctx.workspaceRegistry, 'deleteSession')
  assert.equal((await remove()).code, 'session-busy')
  assert.equal(deleted.mock.callCount(), 0)
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
  assert.deepEqual(workspace.sessionIds, [target, child, sibling])
})

test('a pending interaction or outstanding activity blocks deletion', async t => {
  const { ctx, log, remove, agents, webRegistry } = await fixture(t)
  const handle = await webRegistry.resume({ resumeSessionId: target })
  handle.agent.session.getSnapshot = () => ({ running: false, pendingInteraction: { id: 'approval-1' } })
  assert.equal((await remove()).code, 'session-busy')

  handle.agent.session.getSnapshot = () => ({ running: false, pendingInteraction: null })
  ctx.waterfall = async () => [{ sessionId: target }]
  assert.equal((await remove()).code, 'session-busy')
  assert.equal(agents.get(target), handle.agent)
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('a session held by another owner is preserved', async t => {
  const { ctx, log, remove, workspace } = await fixture(t)
  const session = { id: target }
  ctx.sessions.get = id => (id === target ? session : undefined)
  ctx.agents.set(target, { status: 'idle', session })
  const result = await remove()
  assert.equal(result.status, 409)
  assert.equal(result.code, 'session-held')
  assert.deepEqual(workspace.sessionIds, [target, child, sibling])
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('a disposal failure or an agent still registered after disposal preserves the history', async t => {
  const { ctx, log, remove, workspace, webRegistry } = await fixture(t)
  const handle = await webRegistry.resume({ resumeSessionId: target })
  t.mock.method(handle, 'dispose', async () => { throw new Error('cannot dispose') })
  const result = await remove()
  assert.equal(result.status, 500)
  assert.equal(result.ok, false)
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
  assert.deepEqual(workspace.sessionIds, [target, child, sibling])

  const handle2 = await webRegistry.resume({ resumeSessionId: target })
  t.mock.method(handle2, 'dispose', async () => {})
  const kept = await remove()
  assert.equal(kept.code, 'session-held')
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('shared storage is refused before unloading the live session', async t => {
  const { ctx, live, log, remove, workspace, webRegistry } = await fixture(t)
  await webRegistry.resume({ resumeSessionId: target })
  ctx.sessionPersistence.capabilities = () => ({ delete: false })
  const result = await remove()
  assert.equal(result.status, 409)
  assert.equal(result.code, 'unsupported-storage')
  assert.equal(live.has(target), true)
  assert.deepEqual(workspace.sessionIds, [target, child, sibling])
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('missing host deletion APIs report an unsupported version instead of touching history', async t => {
  const { ctx, log, remove, workspace } = await fixture(t)
  delete ctx.workspaceRegistry.deleteSession
  const result = await remove()
  assert.equal(result.status, 409)
  assert.equal(result.code, 'unsupported-version')
  assert.deepEqual(workspace.sessionIds, [target, child, sibling])
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
})

test('maps host writer lock and release timeout to retryable refusals', async t => {
  const { ctx, log, remove, workspace } = await fixture(t)
  const original = ctx.workspaceRegistry.deleteSession

  ctx.workspaceRegistry.deleteSession = async () => {
    throw Object.assign(new Error('already owned'), { name: 'SessionAlreadyOwnedError' })
  }
  assert.equal((await remove()).code, 'writer-held')

  ctx.workspaceRegistry.deleteSession = async () => {
    throw Object.assign(new Error('release timed out'), { name: 'WorkspaceSessionReleaseTimeoutError' })
  }
  assert.equal((await remove()).code, 'session-held')

  ctx.workspaceRegistry.deleteSession = original
  assert.equal((await remove()).status, 200)
  assert.equal(await readFile(log(sibling), 'utf8'), 'sibling history')
  assert.deepEqual(workspace.sessionIds, [sibling])
})

test('reports a partial host deletion and succeeds on retry', async t => {
  const { ctx, log, remove, workspace } = await fixture(t)
  const removeHistory = ctx.workspaceRegistry.deleteSession
  ctx.workspaceRegistry.deleteSession = async () => {
    throw Object.assign(new Error('history remained'), { name: 'WorkspaceSessionDeleteFailedError' })
  }
  assert.deepEqual(await remove(), { status: 207, ok: false, partial: true })
  assert.equal(await readFile(log(target), 'utf8'), 'target history')
  ctx.workspaceRegistry.deleteSession = removeHistory
  assert.equal((await remove()).status, 200)
  await assert.rejects(readFile(log(target)), { code: 'ENOENT' })
  assert.deepEqual(workspace.sessionIds, [sibling])
})

test('a record that reappears after host deletion yields a partial result', async t => {
  const { ctx, log, remove } = await fixture(t)
  const stat = ctx.sessionPersistence.stat
  let restoreOnce = true
  ctx.sessionPersistence.stat = async id => {
    const stored = await stat(id)
    if (stored || !restoreOnce) return stored
    restoreOnce = false
    await writeLog(log(id), 'late write')
    return stat(id)
  }
  assert.deepEqual(await remove(), { status: 207, ok: false, partial: true })
  assert.equal(await readFile(log(target), 'utf8'), 'late write')
  assert.equal((await remove()).status, 200)
  await assert.rejects(readFile(log(target)), { code: 'ENOENT' })
})

test('side-data cleanup failure is reported as partial', async t => {
  const { ctx, remove, projcacheRecords } = await fixture(t)
  const originalDelete = projcacheRecords.delete
  projcacheRecords.delete = () => { throw new Error('storage domain is read-only') }
  t.after(() => { projcacheRecords.delete = originalDelete })
  assert.deepEqual(await remove(), { status: 207, ok: false, partial: true })
})

test('a new live session flushes its buffered history before deletion', async t => {
  const { ctx, live, log, remove } = await fixture(t)
  await rm(dirname(log(target)), { recursive: true })
  const session = { id: target, header: { id: target } }
  live.set(target, session)
  const flush = t.mock.method(ctx.sessions, 'flush', async current => {
    assert.equal(current, session)
    await writeLog(log(current.id), 'buffered history')
    return true
  })
  assert.equal((await remove()).status, 200)
  assert.equal(flush.mock.callCount(), 1)
  assert.equal(live.has(target), false)
  await assert.rejects(readFile(log(target)), { code: 'ENOENT' })
})

test('overlapping requests cannot both start deleting the same session', async t => {
  const { ctx, remove } = await fixture(t)
  const checking = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const waterfall = ctx.waterfall
  ctx.waterfall = async (...args) => {
    ctx.waterfall = waterfall
    checking.resolve()
    await resume.promise
    return waterfall(...args)
  }
  const first = remove()
  let duplicate
  try {
    const reachedCheck = await Promise.race([checking.promise.then(() => true), first.then(() => false)])
    assert.ok(reachedCheck, 'the first request reaches the activity check')
    duplicate = await remove()
  } finally {
    resume.resolve()
  }
  assert.equal((await first).status, 200)
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.code, 'session-changing')
})
