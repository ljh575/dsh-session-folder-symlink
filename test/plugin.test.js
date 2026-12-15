// node --test test/
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as plugin from '../index.js'

const LINK_TYPE = process.env.SFS_LINK_TYPE ?? 'auto'
const CREATED = Date.parse('2026-12-15T10:00:00')
const SID = 'session-0e23ac5a-1958-400f-9edc-61ce6d0b48ac'

function harness(workspace, config = {}) {
  const handlers = {}
  const cwd = new Map()
  const logs = []
  const ctx = {
    logger: { info: m => logs.push(m), warn: m => logs.push(`WARN ${m}`), debug: () => {} },
    on: (name, fn) => {
      handlers[name] = fn
      return () => delete handlers[name]
    },
    effect: () => {},
    systemPrompt: { section: () => () => {} },
    workingDirectory: {
      get: s => cwd.get(s.id) ?? s.header.cwd,
      set: async (agent, path) => {
        cwd.set(agent.session.id, path)
        return path
      },
    },
  }
  const dispose = plugin.apply(ctx, { windowsLinkType: LINK_TYPE, ...config })
  const events = []
  const session = (id = SID, header = {}) => ({
    id,
    header: { id, cwd: workspace, createdAt: CREATED, ...header },
    snapshotEvents: () => events,
  })
  const s = session()
  const agent = { session: s }
  return {
    ctx, handlers, cwd, logs, dispose, s, agent, events, session,
    async firstMessage(text, sess = s) {
      return handlers['agent/pre-step']({
        agent: { session: sess },
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }],
        turn: 1, step: 1, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter' }))
    },
    async title(title, kind = 'user', sess = s) {
      const data = { title, source: { kind }, messageSeqs: [] }
      events.push({ type: 'session/title', data })
      handlers['session/event'](sess, { type: 'session/title', data })
      await settle()
    },
    async turn(type, sess = s) {
      handlers['session/event'](sess, { type, data: { turn: 1 } })
      await settle()
    },
  }
}

const settle = () => new Promise(r => setTimeout(r, 150))
const ws = () => mkdtemp(join(tmpdir(), 'sfs-'))
const list = async dir => (await readdir(dir)).sort()
const isLink = async p => (await lstat(p)).isSymbolicLink()

test('naming helpers', () => {
  assert.equal(plugin.shortId(SID), '0e23ac5a')
  assert.equal(plugin.folderName(SID, CREATED, '帮我写一个插件: a/b?', 24), '2026-12-15-0e23ac5a-帮我写一个插件 a b')
  assert.equal(plugin.folderName(SID, CREATED, '', 24), '2026-12-15-0e23ac5a')
  const prefix = plugin.expandPrefix('{date}-{id8}-', SID, CREATED)
  assert.equal(prefix, '2026-12-15-0e23ac5a-')
  const long = plugin.linkName(prefix, 'x'.repeat(200), 64)
  assert.equal(Array.from(long).length, 64)
  assert.ok(long.startsWith(prefix))
  assert.equal(Array.from(plugin.linkName(prefix, '😀'.repeat(100), 64, '-2')).length, 64)
  assert.equal(plugin.linkName('', 'CON', 64), '_CON')
  assert.equal(plugin.expandPrefix('{id8}_<x>', SID, CREATED), '0e23ac5a_x')
  assert.equal(plugin.resolveSettings({}).maxNameChars, 64)
  assert.equal(plugin.resolveSettings({}).folderSummaryChars, 36)
  assert.equal(plugin.resolveSettings({}).linkAutoTitles, false)
})

test('by default automatic titles create no link, manual renames do', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('hello')
  await h.title('Auto title', 'provider')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-hello'])
  await h.title('Manual')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-Manual', '2026-12-15-0e23ac5a-hello'])
  assert.ok(await isLink(join(workspace, '2026-12-15-0e23ac5a-Manual')))
})

test('folder on first message, links for auto and user titles, old links kept', async () => {
  const workspace = await ws()
  const h = harness(workspace, { linkAutoTitles: true })
  assert.equal(h.cwd.get(SID), undefined, 'no folder before the first message')
  assert.deepEqual(await list(workspace), [])

  await h.firstMessage('帮我写一个插件')
  const folder = h.cwd.get(SID)
  assert.equal(folder, join(workspace, '2026-12-15-0e23ac5a-帮我写一个插件'))
  assert.deepEqual(await list(folder), ['.session-folder.json', 'README.md', 'output', 'process'])
  await writeFile(join(folder, 'output', 'a.txt'), 'hi')

  await h.title('参考 dsh-per-session', 'fallback')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-帮我写一个插件'], 'fallback titles are ignored')

  await h.title('DSH 软链接插件', 'provider')
  await h.title('会话文件夹重设计')
  await h.title('Auto after pin', 'provider')
  assert.deepEqual(await list(workspace), [
    '2026-12-15-0e23ac5a-DSH 软链接插件',
    '2026-12-15-0e23ac5a-会话文件夹重设计',
    '2026-12-15-0e23ac5a-帮我写一个插件',
  ])
  const link = join(workspace, '2026-12-15-0e23ac5a-会话文件夹重设计')
  assert.ok(await isLink(link))
  assert.equal(await realpath(link), await realpath(folder))
  assert.equal(await readFile(join(link, 'output', 'a.txt'), 'utf8'), 'hi')

  await h.title('会话文件夹重设计') // idempotent
  const marker = JSON.parse(await readFile(join(folder, '.session-folder.json'), 'utf8'))
  assert.equal(marker.pinned, true)
  assert.equal(marker.links.length, 2)
  assert.equal(marker.history.length, 2)

  // Same name as the folder itself: no link.
  await h.title('帮我写一个插件')
  assert.equal((await list(workspace)).length, 3)
})

