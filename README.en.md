# dsh-session-folder-symlink

**English** | [简体中文](README.md)

A DeepSeek Harness host plugin. Every new conversation gets a private folder: on the first message it is created as `<linkPrefix><clipped first message>` (matching DSH's fallback title: the first 5 whitespace words within 40 UTF-8 bytes), then **renamed once the conversation's first title (the automatically generated summary, or a manual title) exists**. If no such title ever appears the folder keeps the fallback name. Later renames keep the real folder and add the new name as a directory link (symlink / junction); configured to rename, the folder itself is renamed, and a link that cannot be created falls back to renaming. Works on Windows, macOS and Linux.

## Install

```sh
# from npm
dsh plugin --profile <profile> add dsh-session-folder-symlink

# from GitHub
dsh plugin --profile <profile> add github:ljh575/dsh-session-folder-symlink

# from a local checkout
dsh plugin --profile <profile> add /path/to/dsh-session-folder-symlink
```

`<profile>` is the DSH profile name (`desktop` for the desktop client). Enable it under **Plugins**, or restart DSH.

Requires DSH `>=0.3.0-rc.2`.

## Layout

```
<root>/                                              root defaults to the session's workspace
├── 20261215-0e23ac5a-会话文件夹支持软链接/           ← real folder: created as <linkPrefix><clipped first message> on the first message, renamed to the summary title
│   ├── process/   output/   README.md
│   └── .session-folder.json                         ← marker: session id, naming title, links, rename history
├── 20261215-0e23ac5a-会话文件夹重设计 → real folder  ← link created by a later rename
└── 20261218-a1b2c3d4-fork-0e23ac5a-会话文件夹支持软链接/ ← a fork's own real folder (new id + source id8 + inherited title)
```

## Behaviour

| Situation | Result |
|---|---|
| New conversation | No folder yet |
| First message | Before the model's first step, creates the real folder `<linkPrefix><clipped first message>` (first 5 whitespace words within 40 UTF-8 bytes, matching DSH's fallback title) and switches the working directory there; a message without text uses `<date>-<id8>/` |
| First title (provider summary or manual rename) | Renames the real folder to `<linkPrefix><title>` and moves the working directory there; **the title is the real directory itself, with no same-named link** |
| Truncated first-message title (fallback) | Used as the initial folder name (a DSH fallback title that differs from the initial name refreshes it); never creates a link |
| No summary or manual title ever arrives | The real folder keeps the fallback name |
| Later automatic titles (provider) | No link by default; creates one with `linkAutoTitles: true` |
| Later manual rename | Creates a link; automatic titles stop creating links afterwards |
| Renaming again | Keeps earlier links by default; with `keepPreviousLinks: false` the previous link is removed (only links that still resolve to this folder, never following them) |
| Name equals the real folder | No link created |
| Case-only title change | On Windows / macOS the real folder's casing is really updated (for example `...-test` → `...-Test`); resume / turn end aligns an older folder name to the casing of the marker title |
| Name collision | Appends `-2`, `-3`, … |
| Rename before the first message | Remembered; the folder is named after it once created |
| DSH restart / resume | Finds the folder through its marker in the working directory, applies the naming and repairs the missing link for the latest title |
| Folders created by an earlier version (not adopted legacy folders) | On the next resume or title event: renamed to the first title if one exists, otherwise to DSH's fallback title first (for example the bare `<date>-<id8>` placeholder left by v1.1.0) |
| Ordinary fork (header.isSeeded, not side/subagent) | A fork has its own new session id: the plugin creates its own real folder `<linkPrefix with the fork id>fork-<source id8>-<inherited title>` (with the default prefix: `<date>-<new id8>-fork-<source id8>-<inherited title>`; the source id8 comes from the marker of the source folder the fork inherited as its working directory, omitted when the source is not managed) and switches the fork's working directory there; the marker belongs to the fork id, and the source folder and links are untouched |
| Renaming a fork later | Same link rules as any session: the real fork folder (`...-fork-<source id8>-<original title>`) keeps its name and a `<linkPrefix><new title>` link is created next to it; `titleMode: rename` or the link-failure fallback renames the real folder as usual. The automatic disambiguation title DSH appends right after forking (`<original title> (1)` / `（2）`) creates no link; links of that shape left by an earlier version are removed when the fork session is resumed (only links that still point to the fork's real folder) |
| Subagent / side conversations (`origin: side`) / sessions whose working directory was moved / sessions that already had replies before the plugin loaded | Skipped |
| Folder creation fails | Logged; the conversation continues in the workspace root |

## Title handling (`titleMode`)

| Mode | Behaviour |
|---|---|
| `symlink` (default) | The first title names the real folder; each later title adds a directory link next to it |
| `rename` | The real folder is renamed to `<linkPrefix><title>` (including for the first title) and `workingDirectory.set` moves the working directory to the new path; existing links to this folder are re-pointed |
| `symlink` + `renameFallback: true` (default) | When a link cannot be created (on Windows `auto`, both symlink and junction failed), the folder is renamed instead |

Renames wait for the running turn to end (`turn/end`) so commands in flight never lose their directory; a failed rename (a busy directory on Windows, for example) is retried at the end of the next turn.

## Links per platform

| Platform | Link kind |
|---|---|
| Linux / macOS | Relative directory symlink (survives moving the whole root) |
| Windows | `auto`: directory symlink first (needs Developer Mode or admin), otherwise an NTFS junction, which needs no privilege; set `symlink` or `junction` to pin one |

## Configuration

Override in the profile's own `cordis.patch.yml` layer (an override replaces the whole `config`):

```yaml
- id: session-folder-symlink
  config:
    enabled: true
    root: ''                      # '' = workspace; relative = inside it; absolute, %VAR%, $VAR and ~ are expanded
    subfolders: [process, output]
    readme: true
    promptSection: true           # add file-placement guidance to the system prompt
    linkPrefix: '{date}-{id8}-'   # name prefix template, used for the real folder and its links: {date} {date:FORMAT} {id8} {id} {time} {yyyy} {mm} {dd}; '' = title only
    dateFormat: 'YYYYMMDD'        # format for {date}: YYYY YY MM DD HH mm ss; other characters are kept verbatim
    maxNameChars: 96              # total name length including the prefix; only the title is shortened
    linkAutoTitles: false         # true = automatic titles also create links (default: manual renames only)
    keepPreviousLinks: true       # keep links of earlier titles
    windowsLinkType: auto         # auto | symlink | junction
    titleMode: symlink            # symlink = directory links | rename = rename the folder itself
    renameFallback: true          # symlink mode: rename the folder when a link cannot be created
```

`{date}` expands with `dateFormat` (default `YYYYMMDD`, e.g. `20261219`); override it inline with `{date:YYYY-MM-DD_HHmmss}` in `linkPrefix`. The time comes from the session's creation time (a fork uses its own creation time) in local time; characters invalid in file names are still removed by the name cleanup.

## Name cleanup

Control characters and `<>:"/\|?*` are removed, whitespace is collapsed, leading and trailing dots and spaces are trimmed, Windows reserved names (CON, NUL, COM1, …) get a `_` prefix, and names are clipped by code point so emoji are never split. On Windows a full link path over 240 characters shortens the title further.

## Troubleshooting: no summary title?

If a session folder stays at its fallback name (`<linkPrefix><clipped first message>`) instead of a summary title, DSH's title model call probably produced no provider title (only the fallback title exists; the plugin logs nothing and keeps the fallback folder name). A common cause is enabling the optional experimental bundle `@deepseek-ai/dsh-experimental-session-titles-bundle`: its `optional-session-title-all-prompts` plugin defaults to `maxOutputTokens: 64`, and a truncated response (`finish = max-tokens`) makes title generation fail silently. The base first-prompt title provider uses 4096. Raise the cap in the profile's `cordis.patch.yml`:

```yaml
- id: optional-session-title-all-prompts
  config:
    targetWords: 5
    targetCjkCharacters: 10
    maxInputBytes: 4096
    maxOutputTokens: 1024
    timeoutMs: 60000
```

## Limitations

- Do not enable another session-folder plugin at the same time.
- Links are maintained only while the session's working directory is still its real folder; after you move the directory elsewhere they stop updating.
- A rename made while the plugin was disabled or DSH was not running is only repaired as the latest title link the next time that session is resumed.
- A junction cannot target a network path (UNC or mapped drive); enable Windows Developer Mode on network drives to use symlinks.
- Folders and links are never deleted automatically (except replacing a previous link when `keepPreviousLinks: false`).
- In `rename` mode the real path changes: scripts and shortcuts that reference an old absolute path break.
- If a conversation never gets a provider summary or a manual title, the real folder keeps the fallback name `<linkPrefix><clipped first message>` (or `<date>-<id8>` when the message has no text).
- Adopted legacy folders (for example `<date>-<full session id>`) keep their name and are not migrated to a title.

## Development

```sh
node --test test/plugin.test.js
SFS_LINK_TYPE=junction node --test test/plugin.test.js   # force NTFS junctions on Windows
```

## License

[MIT](LICENSE)
