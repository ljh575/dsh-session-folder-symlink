# dsh-session-folder-symlink

[English](README.en.md) | **简体中文**

DeepSeek Harness host 插件：每个新会话一个独立文件夹。首条消息时先以 `<linkPrefix><首条消息截断>`（与 DSH 的 fallback 标题一致：前 5 个词、最多 40 字节）创建真实目录并切工作目录；会话的第一个标题（自动生成的摘要标题，或手动标题）到达后，真实目录改名为 `<linkPrefix><标题>`；之后再改名时默认真实目录不动，新名称以目录链接（软链接 / junction）出现；也可配置为直接改名文件夹，链接创建失败时自动回落为改名。兼容 Windows / macOS / Linux。

## 安装

```sh
# 从 npm
dsh plugin --profile <profile> add dsh-session-folder-symlink

# 从 GitHub
dsh plugin --profile <profile> add github:ljh575/dsh-session-folder-symlink

# 本地目录
dsh plugin --profile <profile> add /path/to/dsh-session-folder-symlink
```

`<profile>` 是 DSH profile 名（桌面版为 `desktop`）。安装后在 **Plugins** 里启用，或重启 DSH。

## 布局

```
<root>/                                          root 默认 = 会话所在工作区
├── 20261215-0e23ac5a-会话文件夹支持软链接/       ← 真实目录：首条消息时先以 <linkPrefix><首条消息截断> 创建，摘要标题到达后改名为摘要标题
│   ├── process/   output/   README.md
│   └── .session-folder.json                     ← 标记：会话ID、命名标题、链接列表、改名历史
├── 20261215-0e23ac5a-会话文件夹重设计 → 真实目录    ← 之后再改名生成的链接
└── 20261218-a1b2c3d4-fork-0e23ac5a-会话文件夹支持软链接/    ← fork 会话自己的真实目录（新 id + 原 id 前8位 + 原标题）
```

## 行为

| 场景 | 行为 |
|---|---|
| 新建会话 | 不建目录 |
| 第一条消息 | 模型第一步之前创建真实目录 `<linkPrefix><首条消息截断>`（前 5 个词、最多 40 字节，与 DSH 的 fallback 标题一致）并把工作目录切过去；首条消息没有文字时用 `<日期>-<ID前8位>/` |
| 第一个标题（provider 摘要或手动改名） | 把真实目录改名为 `<linkPrefix><标题>`，工作目录跟着切换；**标题就是真实目录本身，不建同名链接** |
| 首条消息截断的 fallback 标题 | 用作初始目录名（DSH 的 fallback 标题若与初始名不同会刷新为它）；不建链接 |
| 一直没有摘要或手动标题 | 真实目录保留 fallback 名称（不再只有占位前缀） |
| 之后的自动生成标题（provider） | 默认不建链接；`linkAutoTitles: true` 时建链接 |
| 之后的手动改名 | 建链接；之后自动标题不再建链接 |
| 再次改名 | 默认保留旧链接；`keepPreviousLinks: false` 时删除旧链接（只删仍指向本目录的链接，不跟进目录） |
| 名称与真实目录同名 | 不建链接 |
| 仅大小写不同的标题 | Windows / macOS 上也会真正更新真实目录的大小写（如 `...-test` → `...-Test`）；resume / 轮次结束时会把旧目录名对齐到 marker 标题的大小写 |
| 名称冲突 | 追加 `-2`、`-3`… |
| 首条消息前就改名 | 记下标题，目录创建后按它命名真实目录 |
| DSH 重启 / resume | 用工作目录中的标记文件找回目录，补做命名和缺失的最新标题链接 |
| 旧版本建的目录（非沿用的旧插件目录） | 下次 resume 或标题事件时：有首个标题则改名为标题，否则先改为 DSH 的 fallback 标题（例如 v1.1.0 留下的 `<日期>-<ID前8位>` 占位目录） |
| 普通 fork 会话（`header.isSeeded`，非 side/子代理） | fork 是新 id：为它创建独立真实目录 `<linkPrefix（用 fork 新 id 展开）>fork-<原id前8位>-<原标题>`（默认前缀下即 `<日期>-<新id前8位>-fork-<原id前8位>-<原标题>`；原 id 前8位取自 fork 继承的源会话文件夹里的 marker；源会话未被管理时省略该段），把 fork 的工作目录切过去，marker 归 fork 自己的 id；源会话目录和链接不受影响 |
| fork 会话之后改名 | 与普通会话相同的 symlink 规则：真实目录（`...-fork-<原id前8位>-<原标题>`）不动，在旁边创建 `<linkPrefix><新标题>` 链接；`titleMode: rename` 或链接失败回落时相应改真实目录名。DSH 在 fork 后自动追加的消歧标题 `原标题 (1)` / `原标题（2）` 不建链接；旧版本误建的这类链接会在恢复该 fork 会话时清理（只删仍指向本 fork 真实目录的链接） |
| 子代理 / 侧边对话（`origin: side`） / 已移动工作目录的会话 / 插件启用前已有回复的会话 | 跳过 |
| 建目录失败 | 记日志，会话留在工作区根目录，不阻塞对话 |