test('keepPreviousLinks=false replaces links without touching the folder', async () => {
  const workspace = await ws()
  const h = harness(workspace, { keepPreviousLinks: false, linkPrefix: '{id8}_' })
  await h.firstMessage('hello')
  const folder = h.cwd.get(SID)
  await writeFile(join(folder, 'output', 'keep.txt'), 'x')
  await h.title('First')
  await h.title('Second')
  assert.deepEqual(await list(workspace), ['0e23ac5a_Second', '2026-12-15-0e23ac5a-hello'])
  assert.equal(await readFile(join(folder, 'output', 'keep.txt'), 'utf8'), 'x')
})

test('collision gets -2 and a foreign directory is never touched', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await mkdir(join(workspace, '2026-12-15-0e23ac5a-Taken'))
  await h.firstMessage('hi')
  await h.title('Taken')
  assert.ok(await isLink(join(workspace, '2026-12-15-0e23ac5a-Taken-2')))
  assert.ok(!(await isLink(join(workspace, '2026-12-15-0e23ac5a-Taken'))))
})

test('rename before the first message is linked once the folder exists', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.title('Early name')
  assert.deepEqual(await list(workspace), [])
  await h.firstMessage('go')
  await settle()
  assert.ok(await isLink(join(workspace, '2026-12-15-0e23ac5a-Early name')))
})

test('restart reconciles missing links through the marker', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('go')
  const folder = h.cwd.get(SID)
  h.dispose()
  // A title accepted while the plugin was not running.
  h.events.push({ type: 'session/title', data: { title: 'Renamed offline', source: { kind: 'user' } } })
  const h2 = harness(workspace)
  h2.events.push(...h.events)
  h2.cwd.set(SID, folder)
  h2.handlers['agent/created']({ agent: { session: h2.s }, source: 'resume' })
  await settle()
  assert.ok(await isLink(join(workspace, '2026-12-15-0e23ac5a-Renamed offline')))
})

test('existing folder named with the session id is reused, not renamed', async () => {
  const workspace = await ws()
  const legacy = join(workspace, `2026-12-14-${SID}`)
  await mkdir(legacy)
  const h = harness(workspace)
  h.cwd.set(SID, legacy)
  h.events.push({ type: 'assistant/message', data: {} })
  await h.firstMessage('ignored')
  assert.equal(h.cwd.get(SID), legacy)
  await h.title('Legacy title')
  assert.ok(await isLink(join(workspace, '2026-12-15-0e23ac5a-Legacy title')))
  assert.ok((await list(legacy)).includes('.session-folder.json'))
})

test('skips subagents, historical sessions, and custom root works', async () => {
  const workspace = await ws()
  const h = harness(workspace, { root: 'sessions' })
  const sub = h.session('session-child', { origin: 'subagent' })
  await h.firstMessage('x', sub)
  assert.equal(h.cwd.get('session-child'), undefined)
  const old = h.session('session-old11111')
  h.events.push({ type: 'assistant/message', data: {} })
  await h.firstMessage('x', old)
  assert.equal(h.cwd.get('session-old11111'), undefined)
  h.events.length = 0
  await h.firstMessage('rooted')
  assert.equal(h.cwd.get(SID), join(workspace, 'sessions', '2026-12-15-0e23ac5a-rooted'))
})

test.after(async () => {})

const failingLink = async () => {
  throw Object.assign(new Error('symlink not permitted'), { code: 'EPERM' })
}

test('titleMode=rename renames the folder and moves the working directory', async () => {
  const workspace = await ws()
  const h = harness(workspace, { titleMode: 'rename' })
  await h.firstMessage('hello')
  const first = h.cwd.get(SID)
  await writeFile(join(first, 'output', 'a.txt'), 'hi')
  await h.title('Renamed')
  const renamed = join(workspace, '2026-12-15-0e23ac5a-Renamed')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-Renamed'])
  assert.equal(h.cwd.get(SID), renamed)
  assert.ok(!(await isLink(renamed)))
  assert.equal(await readFile(join(renamed, 'output', 'a.txt'), 'utf8'), 'hi')
  await h.title('Second')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-Second'])
  const marker = JSON.parse(await readFile(join(workspace, '2026-12-15-0e23ac5a-Second', '.session-folder.json'), 'utf8'))
  assert.equal(marker.folder, '2026-12-15-0e23ac5a-Second')
  assert.equal(marker.history.at(-1).from, '2026-12-15-0e23ac5a-Renamed')
})

test('symlink failure falls back to renaming; renameFallback=false does not', async () => {
  const original = plugin.testing.createLink
  plugin.testing.createLink = failingLink
  try {
    const workspace = await ws()
    const h = harness(workspace)
    await h.firstMessage('hello')
    await h.title('Fallback')
    assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-Fallback'])
    assert.equal(h.cwd.get(SID), join(workspace, '2026-12-15-0e23ac5a-Fallback'))

    const workspace2 = await ws()
    const h2 = harness(workspace2, { renameFallback: false })
    await h2.firstMessage('hello')
    await h2.title('No fallback')
    assert.deepEqual(await list(workspace2), ['2026-12-15-0e23ac5a-hello'])
    assert.ok(h2.logs.some(line => line.startsWith('WARN')))
  } finally {
    plugin.testing.createLink = original
  }
})

test('renames wait for the running turn to end', async () => {
  const workspace = await ws()
  const h = harness(workspace, { titleMode: 'rename' })
  await h.turn('turn/start')
  await h.firstMessage('hello')
  await h.title('Later')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-hello'])
  await h.turn('turn/end')
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-Later'])
  assert.equal(h.cwd.get(SID), join(workspace, '2026-12-15-0e23ac5a-Later'))
})
