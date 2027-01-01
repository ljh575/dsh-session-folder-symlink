/**
 * dsh-session-folder-symlink — a DeepSeek Harness host plugin.
 *
 * Real folder: created on the first message under a fallback name built from
 * the linkPrefix and the clipped first message (DSH's fallback title: first 5
 * whitespace words within 40 UTF-8 bytes):
 *
 *   <root>/<linkPrefix expanded><clipped first message>/
 *     process/  output/  README.md  .session-folder.json
 *
 * (a message without text leaves <root>/<YYYY-MM-DD>-<id8>/). It is renamed
 * to the first conversation title — the summary title produced for the first
 * message, or a manual title — as soon as one exists:
 *
 *   <root>/<linkPrefix expanded><first title>/
 *
 * That first title is the real directory itself; it never gets a link of its
 * own. If no summary or manual title ever appears, the folder keeps the
 * fallback name. A folder left as the bare <date>-<id8> name by an earlier
 * version is renamed to the DSH fallback title on resume. Later titles:
 *
 *   symlink (default): <root>/<linkPrefix expanded><new title> -> <real folder>
 *                      the real folder keeps the first title's name.
 *   rename:            the real folder is renamed to the new title and the
 *                      working directory follows it.
 *
 * With `renameFallback` (default on) a link that cannot be created (symlink
 * and, on Windows `auto`, junction both failed) falls back to renaming the
 * folder. Renames wait for the end of a running turn so commands in flight
 * never lose their directory.
 *
 * After the first title, automatic (provider) titles create links only when
 * `linkAutoTitles` is on (off by default); after a user rename the session
 * is pinned and automatic titles never do.
 * Previous links are kept by default (`keepPreviousLinks`); when disabled,
 * only links that still resolve to this session's folder are removed, and a
 * link is never followed into the folder.
 *
 * Link kinds: Linux/macOS relative directory symlink; Windows directory
 * symlink, falling back to an NTFS junction when the symlink privilege is
 * missing (`windowsLinkType`).
 *
 * The working directory switch goes through `ctx.workingDirectory.set`, which
 * is durable, so resume restores it without the plugin. On restart the
 * folder is found again through its marker file in the session's current
 * working directory and missing title links are reconciled.
 *
 * Ordinary fork sessions (header.isSeeded with no side/subagent origin) get
 * their own real folder named <linkPrefix with the fork id>fork-<source
 * id8>-<inherited title> under the same root, with a marker owned by the
 * fork id; the source session's folder is left untouched. The source id8 is
 * read from the marker of the source folder inherited as the fork's working
 * directory (the segment is omitted when no such folder exists). Later
 * renames of the fork follow the same title rules (symlink by default,
 * rename under titleMode=rename).
 *
 * Skipped: subagent and side sessions, sessions whose working directory was
 * already moved, sessions that already had a model reply before the plugin
 * saw them, and sessions without an absolute cwd.
 *
 * @module dsh-session-folder-symlink
 */

