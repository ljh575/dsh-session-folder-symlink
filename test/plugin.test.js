// node --test test/
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as plugin from '../index.js'

const LINK_TYPE = process.env.SFS_LINK_TYPE ?? 'auto'
const CREATED = Date.parse('2026-12-15T10:00:00')
const SID = 'session-0e23ac5a-1958-400f-9edc-61ce6d0b48ac'
const BASE = '20261215-0e23ac5a'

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

const settle = () => new Promise(r => setTimeout(r, 250))
const ws = () => mkdtemp(join(tmpdir(), 'sfs-'))
const list = async dir => (await readdir(dir)).sort()
const isLink = async p => (await lstat(p)).isSymbolicLink()
const exists = async p => {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}
const readMarker = async folder => JSON.parse(await readFile(join(folder, '.session-folder.json'), 'utf8'))
async function waitForMarker(folder, predicate = () => true, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await readMarker(folder)
      if (predicate(last)) return last
    } catch {}
    await new Promise(r => setTimeout(r, 25))
  }
  return last
}
async function waitForPath(p, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await lstat(p)
      return true
    } catch {
      await new Promise(r => setTimeout(r, 25))
    }
  }
  return false
}
async function waitUntil(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise(r => setTimeout(r, 25))
  }
  return false
}

test('naming helpers', () => {
  assert.equal(plugin.shortId(SID), '0e23ac5a')
  assert.equal(plugin.folderName(SID, CREATED), BASE)
  const prefix = plugin.expandPrefix('{date}-{id8}-', SID, CREATED)
  assert.equal(prefix, BASE + '-')
  const long = plugin.linkName(prefix, 'x'.repeat(200), 64)
  assert.equal(Array.from(long).length, 64)
  assert.ok(long.startsWith(prefix))
  assert.equal(Array.from(plugin.linkName(prefix, '😀'.repeat(100), 64, '-2')).length, 64)
  assert.equal(plugin.linkName('', 'CON', 64), '_CON')
  assert.equal(plugin.expandPrefix('{id8}_<x>', SID, CREATED), '0e23ac5a_x')
  assert.equal(plugin.resolveSettings({}).dateFormat, 'YYYYMMDD')
  assert.equal(plugin.formatDate(CREATED, 'YYYYMMDD'), '20261215')
  assert.equal(plugin.formatDate(CREATED, 'YY.MM.DD HH:mm:ss'), '26.12.15 10:00:00')
  assert.equal(plugin.formatDate(CREATED, 'YYYY年MM月DD日'), '2026年12月15日')
  assert.equal(plugin.expandPrefix('{date}-{id8}-', SID, CREATED, 'YYYY_MM_DD'), '2026_12_15-0e23ac5a-')
  assert.equal(plugin.expandPrefix('{date:YYYYMMDD-HHmmss}-{id8}-', SID, CREATED), '20261215-100000-0e23ac5a-')
  assert.equal(plugin.expandPrefix('{yyyy}-{mm}-{dd}-{id8}-', SID, CREATED), '2026-12-15-0e23ac5a-')
  assert.equal(plugin.folderName(SID, CREATED, 'YYYY-MM-DD'), '2026-12-15-0e23ac5a')
  assert.equal(plugin.resolveSettings({}).maxNameChars, 96)
  assert.equal(plugin.resolveSettings({}).linkAutoTitles, false)
  assert.equal(plugin.resolveSettings({}).folderSummaryChars, undefined)
  assert.equal(plugin.fallbackTitle('one two three four five six'), 'one two three four five')
  assert.equal(plugin.fallbackTitle('  hello\n  world  '), 'hello world')
  assert.equal(plugin.fallbackTitle(''), '')
  assert.equal(plugin.fallbackTitle('中'.repeat(30)), '中'.repeat(13))
  assert.equal(plugin.isForkAutoTitle('Test (1)', 'Test'), true)
  assert.equal(plugin.isForkAutoTitle('Test （2）', 'Test'), true)
  assert.equal(plugin.isForkAutoTitle('Test (2)', 'Test (1)'), true)
  assert.equal(plugin.isForkAutoTitle('Test (1)', 'Test (1)'), false)
  assert.equal(plugin.isForkAutoTitle('Test copy', 'Test'), false)
  assert.equal(plugin.isForkAutoTitle('Other (1)', 'Test'), false)
})

