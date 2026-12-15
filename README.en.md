# dsh-session-folder-symlink

**English** | [简体中文](README.md)

A DeepSeek Harness host plugin. Every new conversation gets a private folder, and **a rename keeps the real folder and adds the new name as a directory link (symlink / junction)**. It can also rename the folder itself, and a link that cannot be created falls back to renaming. Works on Windows, macOS and Linux.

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
├── 2026-12-15-0e23ac5a-帮我写一个插件/                ← real folder, created on the first message
│   ├── process/   output/   README.md               (not renamed in symlink mode)
│   └── .session-folder.json                         ← marker: session id, links, rename history
└── 2026-12-15-0e23ac5a-会话文件夹重设计 → real folder ← link created by a manual rename
```

## Behaviour

| Situation | Result |
|---|---|
| New conversation | No folder yet |
| First message | Before the model's first step, creates `<date>-<id8>-<first message summary>/` and switches the working directory there (durable; resume restores it) |
| Automatic title (provider) | No link by default; creates one with `linkAutoTitles: true` |
| Truncated first-message title (fallback) | Ignored — the folder name already carries the summary |
| Manual rename | Creates a link; automatic titles stop creating links afterwards |
| Renaming again | Keeps earlier links by default; with `keepPreviousLinks: false` the previous link is removed (only links that still resolve to this folder, never following them) |
| Link name equals the real folder | No link created |
| Name collision | Appends `-2`, `-3`, … |
| Rename before the first message | Link is created as soon as the folder exists |
| DSH restart / resume | Finds the folder through its marker in the working directory and repairs the missing link for the latest title |
| Subagent / side conversations / sessions whose working directory moved (including forks) / sessions that already had replies before the plugin loaded | Skipped |
| Folder creation fails | Logged; the conversation continues in the workspace root |

## Title handling (`titleMode`)

| Mode | Behaviour |
|---|---|
| `symlink` (default) | The real folder keeps its name; each title adds a directory link next to it |
| `rename` | The real folder is renamed to `<linkPrefix><title>` and `workingDirectory.set` moves the working directory to the new path; existing links to this folder are re-pointed |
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
    folderSummaryChars: 36        # first-message summary in the real folder name (0 = no summary)
    linkPrefix: '{date}-{id8}-'   # link prefix template: {date} {id8} {id} {time} {yyyy} {mm} {dd}; '' = title only
    maxNameChars: 64              # total link name length including the prefix; only the title is shortened
    linkAutoTitles: false         # true = automatic titles also create links (default: manual renames only)
    keepPreviousLinks: true       # keep links of earlier titles
    windowsLinkType: auto         # auto | symlink | junction
    titleMode: symlink            # symlink = directory links | rename = rename the folder itself
    renameFallback: true          # symlink mode: rename the folder when a link cannot be created
```

## Name cleanup

Control characters and `<>:"/\|?*` are removed, whitespace is collapsed, leading and trailing dots and spaces are trimmed, Windows reserved names (CON, NUL, COM1, …) get a `_` prefix, and names are clipped by code point so emoji are never split. On Windows a full link path over 240 characters shortens the title further.

## Limitations

- Do not enable another session-folder plugin at the same time.
- Links are maintained only while the session's working directory is still its real folder; after you move the directory elsewhere they stop updating.
- A rename made while the plugin was disabled or DSH was not running is only repaired as the latest title link the next time that session is resumed.
- A junction cannot target a network path (UNC or mapped drive); enable Windows Developer Mode on network drives to use symlinks.
- Folders and links are never deleted automatically (except replacing a previous link when `keepPreviousLinks: false`).
- In `rename` mode the real path changes: scripts and shortcuts that reference an old absolute path break.

## Development

```sh
node --test test/plugin.test.js
SFS_LINK_TYPE=junction node --test test/plugin.test.js   # force NTFS junctions on Windows
```

## License

[MIT](LICENSE)