import { lstat, mkdir, readFile, readlink, realpath, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const PLUGIN = 'session-folder-symlink'
const MARKER = '.session-folder.json'
/** Markers of earlier layouts adopted in place (never renamed). */
const LEGACY_MARKERS = ['.session-folder-link.json', '.dsh-per-session-folder.json', '.dsh-session-dir.json']
const MARKER_VERSION = 2
const SECTION_ORDER = 950
const IS_WINDOWS = process.platform === 'win32'
const CASE_INSENSITIVE_FS = IS_WINDOWS || process.platform === 'darwin'
/** Keep full Windows link paths under the classic MAX_PATH with some headroom. */
const WINDOWS_PATH_BUDGET = 240

const DEFAULTS = Object.freeze({
  enabled: true,
  root: '',
  subfolders: ['process', 'output'],
  readme: true,
  promptSection: true,
  linkPrefix: '{date}-{id8}-',
  dateFormat: 'YYYYMMDD',
  maxNameChars: 96,
  linkAutoTitles: false,
  keepPreviousLinks: true,
  windowsLinkType: 'auto',
  titleMode: 'symlink',
  renameFallback: true,
})

const UNSAFE = /[\u0000-\u001f<>:"/\\|?*\u007f]+/g
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

// ------------------------------------------------------------------ config

/** Optional schema: Plugin Manager renders a form when schemastery resolves. */
async function loadSchema() {
  try {
    return (await import('@deepseek-ai/schemastery')).default
  } catch {}
  // A locally linked checkout resolves from its own directory; fall back to the
  // profile's or the running Harness's copy.
  const bases = [
    process.env.DSH_PROFILE_DIR && join(process.env.DSH_PROFILE_DIR, 'package.json'),
    process.argv[1],
    typeof require === 'undefined' ? undefined : require.main?.filename,
  ].filter(base => typeof base === 'string' && base !== '')
  for (const base of bases) {
    try {
      const resolved = createRequire(base).resolve('@deepseek-ai/schemastery')
      const module = await import(pathToFileURL(resolved).href)
      return module.default ?? module
    } catch {}
  }
  return undefined
}
const Schema = await loadSchema()

export const inject = ['workingDirectory', 'systemPrompt']

export const Config = Schema
  ? Schema.object({
    enabled: Schema.boolean().default(DEFAULTS.enabled).description('Enable session folders and title links.'),
    root: Schema.string().default(DEFAULTS.root).description('Parent folder. Empty = the session workspace; relative = inside the workspace; absolute paths, %VAR%, $VAR and ~ are expanded.'),
    subfolders: Schema.array(Schema.string()).default([...DEFAULTS.subfolders]).description('Subfolders created in every session folder.'),
    readme: Schema.boolean().default(DEFAULTS.readme).description('Write a README.md stub into each session folder.'),
    promptSection: Schema.boolean().default(DEFAULTS.promptSection).description('Tell the model where to keep files.'),
    linkPrefix: Schema.string().default(DEFAULTS.linkPrefix).description('Link-name prefix template: {date} {date:FORMAT} {id8} {id} {time} {yyyy} {mm} {dd}. Empty = title only.'),
    dateFormat: Schema.string().default(DEFAULTS.dateFormat).description('Format for {date}: YYYY YY MM DD HH mm ss and literal characters; default YYYYMMDD.'),
    maxNameChars: Schema.natural().min(16).max(200).default(DEFAULTS.maxNameChars).description('Maximum link-name length including the prefix.'),
    linkAutoTitles: Schema.boolean().default(DEFAULTS.linkAutoTitles).description('Also create links for automatically generated titles (off = only manual renames create links).'),
    keepPreviousLinks: Schema.boolean().default(DEFAULTS.keepPreviousLinks).description('Keep the links of earlier titles.'),
    windowsLinkType: Schema.union(['auto', 'symlink', 'junction']).default(DEFAULTS.windowsLinkType).description('Windows link kind: auto = symlink, falling back to junction.'),
    titleMode: Schema.union(['symlink', 'rename']).default(DEFAULTS.titleMode).description('symlink = keep the folder and add a directory link per title; rename = rename the folder itself (the working directory follows).'),
    renameFallback: Schema.boolean().default(DEFAULTS.renameFallback).description('In symlink mode, rename the folder when a link cannot be created.'),
  })
  : undefined

const asBoolean = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
const asString = (value, fallback) => (typeof value === 'string' ? value : fallback)
const asEnum = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback)
function asInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** One safe single path segment, or '' when unusable. */
function safeSegment(value) {
  const cleaned = String(value ?? '').replace(UNSAFE, '').trim().replace(/^[. ]+|[. ]+$/g, '')
  return cleaned === '.' || cleaned === '..' ? '' : cleaned
}

export function resolveSettings(config) {
  const subfolders = Array.isArray(config?.subfolders)
    ? config.subfolders.map(safeSegment).filter(Boolean)
    : [...DEFAULTS.subfolders]
  return {
    enabled: asBoolean(config?.enabled, DEFAULTS.enabled),
    root: asString(config?.root, DEFAULTS.root).trim(),
    subfolders,
    readme: asBoolean(config?.readme, DEFAULTS.readme),
    promptSection: asBoolean(config?.promptSection, DEFAULTS.promptSection),
    linkPrefix: asString(config?.linkPrefix, DEFAULTS.linkPrefix),
    dateFormat: asString(config?.dateFormat, DEFAULTS.dateFormat),
    maxNameChars: asInt(config?.maxNameChars, 16, 200, DEFAULTS.maxNameChars),
    linkAutoTitles: asBoolean(config?.linkAutoTitles, DEFAULTS.linkAutoTitles),
    keepPreviousLinks: asBoolean(config?.keepPreviousLinks, DEFAULTS.keepPreviousLinks),
    windowsLinkType: asEnum(config?.windowsLinkType, ['auto', 'symlink', 'junction'], DEFAULTS.windowsLinkType),
    titleMode: asEnum(config?.titleMode, ['symlink', 'rename'], DEFAULTS.titleMode),
    renameFallback: asBoolean(config?.renameFallback, DEFAULTS.renameFallback),
  }
}

// ------------------------------------------------------------------ naming

const pad = n => String(n).padStart(2, '0')

function dateParts(epochMs) {
  const d = new Date(Number.isFinite(epochMs) ? epochMs : Date.now())
  const yyyy = String(d.getFullYear())
  const mm = pad(d.getMonth() + 1)
  const dd = pad(d.getDate())
  return { yyyy, mm, dd, time: `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}` }
}

/** Format a timestamp's local date/time: YYYY YY MM DD HH mm ss, other characters copied verbatim. */
export function formatDate(epochMs, format = DEFAULTS.dateFormat) {
  const d = new Date(Number.isFinite(epochMs) ? epochMs : Date.now())
  const values = {
    YYYY: String(d.getFullYear()),
    YY: pad(d.getFullYear() % 100),
    MM: pad(d.getMonth() + 1),
    DD: pad(d.getDate()),
    HH: pad(d.getHours()),
    mm: pad(d.getMinutes()),
    ss: pad(d.getSeconds()),
  }
  return String(format ?? '').replace(/YYYY|YY|MM|DD|HH|mm|ss/g, token => values[token])
}

/** First 8 alphanumerics of the session id, without the `session-` prefix. */
export function shortId(sessionId) {
  const raw = String(sessionId ?? '').replace(/^session[-_]?/i, '').replace(/[^a-zA-Z0-9]/g, '')
  return raw.slice(0, 8) || 'session'
}

/** Control and invisible characters that must not appear in a title. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu
/** DSH's default session-title fallback caps: first 5 words within 40 UTF-8 bytes. */
const FALLBACK_MAX_WORDS = 5
const FALLBACK_MAX_BYTES = 40

/** Clean free text into a name fragment valid on Windows, macOS and Linux. */
export function cleanText(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(UNSAFE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Cut text to at most `maxBytes` UTF-8 bytes without splitting a code point. */
function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let used = 0
  let output = ''
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    output += ch
    used += bytes
  }
  return output
}

/** Mirrors DSH's fallback title: the first 5 whitespace words of the first message, at most 40 UTF-8 bytes. */
export function fallbackTitle(text) {
  const cleaned = String(text ?? '')
    .replace(CONTROL_CHARACTERS, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
  const words = cleaned.split(' ').filter(Boolean).slice(0, FALLBACK_MAX_WORDS)
  return truncateUtf8(words.join(' '), FALLBACK_MAX_BYTES).trimEnd()
}

/** Clip by code points so surrogate pairs are never split. */
function clip(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, Math.max(0, max)).join('')
}

const charLength = text => Array.from(text).length

/** Final whole-name cleanup: no leading/trailing dots or spaces, no reserved device names. */
function finishName(name) {
  let text = name.replace(/^[. ]+|[. ]+$/g, '')
  if (text === '.' || text === '..') return ''
  if (RESERVED.test(text)) text = `_${text}`
  return text
}

export function expandPrefix(template, sessionId, createdAt, dateFormat = DEFAULTS.dateFormat) {
  const parts = dateParts(createdAt)
  const values = { ...parts, id8: shortId(sessionId), id: String(sessionId ?? '') }
  let expanded = String(template ?? '').replace(/\{date(?::([^{}]*))?\}/g, (_, inline) => formatDate(createdAt, inline ?? dateFormat))
  expanded = expanded.replace(/\{(time|yyyy|mm|dd|id8|id)\}/g, (_, key) => values[key])
  // Placeholders and literals both lose characters that are invalid in a name.
  return expanded.replace(UNSAFE, '')
}

/** Provisional real folder name used until the first title is known: <date>-<id8>. */
export function folderName(sessionId, createdAt, dateFormat = DEFAULTS.dateFormat) {
  const date = formatDate(createdAt, dateFormat)
  return finishName(date === '' ? shortId(sessionId) : `${date}-${shortId(sessionId)}`)
}

/**
 * Link name: prefix + title, at most `max` characters; only the title is
 * shortened. `suffix` (collision counter) is reserved inside the budget.
 */
export function linkName(prefix, title, max, suffix = '') {
  const cleanTitle = cleanText(title)
  if (cleanTitle === '') return ''
  const budget = max - charLength(prefix) - charLength(suffix)
  const head = budget > 0 ? `${prefix}${clip(cleanTitle, budget).trimEnd()}` : clip(prefix, Math.max(1, max - charLength(suffix)))
  return finishName(`${head}${suffix}`)
}

function sameName(left, right) {
  return CASE_INSENSITIVE_FS ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** True when `title` is the automatic ` (N)` / `（N）` disambiguation DSH gives a fork child. */
export function isForkAutoTitle(title, forkTitle) {
  if (typeof title !== 'string' || typeof forkTitle !== 'string' || title === '' || title === forkTitle) return false
  const numbered = /^(.*?)[\s]?[（(](\d+)[）)]\s*$/u.test(title)
  if (!numbered) return false
  const base = value => value.replace(/\s*[（(]\d+[）)]\s*$/u, '').trimEnd()
  return base(title) === base(forkTitle)
}

function pathKey(path) {
  const absolute = resolve(path)
  return CASE_INSENSITIVE_FS ? absolute.toLowerCase() : absolute
}

export function expandRoot(raw, workspace) {
  let value = String(raw ?? '').trim()
  if (value === '') return workspace
  value = value
    .replace(/%([^%]+)%/g, (whole, key) => process.env[key] ?? whole)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, a, b) => process.env[a ?? b] ?? whole)
  if (value === '~') value = homedir()
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = join(homedir(), value.slice(2))
  return isAbsolute(value) ? resolve(value) : resolve(workspace, value)
}