## 标题处理模式（`titleMode`）

| 模式 | 行为 |
|---|---|
| `symlink`（默认） | 第一个标题成为真实目录名；之后每个标题在旁边建目录链接，真实目录不再改名 |
| `rename` | 把真实目录改名为 `<linkPrefix><标题>`（第一个标题同样如此），并通过 `workingDirectory.set` 把工作目录切到新路径；已有的指向本目录的链接会重新指向新路径 |
| `symlink` + `renameFallback: true`（默认） | 链接创建失败（Windows `auto` 下软链接和 junction 都失败）时改为 `rename` 处理 |

改名会等当前轮次结束（`turn/end`）后再执行，避免正在运行的命令丢失目录；改名失败（如 Windows 上目录被占用）会在下一轮结束时重试。

## 各平台链接方式

| 平台 | 链接类型 |
|---|---|
| Linux / macOS | 相对目录软链接（整个 root 移动后仍有效） |
| Windows | `auto`：先目录软链接（需开发者模式或管理员），失败改用 NTFS junction（无需权限）；可设 `symlink` / `junction` |

## 配置

在 profile 自己的 `cordis.patch.yml` 覆盖（覆盖会替换整个 `config`）：

```yaml
- id: session-folder-symlink
  config:
    enabled: true
    root: ''                      # '' = 工作区；相对路径 = 工作区内；支持绝对路径、%VAR%、$VAR、~
    subfolders: [process, output]
    readme: true
    promptSection: true           # 系统提示注入文件归放说明
    linkPrefix: '{date}-{id8}-'   # 名称前缀模板（真实目录名和链接名都用）：{date} {date:格式} {id8} {id} {time} {yyyy} {mm} {dd}；'' = 只用标题
    dateFormat: 'YYYYMMDD'        # {date} 的格式：YYYY YY MM DD HH mm ss，其他字符原样保留
    maxNameChars: 96              # 名称总长（含前缀），超长只截断标题
    linkAutoTitles: false         # true = 自动生成的标题也建链接（默认只有手动改名建链接）
    keepPreviousLinks: true       # 保留旧链接
    windowsLinkType: auto         # auto | symlink | junction
    titleMode: symlink            # symlink = 建目录链接 | rename = 直接改名文件夹
    renameFallback: true          # symlink 模式下链接失败时改名文件夹
```

`{date}` 默认按 `dateFormat` 展开（默认 `YYYYMMDD`，如 `20261219`）；也可以在 `linkPrefix` 里用 `{date:YYYY-MM-DD_HHmmss}` 内联覆盖。时间取会话创建时间（fork 取 fork 自己的创建时间），按本地时区计算；非法文件名字符仍会被名称清洗去掉。

## 名称清洗

去掉控制字符和 `<>:"/\|?*`，合并空白，去首尾点和空格，Windows 保留名（CON、NUL、COM1…）加 `_` 前缀，按字符截断不拆 emoji。Windows 上链接完整路径超过 240 字符时进一步截短标题。

## 排查：摘要标题没有生成

如果会话目录停留在 fallback 名称（`<linkPrefix><首条消息截断>`）而不是摘要标题，可能是 DSH 的标题模型调用没有产出 provider 标题（此时只有 fallback 标题，插件不会报错，目录保留 fallback 名称）。常见原因是启用了可选实验 bundle `@deepseek-ai/dsh-experimental-session-titles-bundle`：它的 `optional-session-title-all-prompts` 默认 `maxOutputTokens: 64` 偏小，输出被截断（`finish = max-tokens`）时标题生成静默失败。DSH 基础自带的 first-prompt 标题提供者默认是 4096。可在 profile 的 `cordis.patch.yml` 里提高上限：

```yaml
- id: optional-session-title-all-prompts
  config:
    targetWords: 5
    targetCjkCharacters: 10
    maxInputBytes: 4096
    maxOutputTokens: 1024
    timeoutMs: 60000
```

## 限制

- 请不要同时启用其他会话文件夹类插件。
- 只在会话工作目录仍是其真实目录时维护链接；手动把工作目录切到别处后不再更新链接。
- 插件停用或 DSH 未运行期间的改名，在下次恢复该会话时只补建最新标题的链接。
- junction 不能指向网络路径（UNC / 映射盘）；网络盘上请开启 Windows 开发者模式以使用软链接。
- 文件夹和链接从不自动删除（`keepPreviousLinks: false` 时替换旧链接除外）。
- `rename` 模式下真实路径会变化：外部引用旧绝对路径的脚本/快捷方式会失效。
- 如果会话始终没有自动摘要标题或手动标题，真实目录保留 fallback 名 `<linkPrefix><首条消息截断>`（消息没有文字时为 `<日期>-<ID前8位>`）。
- 沿用的旧插件目录（如 `<日期>-<完整会话ID>`）保持原名不动，不会迁移为标题名。

## 开发

```sh
node --test test/plugin.test.js
SFS_LINK_TYPE=junction node --test test/plugin.test.js   # Windows 强制 junction
```

## License

[MIT](LICENSE)