test('first message folder uses the clipped first message; the first summary title renames the real folder', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  assert.equal(h.cwd.get(SID), undefined, 'no folder before the first message')
  assert.deepEqual(await list(workspace), [])

  await h.firstMessage('帮我写一个插件')
  const provisional = join(workspace, `${BASE}-帮我写一个插件`)
  assert.equal(h.cwd.get(SID), provisional)
  assert.deepEqual(await list(workspace), [`${BASE}-帮我写一个插件`])
  assert.deepEqual(await list(provisional), ['.session-folder.json', 'README.md', 'output', 'process'])
  await writeFile(join(provisional, 'output', 'a.txt'), 'hi')

  await h.title('帮我写一个插件', 'fallback')
  assert.deepEqual(await list(workspace), [`${BASE}-帮我写一个插件`], 'matching fallback title keeps the initial name')

  await h.title('会话文件夹插件支持重命名软链接', 'provider')
  const named = join(workspace, `${BASE}-会话文件夹插件支持重命名软链接`)
  assert.deepEqual(await list(workspace), [`${BASE}-会话文件夹插件支持重命名软链接`])
  assert.equal(h.cwd.get(SID), named)
  assert.ok(!(await isLink(named)), 'summary title is a real directory, not a link')
  assert.equal(await readFile(join(named, 'output', 'a.txt'), 'utf8'), 'hi')
  let marker = await waitForMarker(named, m => m.namedTitle === '会话文件夹插件支持重命名软链接' && m.links.length === 0)
  assert.equal(marker.namedTitle, '会话文件夹插件支持重命名软链接')
  assert.equal(marker.naming, 'title')
  assert.equal(marker.links.length, 0)

  await h.title('手工标题')
  const link = join(workspace, `${BASE}-手工标题`)
  assert.ok(await isLink(link))
  assert.equal(await realpath(link), await realpath(named), 'later rename links the real folder')
  assert.equal(h.cwd.get(SID), named, 'working directory stays the real folder')
  assert.equal(await readFile(join(link, 'output', 'a.txt'), 'utf8'), 'hi')

  await h.title('手工标题') // idempotent
  marker = await waitForMarker(named, m => m.pinned === true && m.links.length === 1)
  assert.equal(marker.pinned, true)
  assert.equal(marker.links.length, 1)
  assert.equal(marker.history.length, 2)

  // Renaming back to the folder's own title never makes a link with that name.
  await h.title('会话文件夹插件支持重命名软链接')
  assert.deepEqual(await list(workspace), [`${BASE}-会话文件夹插件支持重命名软链接`, `${BASE}-手工标题`])
})

test('provider updates create links when linkAutoTitles=true, later renames keep old links', async () => {
  const workspace = await ws()
  const h = harness(workspace, { linkAutoTitles: true })
  await h.firstMessage('帮我写一个插件')
  await h.title('Alpha', 'provider')
  const named = join(workspace, `${BASE}-Alpha`)
  assert.ok(!(await isLink(named)))
  await h.title('Beta', 'provider')
  const beta = join(workspace, `${BASE}-Beta`)
  assert.ok(await isLink(beta))
  assert.equal(await realpath(beta), await realpath(named))
  assert.equal(h.cwd.get(SID), named)

  await h.title('Gamma')
  await h.title('Delta')
  const names = await list(workspace)
  assert.deepEqual(names, [
    `${BASE}-Alpha`,
    `${BASE}-Beta`,
    `${BASE}-Delta`,
    `${BASE}-Gamma`,
  ])
  assert.ok(await isLink(join(workspace, `${BASE}-Gamma`)))
  assert.ok(await isLink(join(workspace, `${BASE}-Delta`)))
  assert.equal(await realpath(join(workspace, `${BASE}-Delta`)), await realpath(named))
})

test('by default automatic titles after naming create no link, manual renames do', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('hello')
  await h.title('Auto title', 'provider')
  assert.deepEqual(await list(workspace), [`${BASE}-Auto title`])
  assert.ok(!(await isLink(join(workspace, `${BASE}-Auto title`))))
  await h.title('Auto two', 'provider')
  assert.deepEqual(await list(workspace), [`${BASE}-Auto title`])
  await h.title('Manual')
  assert.deepEqual(await list(workspace), [`${BASE}-Auto title`, `${BASE}-Manual`])
  assert.ok(await isLink(join(workspace, `${BASE}-Manual`)))
})