// --------------------------------------------------------------- messages

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join(' ')
    .trim()
}

/** Text of the first human message in a step, else of any message. */
export function firstText(messages) {
  if (!Array.isArray(messages)) return ''
  const human = messages.find(m => m?.source?.kind === 'user' && messageText(m) !== '')
  return messageText(human ?? messages.find(m => messageText(m) !== ''))
}

function hadModelReply(session) {
  try {
    return (session?.snapshotEvents?.() ?? []).some(event => event?.type === 'assistant/message')
  } catch {
    return true
  }
}

/** Title events in log order. */
function titleEvents(session) {
  try {
    return (session?.snapshotEvents?.() ?? [])
      .filter(event => event?.type === 'session/title' && typeof event.data?.title === 'string')
      .map(event => event.data)
  } catch {
    return []
  }
}

/** Latest DSH fallback title (the clipped first message), if any. */
function latestFallbackTitle(titles) {
  let chosen
  for (const data of titles) {
    if (data.source?.kind === 'fallback' && typeof data.title === 'string' && data.title.trim() !== '') chosen = data.title
  }
  return chosen
}

/** First title that may name the real folder: a provider summary or a user title. */
function firstNamingTitle(titles) {
  return titles.find(data => data.source?.kind === 'provider' || data.source?.kind === 'user')
}

/** Latest title event of any kind (fallback, provider, or user): the title a fork inherits. */
function latestAnyTitle(titles) {
  let chosen = ''
  for (const data of titles) {
    if (typeof data.title === 'string' && data.title.trim() !== '') chosen = data.title
  }
  return chosen
}

/** Text of the first human message in a session log, used when a fork has no title yet. */
function firstMessageTextFromSession(session) {
  try {
    for (const event of session?.snapshotEvents?.() ?? []) {
      if (event?.type !== 'user/message') continue
      if (event.data?.source?.kind !== 'user') continue
      const text = messageText(event.data)
      if (text !== '') return text
    }
  } catch {}
  return ''
}

