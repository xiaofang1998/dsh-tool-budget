# @local/dsh-tool-budget

为 DeepSeek Harness 减少每步发送的工具说明和长文本结果。**v0.2.0** 默认按当前 Agent 的工具集自动选择处理方式。

| 工具模式 | 模型看到的工具 | 如何取回原文 |
| --- | --- | --- |
| Native | 常驻工具、紧凑目录。用 `tool_budget` 搜索并临时提升隐藏工具 | 用 `tool_budget_restore` 分页读取当前 Agent 的快照 |
| PTC | 保留宿主的 `run_code` 入口，精简 SDK 声明，不额外注册 Native 元工具 | 当步可用 `tools.read` 且宿主成功保存原文时，按预览中的路径回读 |
| 暂无工具 | 等待工具集就绪 | 无需手动重载 |

本版修复了初始工具集为空、PTC 切换至 Native 时漏挂，以及切出 Native 时残留限制和目录的问题。工具变更时会重新核对每个 Agent。可与 [Task Gate](https://github.com/xiaofang1998/dsh-task-gate) 和 [Codex Memory](https://github.com/xiaofang1998/dsh-codex-memory) 独立搭配。

已验证环境：DeepSeek Harness Desktop 自带的 0.4.0-rc.1 headless 宿主，隔离 `DSH_HOME`，脚本模拟模型，无真实模型调用。实际的 Desktop 图形会话和真实模型费用不在验证范围内。

## 行为

### 披露（Native 根）

- 只有 Agent 作用域内“继承”的工具能被隐藏。`agent.ctx.tools.restrict({ deny })` 只影响继承层；本插件通过 `agent.ctx.tools.register` 注册的元工具，以及其他插件在该 Agent 作用域内注册的工具，始终可见。
- `resident_tools` 与 `always_full_schema_tools` 始终声明完整 schema。其余继承工具先被收集（首次限制前捕获完整集合），随后从根中隐藏。
- 新出现的继承工具在下一次 `tools/change` 同步对账时被隐藏；已被提供者撤回的提升工具会在对账时从缓存与提升表中移除，不再报告为可调用。
- 系统提示中的整个披露段（标题、说明、目录、回读提示）不超过 `max_catalog_chars`。
- 目录先容纳完整工具名，再按剩余预算安排签名与用途；`priority_tools` 排在最前。预算不足时减少条目并给出剩余数量与一次 `search`/`list` 提示，不再输出重复的残缺名称。`allow_implicit_describe: true` 时才会附上折叠后的描述。
- Native 根使用渐进披露和原文恢复。PTC 保留唯一外层入口 `run_code`，不注册元工具、不改变内部参数或返回值。

工具 `tool_budget` 的动作：

| 动作 | 说明 |
| --- | --- |
| `list` | 分页列出隐藏工具；`offset` 默认 0，`limit` 默认 50、最大 200。每条给出完整名称、参数名和用途；长度限制只裁剪参数与描述，不会二次截断名称。有下一页时提示保留 `limit`，无筛选时省略 `query`。 |
| `search` | 同 `list`，但要求 `query`，在名称、描述和参数名中做不区分大小写的子串匹配，同样保留完整可调用名称。 |
| `show` | 返回某工具的公开 schema，最多 `max_describe_chars` 个字符，并标明当前是否可调用。 |
| `promote` | 按 `name` 或 `names` 临时提升；`scope` 可覆盖默认 `promote_scope`。下次模型步骤生效。 |
| `demote` | 撤销提升。 |
| `status` | 返回已知、隐藏、已提升数量与关键配置。 |

提升作用域：

- `turn`：本轮结束或下一轮开始时失效。
- `next-step`：恰好覆盖提升后的下一个步骤；若本轮在该步骤前结束，也会在本轮结束时失效。
- `session`：直到 Agent 销毁。
- `ttl`：`promote_ttl_minutes` 分钟后失效，并在步骤边界回收。

同时提升数量超过 `max_promoted_tools` 时淘汰最早提升的工具并如实报告。`max_promoted_tools: 0` 表示禁用提升，`promote` 返回失败原因。提升后会在同一次调用中同步应用限制并核对注册表；工具若已不在根中则失败，并恢复原提升集合、顺序与可见性。提供者撤回的工具会在对账时从缓存和提升表中清除；可见性按当前根的声明判断，常驻工具被卸载后不再报告为可调用。

### Native 结果裁剪

只处理同时满足以下条件的结果：`kind: "accept"`、`isError` 不为 true、非 `run_code`、非本插件元工具、非嵌套 PTC 调用（`exec.parent` 不存在）、内容全部为文本块、调用方是 Agent，且属于该 Agent 拥有回读入口的调用。

默认额外跳过：

- `read`。除非在 `result_max_chars_by_tool` 中显式配置 `read`，否则 `read` 的窗口原样保留。
- 参数里已声明 `offset`、`cursor` 或 `page` 的工具，以及 canonical `value` 已带 `nextOffset`、`nextCursor`、`hasMore: true` 或 `truncated: true` 的结果。
- 文本末尾带 spill-policy 完整存储提示的结果，避免破坏运行时的定位信息。

替换文本不超过该工具的上限（`result_max_chars_by_tool` 优先于 `result_max_chars`；值为 `0` 表示禁用该工具）。默认取前 70% 与后 30%；当 canonical `value` 带非零 `exitCode`（或数值 `code`）时，改为前 30%、中段错误摘录 50%、后 20%。错误摘录优先保留最后一条高信号失败（`Permission denied`、`Access denied`、`not found`、`拒绝访问`、`fatal`、`panic`、`traceback`、`error:` 等）并扩展相邻整行；`0 errors`、`no errors`、`0 failed` 等纯统计行不参与竞争，同一行去掉统计片段后仍有真实失败的仍会保留。摘录前的 `[error excerpt at offset N]` 给出恢复该段落的码点偏移，标记同时保留退出码与从 0 开始回读的入口。规范化 `value`、`isError` 与元数据从不改写；`isError: true` 的失败结果不裁剪。

恢复标记形如：

```
[tool_budget: result pruned; original 20000 chars; exitCode 1; snapshot <24位hex>; recover with tool_budget_restore(id="<id>", offset=0). Canonical value unchanged.]
```

快照存储见 `src/store.js`：

- 默认目录 `$DSH_HOME/tool-budget/snapshots`，否则 `%TEMP%/dsh-tool-budget/snapshots`；可用 `storage_dir` 覆盖。
- 写入前按实际序列化字节数预检（同时受 `max_snapshot_bytes` 与 `max_retention_bytes` 约束），按到期时间淘汰最旧的已确认快照；空间不足时抛出错误，插件保持原结果不裁剪，不会给出不可读的快照 ID。同一目录的容量检查、淘汰与提交通过进程内目录锁串行执行，同进程的多个存储实例共享该目录的索引；写入后核对落盘大小。
- 首次写入或清理时建立元数据索引，之后增量维护，并每 64 次写入从目录重新校准一次；正常写入不再逐文件读取元数据。
- 文件名必须匹配 `<24位hex>.json`，且元数据前缀的版本、记录 ID、归属与字段结构有效，才被认作本插件快照。清理会跳过无关 JSON、未知文件、解析失败或结构不符的文件，也不会把它们计入保留容量。
- 读取时校验归属（仅产生快照的 Agent）、过期时间、`sha256`、字节数与字符数。读不到、过期或属于别的 Agent 统一按“未找到”处理。
- 快照是磁盘上的明文 JSON。目录权限按当前用户收紧（0700/0600），但这不构成对同一系统用户的保密边界。

`tool_budget_restore` 的 `offset` 默认 0，`limit` 默认 4000、最大 20000，按 Unicode 码点分页。只有 `pruning_enabled` 为 true 且该 Agent 的恢复工具注册成功后，才会裁剪该 Agent 的结果。

### Native 功能开关

| `disclosure_enabled` | `pruning_enabled` | 结果 |
| --- | --- | --- |
| false | false | 不注册 Native 元工具，不启用披露或裁剪 |
| false | true | 只注册 `tool_budget_restore` 并启用裁剪；不隐藏、不注入目录 |
| true | false | 只启用披露与 `tool_budget`；不注册恢复工具、不裁剪 |
| true | true | 同时启用；恢复工具随披露一同装载 |

`retry_malformed_text` 独立控制异常响应重试。要一并关闭所有功能，设置 `enabled: false`。

## 配置

所有键可省略。未知键、类型错误或越界值会在装载时抛错。完整示例见 `examples/cordis.patch.example.yml`。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `disclosure_enabled` | `true` | 渐进披露 |
| `pruning_enabled` | `true` | 结果裁剪与回读 |
| `mode` | `auto` | `auto` 适配 Native 与 PTC，`native` 跳过 PTC 的 SDK 精简和预览 |
| `compact_ptc_sdk` | `true` | 在 `auto` 下配合披露开关精简 PTC SDK |
| `ptc_preview_chars` | `12000` | 在 `auto` 下配合裁剪开关控制外层文本预览，设为 0 关闭，非零值至少 1024 |
| `retry_malformed_text` | `true` | 对特定损坏或空答复最多重试一步，可能增加一次模型请求 |
| `max_catalog_chars` | `3000` | 整个披露段的上限，含标题、说明、目录与回读提示 |
| `max_catalog_line_params` | `8` | 每行显示的参数个数，`0` 表示只显示参数总数 |
| `max_promoted_tools` | `6` | 同时提升上限；`0` 禁用提升 |
| `promote_scope` | `turn` | `turn` / `next-step` / `session` / `ttl` |
| `allow_implicit_describe` | `false` | 目录行内附折叠描述 |
| `result_max_chars` | `8000` | 默认结果字符上限（Unicode 码点） |
| `result_max_chars_by_tool` | `{pwsh: 6000, bash: 6000}` | 按工具覆盖，合并到默认值之上；`0` 禁用该工具，非零值至少 256 |
| `retention_hours` | `72` | 快照保留时长，最大 87600 |
| `log_stats` | `false` | 只记录数量统计，不含结果内容 |
| `resident_tools` | `pwsh, bash, read, write, edit, apply_patch, glob, grep, ask_user_question` | 始终声明完整 schema |
| `always_full_schema_tools` | `[]` | 同上，单独列出以便配置表达 |
| `priority_tools` | `[]` | 目录中优先排列 |
| `max_describe_chars` | `16000` | `show` 输出上限 |
| `promote_ttl_minutes` | `15` | `ttl` 提升的存活分钟数 |
| `storage_dir` | `null` | 默认快照目录；可指定绝对或相对路径 |
| `max_snapshot_bytes` | `8388608` | 单条快照在磁盘上的最大字节数 |
| `max_retention_bytes` | `67108864` | 快照保留总字节上限 |

## 在 DSH Desktop 安装

插件是独立的 Cordis 包，入口 `index.js`，随包携带 `dsh.bundle.patch`（`cordis.patch.yml`）。不需要改 DSH 安装目录。

### 方式一：插件页添加（推荐）

1. 把 `dsh-tool-budget` 目录放在一个长期保留的位置，例如 `C:\Users\<you>\Desktop\dsh\dsh-tool-budget`。
2. 打开 DSH Desktop 的插件页，选择“添加插件”，选中该目录（或指向它的链接依赖）。
3. 确认 profile 的 `package.json` 已把它加入 `dsh.profile.bundles`，并出现一条对应补丁行（id `tool-budget`，name `@local/dsh-tool-budget`）。
4. 在不运行会话的窗口重载插件或重启 Desktop，再开始新会话。已存在且已经捕获过工具声明的步骤不会追溯改变。

### 方式二：写 profile 配置

在目标 profile（`$DSH_HOME/profiles/<name>`）的 `package.json` 中加入依赖，并把它加入 bundle 列表：

```json
{
  "dependencies": {
    "@local/dsh-tool-budget": "link:C:/Users/<you>/Desktop/dsh/dsh-tool-budget"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@local/dsh-tool-budget"
      ]
    }
  }
}
```

随后在该 profile 目录安装依赖（DSH Desktop 的“添加插件”会完成这一步；手工可用它自带的 `dsh plugin --profile <name> add ...`）。默认配置即可工作。要覆盖配置，在同目录 `cordis.patch.yml` 追加示例文件里的行，或直接改 bundle 行的 `config`。例如仅启用 Native 裁剪，关闭独立的异常响应重试。

```yaml
- id: tool-budget
  name: '@local/dsh-tool-budget'
  config:
    mode: native
    retry_malformed_text: false
    disclosure_enabled: false
    pruning_enabled: true
    storage_dir: C:/Users/<you>/.dsh/tool-budget/snapshots
```

### 回滚

1. 从 profile 的 bundle 列表中移除 `@local/dsh-tool-budget`，删除 `dependencies` 中的 `link:` 行以及 `cordis.patch.yml` 中 id 为 `tool-budget` 的覆盖行。
2. 重载插件或重启 Desktop。插件卸载时会撤销自己安装的限制；之后所有继承工具重新可见。
3. 可删除 `$DSH_HOME/tool-budget/snapshots`（或自定义 `storage_dir`）中的 `<24位hex>.json` 快照。PTC 原文由宿主的 spillStore 管理，保留策略独立于 Native 快照。

不要把本插件加入日常 profile 做试验。先用独立 profile 或下面的隔离 harness 验证。

## 本地验证

前置：Node 24.4+（测试用到 `fs.mkdtempDisposableSync`），以及 Desktop 自带的 0.4.0-rc.1 运行时。以下命令在插件目录执行。

```powershell
node --test                          # 单元与回归测试
node harness/run.mjs                 # Native 根，隔离 headless
node harness/run-ptc.mjs             # PTC 根，隔离 headless
node bench/compare.mjs               # 用仓库内修复前后数据生成 results/benchmarks.md
```

`bench/compare.mjs` 也接受两个结果文件路径作为参数，用于对比其他批次的数据。

`harness/run.mjs` 会：

- 在 `%TEMP%\dsh-tool-budget-home` 创建或复用隔离 `headless` profile，只在其中挂载本插件和测试用 harness 插件；
- 把默认模型指向模拟 provider `synthetic-mock`，不会访问真实模型服务；
- 用 Desktop 可执行文件的 `ELECTRON_RUN_AS_NODE=1` 启动自带 CLI，加载真实的 Agent 循环、Native/PTC 注册表、工具执行流水线和 spill-policy；
- 执行完写 `results/runtime-verification.json`（PTC 为 `runtime-verification-ptc.json`）。

`harness/` 与 `test-utils/` 是测试资产，不是运行时依赖。

### v0.1 系列历史实测

以下存档早于 v0.2.0 的 PTC 预览功能，数据位于 `results/`。当前行为可通过 `npm run verify:ptc` 复测。

- Native 隔离 headless：通过。首个请求声明 10 个工具，系统提示含不超过预算的披露段，目录不重复列出已声明工具；未提升工具直接调用得到错误结果；`next-step` 提升只在紧邻下一步声明；20,000 字符结果被裁到 4,000 字符（测试配置），规范化 `value.summary` 仍为 20,000 字符，回读工具返回完整原文。
- PTC 隔离 headless：通过。请求只声明 `run_code`，没有披露段、`tool_budget`、`tool_budget_restore`，也没有裁剪任何程序调用结果。

### 四组对照（headless + 模拟模型）

环境与口径：DSH 0.4.0-rc.1 自带 headless，`synthetic-mock`，一次 20,000 字符结果后重复调用同一冷门工具。计量为序列化 `messages` + `tools` 的 UTF-16 长度，包含披露组额外的一次提升请求，不包含回读请求，不是计费 token。时间是整进程墙钟（含启动）。

| 组 | 请求（2 次/10 次） | 短窗口字符 修复前 → 后 | 长窗口字符 修复前 → 后 | 大结果可见字符 | 恢复提示 | 注册恢复工具 |
| --- | --- | --- | --- | --- | --- | --- |
| off | 4 / 12 | 171164 → 171164 | 582262 → 582262 | 20000 | 否 | 否 |
| disclosure | 5 / 13 | 186734 → 186444 | 552550 → 552532 | 20000 | 否 | 是 → 否 |
| pruning | 4 / 12 | 135182 → 137850 | 450328 → 458332 | 8000 | 是 | 否 → 是 |
| both | 5 / 13 | 139814 → 142611 | 411790 → 419699 | 8000 | 是 | 是 |

解读：

- `off` 不变。
- `disclosure` 比 v0.1.0 略小，且不再在关闭裁剪时注册恢复工具。
- `pruning` 比 v0.1.0 多出恢复工具的 schema（首次请求约 +667 字符），这是让提示中的恢复入口真实可用的代价；长结果仍从 20000 降到 8000。
- `both` 相对 v0.1.0 增加约 1.9%。主要来自 `tool_budget` 新增的 `query`/`offset`/`limit` 参数（每请求约 +458 字符）和更长的目录说明。相对完全关闭仍节省约 28% 的累计字符。
- `disclosure` 组短窗口反而比 `off` 大，这是多出的一次提升请求造成的；请求次数必须与字符数一起看。
- 本组实验不请求回读，因此回读工具的大段输出不在累计字符内；需要回读的场景由 Native harness 覆盖。

完整数据在 `results/review-results-before.json`、`results/review-results-after.json`、`results/benchmarks.md` 与 `results/runtime-verification*.json`。

## 已知限制与未验证部分

- 只能折叠继承工具；Agent/PTC 自己注册的工具不受限制。
- PTC 仅在宿主提供可回读存储且当步 SDK 有 `read` 时才缩短外层纯文本。
- 被别处限制隐藏的工具无法逐个核对是否仍被提供；目录可能短暂保留“最后观察到的隐藏定义”，提升时会重新验证并失败。
- `tools/post-execute` 之后还有 `finalizeContent`；若其他工具或策略在之后重写内容，本插件无法拦截。
- 失败路径（如取消）可能不经过 `tools/post-execute`，这类结果不裁剪。
- 与 spill-policy、compactor 的交互只做了“完整存储提示不裁剪”的保护；未验证所有组合。
- Desktop 图形界面中的真实会话、真实模型费用、长期运行与并发多会话压力均未验证。本次“Desktop 环境”指使用 Desktop 自带运行时与可执行文件的隔离 headless profile。
- 快照不是加密存储，也不替代凭据保护。

## 0.1.1 修复摘要

1. 快照清理只删除名称、版本、记录 ID、结构与归属都可确认的快照，保留无关 JSON。
2. 披露与裁剪独立装载；只在恢复工具存在且注册成功时裁剪。
3. 默认不裁剪 `read` 和自带分页的工具/结果；显式为 `read` 配置上限才恢复裁剪。
4. 非零退出时保留退出码与中段错误摘录，规范化值与错误状态不变。
5. 写入前按实际落盘字节预检并先腾挪容量，失败时保持原结果；返回 ID 立即可读。
6. 工具卸载后清理失效提升与缓存，不再报告已可调用。
7. 目录预算覆盖整个系统提示段，含标题、说明与回读提示。
8. `tool_budget` 增加 `search`、分页 `list`（`query`/`offset`/`limit`），返回完整名称。
9. `max_promoted_tools: 0` 时拒绝提升。
10. `next-step` 提升跨轮按轮次与步骤回收，本轮结束仍会失效。

## PTC 与异常响应恢复（DSH 0.4.0-rc.1）

- `compact_ptc_sdk: true` 在 auto 模式下随 disclosure_enabled 启用。保留工具说明、参数类型与常规返回类型，省略字段注释，超过 1600 字符的返回类型显示为 unknown。未识别的声明原样保留。同一 Agent 只缓存最近一份完全相同的目录。重复对象类型在说明中共享别名，所有工具仍由宿主注册。
- `ptc_preview_chars: 12000` 在 auto 模式下随 pruning_enabled 启用，设为 0 关闭。仅处理成功的外层 run_code 纯文本。先用官方 spillStore 保存，预览附回读路径。图片、已有回读提示、错误、嵌套调用或存储失败均原样保留。保留期由宿主管理。大于 4800 字的密集搜索结果在能缩短至少 20% 时也可触发预览。连续命中按文件合并，显式分隔的多文件输出共享预算，带行号的代码可附定位提示。行号和符号由本次结果启发式识别。支持以空格、冒号或制表符分隔行号的输出，以及重排行号的多文件和 DSH 的 path 标记。连续的绝对路径清单会提取公共目录，保留文件名、顺序和附带信息。若清单仍超出预算，回退到含绝对路径的预览，避免片段丢失公共目录。
- `retry_malformed_text: true` 独立于 Task Gate 的 observe 设置。仅当正常 stop 没有真实工具调用，且正文出现连续 24 个结束标签加伪参数，或整段为至少 64 个结束标签，或正文以缺少开头的 DSML 调用残片收尾并同时出现 code 和 description 参数时，在提交前重试该步一次。若正常 stop 有正数输出 token、仅含已结束的推理块且未调用工具，也复用同一步的一次重试额度。只看块类型和计数，不读取推理内容。再次损坏或仍无答复时报告错误。正常回答和真实调用不增加请求。此机制在回复结束后判定，不能缩短第一次生成损坏文本的等待。设为 false 关闭，完全关闭插件用 enabled: false。
- 运行 npm run verify:ptc 验证唯一外层入口、长输出预览和中间行回读。