test('keepPreviousLinks=false replaces links without touching the folder', async () => {
  const workspace = await ws()
  const h = harness(workspace, { keepPreviousLinks: false, linkPrefix: '{id8}_' })
  await h.firstMessage('hello')
  await h.title('First')
  assert.deepEqual(await list(workspace), ['0e23ac5a_First'])
  const folder = h.cwd.get(SID)
  await writeFile(join(folder, 'output', 'keep.txt'), 'x')
  await h.title('Second')
  await h.title('Third')
  assert.deepEqual(await list(workspace), ['0e23ac5a_First', '0e23ac5a_Third'])
  const third = join(workspace, '0e23ac5a_Third')
  assert.ok(await isLink(third))
  assert.equal(await realpath(third), await realpath(folder))
  assert.equal(await readFile(join(folder, 'output', 'keep.txt'), 'utf8'), 'x')
})

test('collision gets -2 and a foreign directory is never touched', async () => {
  const workspace = await ws()
  await mkdir(join(workspace, `${BASE}-Taken`))
  const h = harness(workspace)
  await h.firstMessage('hi')
  await h.title('Taken')
  const target = join(workspace, `${BASE}-Taken-2`)
  assert.ok(!(await isLink(target)), 'renamed real folder, not a link')
  assert.equal(h.cwd.get(SID), target)
  assert.ok(!(await isLink(join(workspace, `${BASE}-Taken`))))
  assert.deepEqual(await list(workspace), [`${BASE}-Taken`, `${BASE}-Taken-2`])
})

test('rename before the first message is applied when the folder is created', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.title('Early name')
  assert.deepEqual(await list(workspace), [])
  await h.firstMessage('go')
  await settle()
  const named = join(workspace, `${BASE}-Early name`)
  assert.ok(!(await isLink(named)))
  assert.equal(h.cwd.get(SID), named)
  await h.title('Early link')
  assert.ok(await isLink(join(workspace, `${BASE}-Early link`)))
})

test('restart reconciles missing link through the marker', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('go')
  await h.title('Summary', 'provider')
  const namedPath = join(workspace, `${BASE}-Summary`)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === namedPath))
  const named = h.cwd.get(SID)
  assert.equal(named, namedPath)
  h.dispose()
  // A title accepted while the plugin was not running.
  h.events.push({ type: 'session/title', data: { title: 'Renamed offline', source: { kind: 'user' } } })
  const h2 = harness(workspace)
  h2.events.push(...h.events)
  h2.cwd.set(SID, named)
  h2.handlers['agent/created']({ agent: { session: h2.s }, source: 'resume' })
  const link = join(workspace, `${BASE}-Renamed offline`)
  assert.ok(await waitForPath(link))
  assert.ok(await isLink(link))
  assert.equal(await realpath(link), await realpath(named))
})

test('existing adopted folder named with the session id is reused, not renamed', async () => {
  const workspace = await ws()
  const legacy = join(workspace, `2026-12-14-${SID}`)
  await mkdir(legacy)
  const h = harness(workspace)
  h.cwd.set(SID, legacy)
  h.events.push({ type: 'assistant/message', data: {} })
  await h.firstMessage('ignored')
  assert.equal(h.cwd.get(SID), legacy)
  await h.title('Legacy title')
  assert.ok(await isLink(join(workspace, `${BASE}-Legacy title`)))
  assert.ok((await list(legacy)).includes('.session-folder.json'))
})

test('folders from an earlier version without a title name are migrated to the first title', async () => {
  const workspace = await ws()
  const oldName = '2026-12-15-0e23ac5a-old first message text'
  const oldFolder = join(workspace, oldName)
  await mkdir(oldFolder)
  await writeFile(join(oldFolder, '.session-folder.json'), JSON.stringify({
    plugin: 'session-folder-symlink', version: 2, sessionId: SID, folder: oldName,
    pinned: true, links: [], history: [],
  }))
  const h = harness(workspace)
  h.cwd.set(SID, oldFolder)
  h.events.push({ type: 'session/title', data: { title: 'Summary title', source: { kind: 'provider' } } })
  h.handlers['agent/created']({ agent: { session: h.s }, source: 'resume' })
  await settle()
  const named = join(workspace, `${BASE}-Summary title`)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === named))
  assert.deepEqual(await list(workspace), [`${BASE}-Summary title`])
  assert.equal(h.cwd.get(SID), named)
  assert.ok(!(await isLink(named)))
})