// --------------------------------------------------------------- filesystem

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function lstatOrUndefined(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function readJson(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** True when `linkPath` is a symlink/junction resolving to `folder`. */
export async function linkPointsTo(linkPath, folder) {
  const info = await lstatOrUndefined(linkPath)
  // Node reports Windows symlinks and junctions as symbolic links.
  if (info === undefined || !info.isSymbolicLink()) return false
  try {
    return pathKey(await realpath(linkPath)) === pathKey(await realpath(folder))
  } catch {
    try {
      return pathKey(resolve(dirname(linkPath), await readlink(linkPath))) === pathKey(folder)
    } catch {
      return false
    }
  }
}

/** Remove one link entry only; never recurses into its target. */
export async function removeLink(linkPath) {
  try {
    await unlink(linkPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    // Windows directory symlinks and junctions are removed with rmdir.
    if (IS_WINDOWS && (error?.code === 'EPERM' || error?.code === 'EISDIR')) {
      await rmdir(linkPath)
      return
    }
    throw error
  }
}

/** Rename a real folder; on case-insensitive filesystems a case-only change goes through a temporary name. */
async function renameRealFolder(oldPath, newPath) {
  if (CASE_INSENSITIVE_FS && oldPath !== newPath && pathKey(oldPath) === pathKey(newPath)) {
    const temp = join(dirname(oldPath), `.${basename(oldPath)}.__case_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`)
    await rename(oldPath, temp)
    try {
      await rename(temp, newPath)
    } catch (error) {
      try {
        await rename(temp, oldPath)
      } catch {}
      throw error
    }
    return
  }
  await rename(oldPath, newPath)
}

/** Create a directory link; returns 'symlink' or 'junction'. */
export async function createDirectoryLink(folder, linkPath, windowsLinkType) {
  // Relative targets survive moving the whole root.
  const target = relative(dirname(linkPath), folder) || '.'
  if (!IS_WINDOWS) {
    await symlink(target, linkPath, 'dir')
    return 'symlink'
  }
  if (windowsLinkType !== 'junction') {
    try {
      await symlink(target, linkPath, 'dir')
      return 'symlink'
    } catch (error) {
      const privilege = ['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)
      if (windowsLinkType === 'symlink' || !privilege) throw error
    }
  }
  // Junctions need an absolute local target and no privilege.
  await symlink(resolve(folder), linkPath, 'junction')
  return 'junction'
}

/** Indirection so tests can simulate a platform where links fail. */
export const testing = { createLink: createDirectoryLink }

function titleNote(settings) {
  if (settings.titleMode === 'rename') {
    return ['When the conversation is renamed, this folder is renamed with it', 'and the working directory follows.']
  }
  const lines = ['This folder is normally never renamed; conversation titles appear', 'as directory links next to it.']
  if (settings.renameFallback) lines.push('If a link cannot be created, the folder is renamed instead.')
  return lines
}

function readmeText(name, settings) {
  const subfolders = settings.subfolders
  const lines = [
    `# ${name}`,
    '',
    'Private folder of one conversation.',
    ...titleNote(settings),
    '',
  ]
  if (subfolders.length >= 2) {
    lines.push(`- \`${subfolders[0]}/\` — process files and intermediate artifacts`)
    lines.push(`- \`${subfolders[1]}/\` — final deliverables`)
  } else if (subfolders.length === 1) {
    lines.push(`- \`${subfolders[0]}/\` — process files and final deliverables`)
  }
  lines.push('', 'Shared, reusable assets can live in the workspace root.', '')
  return lines.join('\n')
}

function sectionText(settings) {
  const subfolders = settings.subfolders
  const lines = [
    'Session workspace folders: this conversation has a private working subfolder inside the workspace, and the current working directory is already set to it.',
    'Keep every file this conversation creates inside that session folder.',
  ]
  if (subfolders.length >= 2) {
    lines.push(`Save process files and intermediate artifacts under "${subfolders[0]}" and final deliverables under "${subfolders[1]}".`)
  } else if (subfolders.length === 1) {
    lines.push(`Save both process files and final deliverables under "${subfolders[0]}".`)
  } else {
    lines.push('Save both process files and final deliverables directly inside the session folder.')
  }
  lines.push('Do not write into the workspace root or into another session folder. Shared, reusable assets that are not specific to this conversation may go to the workspace root.')
  if (settings.titleMode === 'rename') {
    lines.push('The session folder is renamed when the conversation is renamed and the working directory follows it; always use the current working directory rather than a remembered absolute path.')
  } else {
    lines.push('Conversation titles appear as directory links next to the session folder; they are aliases only. Keep using the real session folder path and never delete, move, or write through those links.')
    if (settings.renameFallback) lines.push('If a link cannot be created the session folder is renamed instead and the working directory follows it; always use the current working directory.')
  }
  return lines.join('\n')
}

function errorText(error) {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`
  return String(error)
}

// ------------------------------------------------------------------- plugin

export function apply(ctx, config) {
  const settings = resolveSettings(config)
  const log = ctx.logger
  if (!settings.enabled) {
    log?.info?.(`${PLUGIN}: disabled by config`)
    return
  }

  let disposed = false
  /** sessionId -> absolute real folder, once known. */
  const folders = new Map()
  /** Sessions already evaluated for folder creation. */
  const decided = new Set()
  /** Per-session serial queue; folder creation and link changes never race. */
  const queues = new Map()
  /** sessionId -> last live Agent seen (needed to move the working directory). */
  const agents = new Map()
  /** Sessions with a running turn: folder renames wait for its end. */
  const activeTurns = new Set()
  /** Sessions whose folder rename was deferred or failed; retried at turn end. */
  const pendingRenames = new Set()

  const enqueue = (sessionId, task) => {
    const key = String(sessionId)
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous
      .then(() => (disposed ? undefined : task()))
      .catch(error => log?.warn?.(`${PLUGIN}: ${key}: ${errorText(error)}`))
      .finally(() => {
        if (queues.get(key) === next) queues.delete(key)
      })
    queues.set(key, next)
    return next
  }

  const eligibleSession = session => {
    const header = session?.header
    if (header === undefined) return false
    if (header.origin === 'subagent' || header.origin === 'side') return false
    return typeof header.cwd === 'string' && isAbsolute(header.cwd)
  }

  /** Ordinary fork child: seeded with an inherited history prefix and no side/subagent origin. */
  const isForkSession = session => {
    const header = session?.header
    return header?.isSeeded === true && (header.origin === undefined || header.origin === null)
  }

  const currentDirectory = session => {
    try {
      return ctx.workingDirectory.get(session)
    } catch {
      return undefined
    }
  }

  /** Source session id of a fork, read from the marker of the folder inherited as its working directory. */
  const forkSourceSessionId = async session => {
    const inherited = currentDirectory(session)
    if (typeof inherited !== 'string' || !isAbsolute(inherited)) return undefined
    if (inherited === session.header?.cwd) return undefined
    const marker = await readJson(join(inherited, MARKER))
    if (marker === undefined) return undefined
    const sourceId = marker.sessionId
    if (typeof sourceId !== 'string' || sourceId === '' || sourceId === String(session.id)) return undefined
    return sourceId
  }

  const agentFor = session => {
    const key = String(session.id)
    try {
      const live = ctx.get?.('agents')?.get?.(session.id)
      if (live !== undefined) return live
    } catch {}
    return agents.get(key)
  }

  /** Read our marker, or adopt a legacy folder in place. */
  const markerFor = async (folder, sessionId) => {
    const marker = await readJson(join(folder, MARKER))
    if (marker !== undefined) return marker.sessionId === String(sessionId) ? marker : undefined
    let adopted = basename(folder).includes(String(sessionId).replace(/^session-/, ''))
    for (const name of LEGACY_MARKERS) {
      if (adopted) break
      try {
        adopted = (await readFile(join(folder, name), 'utf8')).includes(String(sessionId))
      } catch {}
    }
    if (!adopted) return undefined
    const fresh = { plugin: PLUGIN, version: MARKER_VERSION, sessionId: String(sessionId), folder: basename(folder), adopted: true, pinned: false, links: [], history: [] }
    await writeJson(join(folder, MARKER), fresh)
    log?.info?.(`${PLUGIN}: adopted existing folder ${folder}`)
    return fresh
  }

  /** Find this session's real folder: memory, then its current working directory. */
  const locate = async session => {
    const known = folders.get(String(session.id))
    if (known !== undefined && await isDirectory(known)) return known
    const current = currentDirectory(session)
    if (typeof current !== 'string' || !isAbsolute(current)) return undefined
    if (current === session.header?.cwd) return undefined
    if (await markerFor(current, session.id) === undefined) return undefined
    folders.set(String(session.id), current)
    return current
  }

  // ------------------------------------------------------- folder creation

  const createFolder = async (agent, session, messages, signal) => {
    const header = session.header
    const root = expandRoot(settings.root, header.cwd)
    await mkdir(root, { recursive: true })
    // Initial real folder name: <linkPrefix><first message clipped like DSH's
    // fallback title>. When the summary title arrives the folder is renamed.
    const prefix = expandPrefix(settings.linkPrefix, session.id, header.createdAt, settings.dateFormat)
    let max = settings.maxNameChars
    if (IS_WINDOWS) max = Math.min(max, WINDOWS_PATH_BUDGET - charLength(root) - 1)
    const fallback = max >= 8 ? linkName(prefix, fallbackTitle(firstText(messages)), max) : ''
    const base = fallback !== '' ? fallback : folderName(session.id, header.createdAt, settings.dateFormat)
    let folder
    for (let index = 1; index <= 50 && folder === undefined; index++) {
      const candidate = join(root, index === 1 ? base : `${base}-${index}`)
      const info = await lstatOrUndefined(candidate)
      if (info === undefined) folder = candidate
      else if (info.isDirectory() && (await readJson(join(candidate, MARKER)))?.sessionId === String(session.id)) folder = candidate
    }
    if (folder === undefined) throw new Error(`no free folder name for "${base}" in ${root}`)
    await mkdir(folder, { recursive: true })
    for (const sub of settings.subfolders) await mkdir(join(folder, sub), { recursive: true })
    if (settings.readme) {
      try {
        await writeFile(join(folder, 'README.md'), readmeText(basename(folder), settings), { flag: 'wx' })
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
    }
    if ((await readJson(join(folder, MARKER))) === undefined) {
      await writeJson(join(folder, MARKER), {
        plugin: PLUGIN,
        version: MARKER_VERSION,
        sessionId: String(session.id),
        folder: basename(folder),
        createdAt: new Date().toISOString(),
        pinned: false,
        naming: 'title',
        namedTitle: null,
        links: [],
        history: [],
      })
    }
    if (signal?.aborted || disposed) return
    await ctx.workingDirectory.set(agent, folder, signal)
    folders.set(String(session.id), folder)
    log?.info?.(`${PLUGIN}: session "${session.id}" -> ${folder}`)
    // A title accepted before the folder existed names it (or links it) now.
    await reconcile(session)
  }

  /**
   * Give a fork its own real folder: <linkPrefix with the fork id>fork-<source id8>-<original title>
   * (source id8 from the inherited source folder marker; omitted when unavailable).
   * The marker's namedTitle is the inherited title so it never becomes a link or
   * renames the folder back; later renames follow the normal title rules.
   */
  const createForkFolder = async (agent, session, signal) => {
    const header = session.header
    const root = expandRoot(settings.root, header.cwd)
    await mkdir(root, { recursive: true })
    const titles = titleEvents(session)
    const rawTitle = latestAnyTitle(titles) || fallbackTitle(firstMessageTextFromSession(session))
    const originalTitle = rawTitle === '' ? 'fork' : rawTitle
    const sourceId = await forkSourceSessionId(session)
    const sourceId8 = sourceId === undefined ? '' : shortId(sourceId)
    const titlePart = [
      'fork',
      ...(sourceId8 === '' ? [] : [sourceId8]),
      ...(rawTitle === '' ? [] : [rawTitle]),
    ].join('-')
    const prefix = expandPrefix(settings.linkPrefix, session.id, header.createdAt, settings.dateFormat)
    let max = settings.maxNameChars
    if (IS_WINDOWS) max = Math.min(max, WINDOWS_PATH_BUDGET - charLength(root) - 1)
    let base = max >= 8 ? linkName(prefix, titlePart, max) : ''
    if (base === '') base = folderName(session.id, header.createdAt, settings.dateFormat)
    let folder
    for (let index = 1; index <= 50 && folder === undefined; index++) {
      const candidate = join(root, index === 1 ? base : `${base}-${index}`)
      const info = await lstatOrUndefined(candidate)
      if (info === undefined) folder = candidate
      else if (info.isDirectory() && (await readJson(join(candidate, MARKER)))?.sessionId === String(session.id)) folder = candidate
    }
    if (folder === undefined) throw new Error(`no free fork folder name for "${base}" in ${root}`)
    await mkdir(folder, { recursive: true })
    for (const sub of settings.subfolders) await mkdir(join(folder, sub), { recursive: true })
    if (settings.readme) {
      try {
        await writeFile(join(folder, 'README.md'), readmeText(basename(folder), settings), { flag: 'wx' })
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
    }
    if ((await readJson(join(folder, MARKER))) === undefined) {
      const at = new Date().toISOString()
      await writeJson(join(folder, MARKER), {
        plugin: PLUGIN,
        version: MARKER_VERSION,
        sessionId: String(session.id),
        folder: basename(folder),
        createdAt: at,
        pinned: false,
        naming: 'title',
        namedTitle: originalTitle,
        forked: true,
        forkTitle: originalTitle,
        forkSourceId: sourceId ?? null,
        links: [],
        history: [{ title: originalTitle, source: 'fork', renamed: basename(folder), at }],
      })
    }
    if (signal?.aborted || disposed) return
    await ctx.workingDirectory.set(agent, folder, signal)
    folders.set(String(session.id), folder)
    log?.info?.(`${PLUGIN}: fork session "${session.id}" -> ${folder}`)
  }

  /** Ensure a fork session owns its folder; idempotent on resume. */
  const ensureForkFolder = async (agent, session, signal) => {
    if (!eligibleSession(session) || !isForkSession(session)) return
    if (await locate(session) !== undefined) return
    await createForkFolder(agent, session, signal)
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent
    const session = agent?.session
    const key = session === undefined ? undefined : String(session.id)
    if (key !== undefined) agents.set(key, agent)
    if (key !== undefined && !decided.has(key)) {
      decided.add(key)
      try {
        if (isForkSession(session)) {
          await enqueue(key, () => ensureForkFolder(agent, session, payload.signal))
        }
        if (eligibleSession(session)
          && currentDirectory(session) === session.header.cwd
          && !hadModelReply(session)) {
          await enqueue(key, () => createFolder(agent, session, payload.messages, payload.signal))
        }
      } catch (error) {
        // Never block the conversation: it continues in the workspace.
        log?.warn?.(`${PLUGIN}: folder creation failed: ${errorText(error)}`)
      }
    }
    return next()
  })

  // ------------------------------------------------------------ title links

  /** Latest title that should own a link, honoring the user pin and an optional ignore filter. */
  const eligibleTitle = (titles, pinnedAlready, ignore = undefined) => {
    let pinned = pinnedAlready
    let chosen
    for (const data of titles) {
      if (ignore !== undefined && ignore(data)) continue
      const kind = data.source?.kind
      if (kind === 'user') {
        pinned = true
        chosen = data
      } else if (kind === 'provider' && settings.linkAutoTitles && !pinned) {
        chosen = data
      }
      // 'fallback' titles are a clipped first message: the folder name already carries it.
    }
    return { chosen, pinned }
  }

  /**
   * Rename the real folder to the title name and move the working directory
   * with it. Deferred while a turn runs or no live Agent is known.
   */
  const renameFolder = async (session, folder, title, source, marker, names, initial = false) => {
    const key = String(session.id)
    const markerPath = join(folder, MARKER)
    const { parent, prefix, max } = names
    const agent = agentFor(session)
    if (agent === undefined || activeTurns.has(key)) {
      pendingRenames.add(key)
      await writeJson(markerPath, marker)
      log?.debug?.(`${PLUGIN}: rename of ${folder} deferred`)
      return
    }
    const current = currentDirectory(session)
    if (typeof current !== 'string' || pathKey(current) !== pathKey(folder)) {
      log?.debug?.(`${PLUGIN}: working directory moved away from ${folder}, not renaming`)
      return
    }

    let target
    for (let index = 1; index <= 50 && target === undefined; index++) {
      const name = linkName(prefix, title, max, index === 1 ? '' : `-${index}`)
      if (name === '') return
      const currentBase = basename(folder)
      if (name === currentBase) {
        pendingRenames.delete(key)
        if (initial) {
          marker.naming = 'title'
          marker.namedTitle = title
        }
        if (source === 'user') marker.pinned = true
        await writeJson(markerPath, marker)
        return
      }
      if (sameName(name, currentBase)) {
        // Case-only rename of the same folder (Windows / macOS default filesystems).
        target = { name, path: join(parent, name) }
        break
      }
      const candidate = join(parent, name)
      const info = await lstatOrUndefined(candidate)
      if (info === undefined) target = { name, path: candidate }
      else if (await linkPointsTo(candidate, folder)) {
        // Our own link already holds the name: the folder takes its place.
        await removeLink(candidate)
        target = { name, path: candidate }
      }
    }
    if (target === undefined) {
      log?.warn?.(`${PLUGIN}: no free folder name for "${title}"`)
      return
    }
    if (disposed) return

    const links = Array.isArray(marker.links) ? marker.links : []
    const live = []
    for (const link of links) {
      if (link.name !== target.name && await linkPointsTo(join(parent, link.name), folder)) live.push(link)
    }

    try {
      await renameRealFolder(folder, target.path)
    } catch (error) {
      pendingRenames.add(key)
      throw error
    }
    try {
      await ctx.workingDirectory.set(agent, target.path)
    } catch (error) {
      await renameRealFolder(target.path, folder)
      throw error
    }
    folders.set(key, target.path)
    pendingRenames.delete(key)
    log?.info?.(`${PLUGIN}: renamed ${folder} -> ${target.path}`)
    if (settings.readme) {
      try {
        const readmePath = join(target.path, 'README.md')
        const old = await readFile(readmePath, 'utf8')
        const oldHeading = `# ${basename(folder)}\n`
        if (old.startsWith(oldHeading)) await writeFile(readmePath, `# ${target.name}\n${old.slice(oldHeading.length)}`, 'utf8')
      } catch {}
    }

    // Earlier links pointed at the old name: point them at the new one.
    const relinked = []
    for (const link of live) {
      const linkPath = join(parent, link.name)
      try {
        await removeLink(linkPath)
        const kind = await testing.createLink(target.path, linkPath, settings.windowsLinkType)
        relinked.push({ ...link, kind })
      } catch (error) {
        log?.warn?.(`${PLUGIN}: could not re-point ${linkPath}: ${errorText(error)}`)
      }
    }
    const at = new Date().toISOString()
    if (initial) {
      marker.naming = 'title'
      marker.namedTitle = title
    }
    if (source === 'user') marker.pinned = true
    marker.links = relinked
    marker.folder = target.name
    marker.current = target.name
    const history = Array.isArray(marker.history) ? marker.history.slice(-49) : []
    history.push({ title, source, renamed: target.name, from: basename(folder), at, ...(initial ? { initial: true } : {}) })
    marker.history = history
    await writeJson(join(target.path, MARKER), marker)
  }

  /** Parent, expanded prefix and length budget for a name placed next to `folder`. */
  const linkNames = (session, folder) => {
    const parent = dirname(folder)
    const prefix = expandPrefix(settings.linkPrefix, session.id, session.header?.createdAt, settings.dateFormat)
    let max = settings.maxNameChars
    if (IS_WINDOWS) max = Math.min(max, WINDOWS_PATH_BUDGET - charLength(parent) - 1)
    if (max < 8) {
      log?.warn?.(`${PLUGIN}: path too long for a link next to ${folder}`)
      return undefined
    }
    return { parent, prefix, max }
  }

  const ensureLink = async (session, folder, title, source) => {
    const markerPath = join(folder, MARKER)
    const marker = (await readJson(markerPath)) ?? { plugin: PLUGIN, version: MARKER_VERSION, sessionId: String(session.id), folder: basename(folder), links: [], history: [] }
    // The folder's own naming title never gets a link.
    if (marker.namedTitle === title) {
      if (source === 'user' && marker.pinned !== true) {
        marker.pinned = true
        await writeJson(markerPath, marker)
      }
      return
    }
    const links = Array.isArray(marker.links) ? marker.links : []
    const pinNow = source === 'user' && marker.pinned !== true
    if (source === 'user') marker.pinned = true
    else if (marker.pinned) return

    const names = linkNames(session, folder)
    if (names === undefined) return
    const { parent, prefix, max } = names
    if (settings.titleMode === 'rename') return renameFolder(session, folder, title, source, marker, names)

    // Same title as an existing live link: nothing to do.
    const existing = links.find(link => link.title === title)
    if (existing !== undefined && await linkPointsTo(join(parent, existing.name), folder)) {
      if (pinNow) await writeJson(markerPath, marker)
      return
    }

    let chosen
    for (let index = 1; index <= 50 && chosen === undefined; index++) {
      const name = linkName(prefix, title, max, index === 1 ? '' : `-${index}`)
      if (name === '') return
      if (sameName(name, basename(folder))) {
        log?.debug?.(`${PLUGIN}: title equals the folder name, no link needed`)
        return
      }
      const candidate = join(parent, name)
      const info = await lstatOrUndefined(candidate)
      if (info === undefined) chosen = { name, path: candidate, reused: false }
      else if (await linkPointsTo(candidate, folder)) chosen = { name, path: candidate, reused: true }
    }
    if (chosen === undefined) {
      log?.warn?.(`${PLUGIN}: no free link name for "${title}"`)
      return
    }
    if (disposed) return

    let kind = links.find(link => link.name === chosen.name)?.kind
    if (!chosen.reused) {
      try {
        kind = await testing.createLink(folder, chosen.path, settings.windowsLinkType)
      } catch (error) {
        if (!settings.renameFallback || error?.code === 'EEXIST') throw error
        log?.warn?.(`${PLUGIN}: link ${chosen.path} failed (${error?.code ?? error}), renaming the folder instead`)
        return renameFolder(session, folder, title, source, marker, names)
      }
      log?.info?.(`${PLUGIN}: ${kind} ${chosen.path} -> ${folder}`)
    }

    let kept = links.filter(link => link.name !== chosen.name)
    if (!settings.keepPreviousLinks) {
      const survivors = []
      for (const link of kept) {
        const linkPath = join(parent, link.name)
        if (await linkPointsTo(linkPath, folder)) {
          try {
            await removeLink(linkPath)
            log?.info?.(`${PLUGIN}: removed previous link ${linkPath}`)
            continue
          } catch (error) {
            log?.warn?.(`${PLUGIN}: could not remove ${linkPath}: ${errorText(error)}`)
          }
        }
        // Not ours any more (or removal failed): forget only if it no longer exists as our link.
        if (await linkPointsTo(linkPath, folder)) survivors.push(link)
      }
      kept = survivors
    }
    const at = new Date().toISOString()
    marker.links = [...kept, { name: chosen.name, title, source, kind, at }]
    marker.current = chosen.name
    const history = Array.isArray(marker.history) ? marker.history.slice(-49) : []
    history.push({ title, source, link: chosen.name, at })
    marker.history = history
    await writeJson(markerPath, marker)
  }

  /** Fix a title-based real folder whose casing differs from its expected title. */
  const alignFolderCase = async (session, folder, marker) => {
    if (marker === undefined || marker.adopted === true || marker.sessionId !== String(session.id)) return folder
    const names = linkNames(session, folder)
    if (names === undefined) return folder
    let expected = ''
    if (marker.forked === true) {
      const src8 = typeof marker.forkSourceId === 'string' && marker.forkSourceId !== '' ? shortId(marker.forkSourceId) : ''
      const forkTitle = typeof marker.forkTitle === 'string' && marker.forkTitle !== 'fork' ? marker.forkTitle : ''
      const part = ['fork', ...(src8 === '' ? [] : [src8]), ...(forkTitle === '' ? [] : [forkTitle])].join('-')
      expected = linkName(names.prefix, part, names.max)
    } else if (typeof marker.namedTitle === 'string' && marker.namedTitle !== '') {
      expected = linkName(names.prefix, marker.namedTitle, names.max)
    }
    if (expected === '' || expected === basename(folder) || expected.toLowerCase() !== basename(folder).toLowerCase()) return folder
    const key = String(session.id)
    const agent = agentFor(session)
    if (agent === undefined || activeTurns.has(key)) {
      pendingRenames.add(key)
      return folder
    }
    const current = currentDirectory(session)
    if (typeof current !== 'string' || pathKey(current) !== pathKey(folder)) return folder
    const targetPath = join(dirname(folder), expected)
    await renameRealFolder(folder, targetPath)
    try {
      await ctx.workingDirectory.set(agent, targetPath)
    } catch (error) {
      await renameRealFolder(targetPath, folder)
      throw error
    }
    folders.set(key, targetPath)
    pendingRenames.delete(key)
    marker.folder = expected
    const history = Array.isArray(marker.history) ? marker.history.slice(-49) : []
    history.push({ source: 'case', renamed: expected, from: basename(folder), at: new Date().toISOString() })
    marker.history = history
    await writeJson(join(targetPath, MARKER), marker)
    log?.info?.(`${PLUGIN}: case-corrected ${folder} -> ${targetPath}`)
    return targetPath
  }

  /** Drop links created for DSH's automatic fork disambiguation title ("<title> (N)"). */
  const cleanupForkAutoLinks = async (folder, marker) => {
    if (marker === undefined || marker.forked !== true || typeof marker.forkTitle !== 'string' || marker.forkTitle === '') return marker
    const forkTitle = marker.forkTitle
    const links = Array.isArray(marker.links) ? marker.links : []
    const kept = []
    let changed = false
    for (const link of links) {
      if (typeof link?.title === 'string' && isForkAutoTitle(link.title, forkTitle)) {
        const linkPath = join(dirname(folder), link.name)
        if (await linkPointsTo(linkPath, folder)) {
          try {
            await removeLink(linkPath)
            log?.info?.(`${PLUGIN}: removed automatic fork title link ${linkPath}`)
          } catch (error) {
            log?.warn?.(`${PLUGIN}: could not remove automatic fork title link ${linkPath}: ${errorText(error)}`)
            kept.push(link)
            continue
          }
        }
        changed = true
        continue
      }
      kept.push(link)
    }
    const history = Array.isArray(marker.history) ? marker.history : []
    const keptHistory = history.filter(entry => !(entry?.source === 'user' && typeof entry.title === 'string' && isForkAutoTitle(entry.title, forkTitle)))
    if (keptHistory.length !== history.length) changed = true
    if (!changed) return marker
    marker.links = kept
    marker.history = keptHistory
    const realUser = kept.some(link => link.source === 'user') || keptHistory.some(entry => entry.source === 'user')
    if (!realUser) marker.pinned = false
    if (!kept.some(link => link.name === marker.current)) {
      marker.current = kept.length > 0 ? kept[kept.length - 1].name : basename(folder)
    }
    await writeJson(join(folder, MARKER), marker)
    return marker
  }

  /** Name the folder after the first title and keep the latest title link in sync. */
  const reconcile = async session => {
    let folder = await locate(session)
    if (folder === undefined) return
    let marker = await readJson(join(folder, MARKER))
    if (marker !== undefined && marker.sessionId === String(session.id) && marker.adopted !== true) {
      const aligned = await alignFolderCase(session, folder, marker)
      if (aligned !== folder) {
        folder = aligned
        marker = (await readJson(join(folder, MARKER))) ?? marker
      }
    }
    marker = await cleanupForkAutoLinks(folder, marker)
    const titles = titleEvents(session)
    // Initial naming: the first provider summary or user title becomes the real
    // folder name. Until then the folder keeps the fallback name built from the
    // clipped first message; folders created by an older version are migrated
    // to the DSH fallback title the same way. Adopted legacy folders keep their name.
    if (marker !== undefined && marker.sessionId === String(session.id)
      && marker.adopted !== true && marker.namedTitle == null) {
      const first = firstNamingTitle(titles)
      const names = linkNames(session, folder)
      if (first !== undefined) {
        if (names !== undefined) {
          await renameFolder(session, folder, first.title, first.source?.kind, marker, names, true)
          folder = (await locate(session)) ?? folder
          marker = (await readJson(join(folder, MARKER))) ?? marker
        }
      } else {
        const fallbackText = latestFallbackTitle(titles)
        if (fallbackText !== undefined && names !== undefined) {
          const targetName = linkName(names.prefix, fallbackText, names.max)
          if (targetName !== '' && !sameName(targetName, basename(folder))) {
            await renameFolder(session, folder, fallbackText, 'fallback', marker, names)
            folder = (await locate(session)) ?? folder
            marker = (await readJson(join(folder, MARKER))) ?? marker
          }
        }
      }
    }
    // Initial naming still pending (rename deferred to turn end, or the folder
    // cannot move): do not add a link for the title that will name the folder.
    if (marker !== undefined && marker.sessionId === String(session.id)
      && marker.adopted !== true && marker.namedTitle == null
      && firstNamingTitle(titles) !== undefined) return
    const forkAutoFilter = marker !== undefined && marker.forked === true && marker.pinned !== true
      && !(Array.isArray(marker.links) && marker.links.length > 0) && typeof marker.forkTitle === 'string'
      ? data => data?.source?.kind === 'user' && isForkAutoTitle(data.title, marker.forkTitle)
      : undefined
    const { chosen } = eligibleTitle(titles, false, forkAutoFilter)
    if (chosen === undefined) return
    if (marker?.namedTitle === chosen.title) return
    await ensureLink(session, folder, chosen.title, chosen.source?.kind)
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type === 'turn/start' || event?.type === 'turn/end') {
        const key = String(session?.id)
        if (event.type === 'turn/start') activeTurns.add(key)
        else {
          activeTurns.delete(key)
          if (eligibleSession(session)) enqueue(key, () => reconcile(session))
        }
        return
      }
      if (event?.type !== 'session/title') return
      const data = event.data
      if (typeof data?.title !== 'string' || !eligibleSession(session)) return
      const kind = data.source?.kind
      // 'fallback' never makes a link, but may refresh the folder's fallback name.
      if (kind !== 'user' && kind !== 'provider' && kind !== 'fallback') return
      // No folder yet: createFolder reconciles the titles afterwards.
      enqueue(session.id, () => reconcile(session))
    } catch (error) {
      log?.warn?.(`${PLUGIN}: title listener failed: ${errorText(error)}`)
    }
  })

  ctx.on('agent/created', payload => {
    const agent = payload?.agent
    const session = agent?.session
    if (session !== undefined) agents.set(String(session.id), agent)
    if (!eligibleSession(session)) return
    if (isForkSession(session)) {
      // A fork gets its own folder under its new id; resumed forks already have it.
      enqueue(session.id, async () => {
        await ensureForkFolder(agent, session, payload?.signal)
        await reconcile(session)
      })
      return
    }
    // Restarted or resumed sessions: re-find the folder and repair links in the background.
    if (payload?.source === 'resume') {
      enqueue(session.id, () => reconcile(session))
    }
  })

  // ---------------------------------------------------------- prompt section

  if (settings.promptSection) {
    const disposeSection = ctx.systemPrompt.section({
      name: PLUGIN,
      order: SECTION_ORDER,
      text: sectionText(settings),
    })
    ctx.effect(() => disposeSection, `${PLUGIN}.section()`)
  }

  return () => {
    disposed = true
    agents.clear()
  }
}