test('migrating an earlier renamed folder turns its title link into the real folder', async () => {
  const workspace = await ws()
  const oldName = '2026-12-15-0e23ac5a-你能连上并控制这个browser吗'
  const oldFolder = join(workspace, oldName)
  await mkdir(oldFolder)
  const linkName = `${BASE}-BrowserOS-neo-mcp`
  await plugin.createDirectoryLink(oldFolder, join(workspace, linkName), LINK_TYPE)
  await writeFile(join(oldFolder, '.session-folder.json'), JSON.stringify({
    plugin: 'session-folder-symlink', version: 2, sessionId: SID, folder: oldName,
    pinned: true,
    links: [{ name: linkName, title: 'BrowserOS-neo-mcp', source: 'user', kind: 'junction', at: '2026-12-15T08:00:00.000Z' }],
    history: [{ title: 'BrowserOS-neo-mcp', source: 'user', link: linkName, at: '2026-12-15T08:00:00.000Z' }],
  }))
  const h = harness(workspace)
  h.cwd.set(SID, oldFolder)
  h.events.push({ type: 'session/title', data: { title: 'BrowserOS-neo-mcp', source: { kind: 'user' } } })
  h.handlers['agent/created']({ agent: { session: h.s }, source: 'resume' })
  const target = join(workspace, linkName)
  assert.ok(await waitUntil(async () => {
    try {
      return !(await isLink(target)) && (await lstat(target)).isDirectory()
    } catch {
      return false
    }
  }))
  assert.deepEqual(await list(workspace), [linkName])
  assert.ok(await waitUntil(() => h.cwd.get(SID) === target))
  assert.equal(h.cwd.get(SID), target)
  const marker = await waitForMarker(target, m => m.namedTitle === 'BrowserOS-neo-mcp' && m.links.length === 0)
  assert.equal(marker.namedTitle, 'BrowserOS-neo-mcp')
  assert.equal(marker.links.length, 0)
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
  assert.equal(h.cwd.get(SID), join(workspace, 'sessions', `${BASE}-rooted`))
  await h.title('Rooted title')
  assert.equal(h.cwd.get(SID), join(workspace, 'sessions', `${BASE}-Rooted title`))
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
  assert.equal(first, join(workspace, `${BASE}-hello`))
  await writeFile(join(first, 'output', 'a.txt'), 'hi')
  await h.title('Renamed')
  const renamed = join(workspace, `${BASE}-Renamed`)
  assert.deepEqual(await list(workspace), [`${BASE}-Renamed`])
  assert.equal(h.cwd.get(SID), renamed)
  assert.ok(!(await isLink(renamed)))
  assert.equal(await readFile(join(renamed, 'output', 'a.txt'), 'utf8'), 'hi')
  await h.title('Second')
  assert.deepEqual(await list(workspace), [`${BASE}-Second`])
  const marker = await waitForMarker(join(workspace, `${BASE}-Second`), m => m.folder === `${BASE}-Second`)
  assert.equal(marker.folder, `${BASE}-Second`)
  assert.equal(marker.history.at(-1).from, `${BASE}-Renamed`)
})

test('symlink failure falls back to renaming; renameFallback=false does not', async () => {
  const original = plugin.testing.createLink
  plugin.testing.createLink = failingLink
  try {
    const workspace = await ws()
    const h = harness(workspace)
    await h.firstMessage('hello')
    await h.title('First')
    assert.equal(h.cwd.get(SID), join(workspace, `${BASE}-First`))
    await h.title('Fallback')
    const fallback = join(workspace, `${BASE}-Fallback`)
    assert.deepEqual(await list(workspace), [`${BASE}-Fallback`])
    assert.equal(h.cwd.get(SID), fallback)
    assert.ok(!(await isLink(fallback)))

    const workspace2 = await ws()
    const h2 = harness(workspace2, { renameFallback: false })
    await h2.firstMessage('hello')
    await h2.title('First')
    await h2.title('No fallback')
    assert.deepEqual(await list(workspace2), [`${BASE}-First`])
    assert.ok(h2.logs.some(line => line.startsWith('WARN')))
  } finally {
    plugin.testing.createLink = original
  }
})

test('first-title rename waits for the running turn to end', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.turn('turn/start')
  await h.firstMessage('hello')
  assert.equal(h.cwd.get(SID), join(workspace, `${BASE}-hello`))
  await h.title('Later', 'provider')
  assert.deepEqual(await list(workspace), [`${BASE}-hello`])
  await h.turn('turn/end')
  const named = join(workspace, `${BASE}-Later`)
  assert.deepEqual(await list(workspace), [`${BASE}-Later`])
  assert.equal(h.cwd.get(SID), named)
  assert.ok(!(await isLink(named)))
})

test('without a provider summary the folder keeps the clipped first-message fallback name', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  const expected = join(workspace, `${BASE}-how to install webview2 on`)
  await h.turn('turn/start')
  await h.firstMessage('how to install webview2 on a server')
  assert.equal(h.cwd.get(SID), expected)
  await h.title('how to install webview2 on', 'fallback')
  assert.deepEqual(await list(workspace), [`${BASE}-how to install webview2 on`])
  await h.turn('turn/end')
  assert.equal(h.cwd.get(SID), expected)
  assert.deepEqual(await list(workspace), [`${BASE}-how to install webview2 on`])
  const marker = await readMarker(expected)
  assert.equal(marker.namedTitle, null)

  // A summary arriving later renames the real folder to the summary title.
  await h.title('Installing WebView2', 'provider')
  const named = join(workspace, `${BASE}-Installing WebView2`)
  assert.deepEqual(await list(workspace), [`${BASE}-Installing WebView2`])
  assert.equal(h.cwd.get(SID), named)
  assert.equal((await waitForMarker(named, m => m.namedTitle === 'Installing WebView2')).namedTitle, 'Installing WebView2')
})

test('a first message with no text uses the bare date-id8 name', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('')
  assert.equal(h.cwd.get(SID), join(workspace, BASE))
  assert.deepEqual(await list(workspace), [BASE])
})

test('a v1.1.0 bare placeholder folder is renamed to the DSH fallback title before any summary title', async () => {
  const workspace = await ws()
  const placeholder = join(workspace, BASE)
  await mkdir(placeholder)
  await writeFile(join(placeholder, '.session-folder.json'), JSON.stringify({
    plugin: 'session-folder-symlink', version: 2, sessionId: SID, folder: BASE, pinned: false,
    naming: 'title', namedTitle: null, links: [], history: [],
  }))
  const h = harness(workspace)
  h.cwd.set(SID, placeholder)
  h.events.push({ type: 'session/title', data: { title: 'Early fallback title', source: { kind: 'fallback' } } })
  h.handlers['agent/created']({ agent: { session: h.s }, source: 'resume' })
  const fallback = join(workspace, `${BASE}-Early fallback title`)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === fallback))
  assert.equal(h.cwd.get(SID), fallback)
  const marker = await waitForMarker(fallback)
  assert.equal(marker.namedTitle, null)

  await h.title('Final summary', 'provider')
  const named = join(workspace, `${BASE}-Final summary`)
  assert.deepEqual(await list(workspace), [`${BASE}-Final summary`])
  assert.equal(h.cwd.get(SID), named)
  assert.equal((await waitForMarker(named, m => m.namedTitle === 'Final summary')).namedTitle, 'Final summary')
})

const FORK_ID = 'session-forked1234-aaaa'
const FORK_PREFIX = '20261215-forked12-'

async function makeManagedSource (workspace, name = `${BASE}-Source`) {
  const folder = join(workspace, name)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, '.session-folder.json'), JSON.stringify({
    plugin: 'session-folder-symlink', version: 2, sessionId: SID, folder: name,
    naming: 'title', namedTitle: 'Source', links: [], history: [],
  }))
  return folder
}

test('a fork gets its own folder under the new id; later renames create links', async () => {
  const workspace = await ws()
  const sourceName = `${BASE}-Original title`
  const sourceFolder = await makeManagedSource(workspace, sourceName)
  const h = harness(workspace)
  const fork = h.session(FORK_ID, { isSeeded: true })
  h.cwd.set(FORK_ID, sourceFolder)
  h.events.push({ type: 'session/title', data: { title: 'Original title', source: { kind: 'provider' } } })
  h.handlers['agent/created']({ agent: { session: fork }, source: 'startup' })
  const folder = join(workspace, `${FORK_PREFIX}fork-0e23ac5a-Original title`)
  assert.ok(await waitUntil(() => h.cwd.get(FORK_ID) === folder))
  assert.equal(h.cwd.get(FORK_ID), folder)
  assert.ok(!(await isLink(folder)), 'fork folder is a real directory')
  const marker = await waitForMarker(folder, m => m.sessionId === FORK_ID && m.forked === true)
  assert.equal(marker.sessionId, FORK_ID)
  assert.equal(marker.forked, true)
  assert.equal(marker.forkSourceId, SID)
  assert.equal(marker.namedTitle, 'Original title')
  assert.deepEqual(await list(folder), ['.session-folder.json', 'README.md', 'output', 'process'])
  assert.deepEqual(await list(workspace), [sourceName, `${FORK_PREFIX}fork-0e23ac5a-Original title`].sort())

  await h.title('Fork renamed', 'user', fork)
  const link = join(workspace, `${FORK_PREFIX}Fork renamed`)
  assert.ok(await isLink(link))
  assert.equal(await realpath(link), await realpath(folder))
  assert.equal(h.cwd.get(FORK_ID), folder, 'real fork folder keeps its name')
  assert.ok(!(await isLink(folder)))

  await h.title('Fork renamed 2', 'user', fork)
  assert.ok(await isLink(join(workspace, `${FORK_PREFIX}Fork renamed`)))
  assert.ok(await isLink(join(workspace, `${FORK_PREFIX}Fork renamed 2`)))
  assert.equal((await waitForMarker(folder, m => m.links.length === 2)).folder, `${FORK_PREFIX}fork-0e23ac5a-Original title`)
})

test('forking a managed session leaves the source folder and its marker untouched', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('source message')
  await h.title('Source title', 'provider')
  const sourceFolder = join(workspace, `${BASE}-Source title`)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === sourceFolder))
  assert.equal(h.cwd.get(SID), sourceFolder)

  const fork = h.session(FORK_ID, { isSeeded: true })
  // A fork inherits the source's working-directory event.
  h.cwd.set(FORK_ID, sourceFolder)
  h.handlers['agent/created']({ agent: { session: fork }, source: 'startup' })
  const forkFolder = join(workspace, `${FORK_PREFIX}fork-0e23ac5a-Source title`)
  assert.ok(await waitUntil(() => h.cwd.get(FORK_ID) === forkFolder))
  assert.equal(h.cwd.get(FORK_ID), forkFolder)
  assert.equal(h.cwd.get(SID), sourceFolder)

  await h.title('Fork title', 'user', fork)
  const link = join(workspace, `${FORK_PREFIX}Fork title`)
  assert.ok(await isLink(link))
  assert.equal(await realpath(link), await realpath(forkFolder))
  assert.equal((await waitForMarker(sourceFolder, m => m.sessionId === SID)).sessionId, SID)
  assert.equal((await waitForMarker(forkFolder, m => m.sessionId === FORK_ID)).sessionId, FORK_ID)
  assert.equal((await waitForMarker(forkFolder, m => m.sessionId === FORK_ID)).forkSourceId, SID)
  assert.ok(!(await isLink(sourceFolder)))
})

test('resuming a fork reuses its folder; side forks are skipped', async () => {
  const workspace = await ws()
  const sourceName = `${BASE}-Source`
  const sourceFolder = await makeManagedSource(workspace, sourceName)
  const h = harness(workspace)
  const fork = h.session(FORK_ID, { isSeeded: true })
  h.cwd.set(FORK_ID, sourceFolder)
  h.events.push({ type: 'session/title', data: { title: 'Original', source: { kind: 'user' } } })
  h.handlers['agent/created']({ agent: { session: fork }, source: 'startup' })
  const folder = join(workspace, `${FORK_PREFIX}fork-0e23ac5a-Original`)
  assert.ok(await waitUntil(() => h.cwd.get(FORK_ID) === folder))
  h.handlers['agent/created']({ agent: { session: fork }, source: 'resume' })
  await settle()
  assert.deepEqual(await list(workspace), [sourceName, `${FORK_PREFIX}fork-0e23ac5a-Original`].sort())

  const side = h.session('session-side1234-bbbb', { isSeeded: true, origin: 'side' })
  h.handlers['agent/created']({ agent: { session: side }, source: 'startup' })
  await settle()
  assert.equal(h.cwd.get('session-side1234-bbbb'), undefined)
  assert.equal((await list(workspace)).length, 2)
})

test('a fork ensures its folder on its first step even without agent/created', async () => {
  const workspace = await ws()
  const sourceName = `${BASE}-Source`
  const sourceFolder = await makeManagedSource(workspace, sourceName)
  const h = harness(workspace)
  const fork = h.session(FORK_ID, { isSeeded: true })
  h.cwd.set(FORK_ID, sourceFolder)
  h.events.push({ type: 'session/title', data: { title: 'Original title', source: { kind: 'provider' } } })
  await h.firstMessage('continue', fork)
  assert.equal(h.cwd.get(FORK_ID), join(workspace, `${FORK_PREFIX}fork-0e23ac5a-Original title`))
  assert.deepEqual(await list(workspace), [sourceName, `${FORK_PREFIX}fork-0e23ac5a-Original title`].sort())
})

test('a fork without a managed source folder omits the source id segment', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  const fork = h.session(FORK_ID, { isSeeded: true })
  h.events.push({ type: 'session/title', data: { title: 'Original title', source: { kind: 'provider' } } })
  await h.firstMessage('continue', fork)
  assert.equal(h.cwd.get(FORK_ID), join(workspace, `${FORK_PREFIX}fork-Original title`))
  assert.deepEqual(await list(workspace), [`${FORK_PREFIX}fork-Original title`])
})

test('the automatic fork disambiguation title "Test (1)" creates no link; a real rename does', async () => {
  const workspace = await ws()
  const sourceName = `${BASE}-Test`
  const sourceFolder = await makeManagedSource(workspace, sourceName)
  const h = harness(workspace)
  const fork = h.session(FORK_ID, { isSeeded: true })
  h.cwd.set(FORK_ID, sourceFolder)
  h.events.push({ type: 'session/title', data: { title: 'Test', source: { kind: 'provider' } } })
  h.handlers['agent/created']({ agent: { session: fork }, source: 'startup' })
  const folderName = `${FORK_PREFIX}fork-0e23ac5a-Test`
  const folder = join(workspace, folderName)
  assert.ok(await waitUntil(() => h.cwd.get(FORK_ID) === folder))

  // DSH's sessions.fork({increaseTitle: true}) immediately renames the fork child to "Test (1)" with source kind "user".
  await h.title('Test (1)', 'user', fork)
  assert.deepEqual(await list(workspace), [sourceName, folderName].sort())
  assert.ok(!(await list(workspace)).includes(`${FORK_PREFIX}Test (1)`))
  let marker = await waitForMarker(folder, m => m.forked === true)
  assert.equal(marker.links.length, 0)
  assert.equal(marker.pinned, false)

  await h.title('New name', 'user', fork)
  const link = join(workspace, `${FORK_PREFIX}New name`)
  assert.ok(await isLink(link))
  assert.equal(await realpath(link), await realpath(folder))
  marker = await waitForMarker(folder, m => m.links.length === 1 && m.pinned === true)
  assert.equal(marker.links[0].title, 'New name')
})

test('resuming a fork removes a stale automatic "Test (1)" link and keeps the real folder', async () => {
  const workspace = await ws()
  const sourceName = `${BASE}-Test`
  await makeManagedSource(workspace, sourceName)
  const folderName = `${FORK_PREFIX}fork-0e23ac5a-Test`
  const linkName = `${FORK_PREFIX}Test (1)`
  const folder = join(workspace, folderName)
  await mkdir(folder)
  await writeFile(join(folder, '.session-folder.json'), JSON.stringify({
    plugin: 'session-folder-symlink', version: 2, sessionId: FORK_ID, folder: folderName,
    createdAt: '2026-12-25T02:32:11.743Z', pinned: true, naming: 'title', namedTitle: 'Test',
    forked: true, forkTitle: 'Test', forkSourceId: SID,
    links: [{ name: linkName, title: 'Test (1)', source: 'user', kind: 'junction', at: '2026-12-25T02:32:11.925Z' }],
    history: [
      { title: 'Test', source: 'fork', renamed: folderName, at: '2026-12-25T02:32:11.743Z' },
      { title: 'Test (1)', source: 'user', link: linkName, at: '2026-12-25T02:32:11.925Z' },
    ],
    current: linkName,
  }))
  await plugin.createDirectoryLink(folder, join(workspace, linkName), LINK_TYPE)

  const h = harness(workspace)
  h.cwd.set(FORK_ID, folder)
  h.events.push({ type: 'session/title', data: { title: 'Test', source: { kind: 'provider' } } })
  h.events.push({ type: 'session/title', data: { title: 'Test (1)', source: { kind: 'user' } } })
  const fork = h.session(FORK_ID, { isSeeded: true })
  h.handlers['agent/created']({ agent: { session: fork }, source: 'resume' })
  const linkPath = join(workspace, linkName)
  assert.ok(await waitUntil(async () => !(await exists(linkPath))))
  assert.deepEqual(await list(workspace), [sourceName, folderName].sort())
  const marker = await waitForMarker(folder, m => m.links.length === 0 && m.pinned === false)
  assert.equal(marker.history.some(entry => entry.source === 'user'), false)
  assert.equal(marker.current, folderName)
  assert.equal(h.cwd.get(FORK_ID), folder)
  assert.ok(await exists(folder))
})

test('a case-only title change updates the real folder casing', async () => {
  const workspace = await ws()
  const h = harness(workspace)
  await h.firstMessage('test')
  const lower = join(workspace, `${BASE}-test`)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === lower))
  await h.title('Test', 'provider')
  const upper = join(workspace, `${BASE}-Test`)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === upper))
  assert.deepEqual(await list(workspace), [`${BASE}-Test`])
  const marker = await waitForMarker(upper, m => m.folder === `${BASE}-Test` && m.namedTitle === 'Test')
  assert.equal(marker.history.at(-1).from, `${BASE}-test`)
})

test('resuming aligns an existing lowercase folder with its title casing', async () => {
  const workspace = await ws()
  const lowerName = `${BASE}-test`
  const lowerFolder = join(workspace, lowerName)
  await mkdir(lowerFolder)
  await writeFile(join(lowerFolder, '.session-folder.json'), JSON.stringify({
    plugin: 'session-folder-symlink', version: 2, sessionId: SID, folder: lowerName,
    createdAt: '2026-12-15T02:00:00.000Z', pinned: false, naming: 'title', namedTitle: 'Test', links: [], history: [],
  }))
  const h = harness(workspace)
  h.cwd.set(SID, lowerFolder)
  h.events.push({ type: 'session/title', data: { title: 'Test', source: { kind: 'provider' } } })
  h.handlers['agent/created']({ agent: { session: h.s }, source: 'resume' })
  const upperName = `${BASE}-Test`
  const upperFolder = join(workspace, upperName)
  assert.ok(await waitUntil(() => h.cwd.get(SID) === upperFolder))
  assert.deepEqual(await list(workspace), [upperName])
  const marker = await waitForMarker(upperFolder, m => m.folder === upperName)
  assert.equal(marker.history.at(-1).source, 'case')
  assert.equal(marker.history.at(-1).from, lowerName)
})

test('dateFormat config and inline {date:...} form folder names', async () => {
  const workspace = await ws()
  const h = harness(workspace, { dateFormat: 'YYYY-MM-DD' })
  await h.firstMessage('hello')
  const legacyStyle = join(workspace, '2026-12-15-0e23ac5a-hello')
  assert.equal(h.cwd.get(SID), legacyStyle)
  assert.deepEqual(await list(workspace), ['2026-12-15-0e23ac5a-hello'])

  const workspace2 = await ws()
  const h2 = harness(workspace2, { linkPrefix: '{date:YYYYMMDD-HHmmss}-{id8}-' })
  await h2.firstMessage('hello')
  assert.equal(h2.cwd.get(SID), join(workspace2, '20261215-100000-0e23ac5a-hello'))

  const workspace3 = await ws()
  const h3 = harness(workspace3, { dateFormat: 'YY.MM.DD' })
  await h3.firstMessage('')
  assert.equal(h3.cwd.get(SID), join(workspace3, '26.12.15-0e23ac5a'))
  assert.deepEqual(await list(workspace3), ['26.12.15-0e23ac5a'])
})
