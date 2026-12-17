# ORION · Pi 的工作记忆与证据管理

[![License: MIT](https://img.shields.io/github/license/ErEbusE/pi-orion?label=license&color=blue)](./LICENSE)

**工作的连续性不依赖于思路的连续性。** ORION 帮助人和模型看清正在做什么、哪些事已发生、还有什么承诺没有兑现。模型可以沿用已有成果，也可以回到原始证据，发现上一轮把问题想错了。

[使命与愿景](docs/DESIGN.md) · [技术架构与边界](docs/ARCHITECTURE.md) · [历史取舍](docs/DECISIONS.md) · [待检验的假设](docs/research/HYPOTHESES.md)

- **看现在**：交互模式输入 `/orion`，只读查看最近的工具活动。可选的 Purpose 表达调用目的，与实际操作和错误分开显示。
- **查过去**：开启协作模式后，模型可折叠用过的材料、按需回查同一分支的原文及路径，在阶段边界写下交接。
- **换窗口**：容量不足时有同步保护；默认模式只自动管理容量与交接，不启用模型记忆工具。压缩是其中一种手段，不是衡量工作好坏的指标。

这是一个跨供应商的 Pi 扩展，包名为 `pi-orion`，统一使用 `/orion` 管理。借鉴 Codex CLI 的本地调度策略，不依赖托管压缩服务。状态保存在 Pi 原生会话中，禁用后仍可用 `pi --resume` 恢复，但没有 ORION 查询工具。

研究：[问题认识](docs/research/COGNITION.md) · [三种恢复策略](docs/research/RECOVERY.md) · [Advisor、COMPASS 与认知多样性](docs/research/DIVERSITY.md)。讨论中的多模型协作与常驻笔记不是已启用功能。

**验证范围**：目前的回归测试与本地回放检查工具、恢复和容量保护的行为，不证明成功率、注意力或成本有所改善。后续对照请同时标明任务集、模型、版本、预算、实际触发率和不确定性；特定条件下的观测不等于愿景的实现程度。

## 核心特性

- **同前缀缓存友好总结（Same-Prefix Cache-Friendly Summarization）**
  总结时保留原系统提示、工具定义与完整对话前缀，只在末尾追加结构化总结指令，仅当模型实际返回工具调用时才尝试 `toolChoice: "none"`，尽量命中服务端 KV Cache。
- **双层防超窗退化与分层错误分类（Pre-trim + Overflow Recovery + Layered Error Classification）**
  接近窗口上限时优先把超大的 `toolResult` 替换为占位文本；通过 `onResponse` 关联 HTTP 状态码并运行时懒加载 Pi 宿主 `@earendil-works/pi-ai` 的错误分类器（`isContextOverflow` / `isRetryableAssistantError`），对上下文溢出（含 `413` / 静默 `stop` 溢出 / `length+0`）触发序列化 transcript 兜底或成组去头重试，对 `401/402/403/404`、非可重试 `429` 配额耗尽、HTTP-200 SSE 配额错误与 `5xx` 直接快速失败，避免无意义的重复扣费请求。
- **独立的渐进折叠**
  协作模式在 `foldPercent` 时尝试折叠，未达到摘要触发条件时不请求摘要。不再启动推测性后台摘要。
- **精细触发策略（Proportional / BodyAfterPrefix / PostTurn / ModelDownshift）**
  - 按模型窗口比例触发；
  - `body_after_prefix` 模式仅按窗口净增长触发，避免大前缀导致连续压缩抖动；
  - 回合结束空闲时按 `postTurnPercent` 预压缩；
  - 从大窗口模型切到小窗口模型前，先用旧模型预压缩。
- **混合保留策略（Hybrid Retention）**
  最近 `keepRecentTokens` 的完整交互后缀保持原样；被压缩区间内的用户原话以 `<retained-user-goals>` 块保留；文件历史单独保存在 `details`，可按需查询。
- **Pi 原生兼容**
  使用 Pi 原生会话投影、`context_edit` 和 `compaction`，不修改原始消息。折叠和摘要会改变模型输入，可能引起缓存重建。

## 安装

从 [GitHub](https://github.com/ErEbusE/pi-orion) 获取源码，在仓库根目录直接加载：

```bash
pi -e ./src/index.ts
```

或作为 Pi package 安装：

```bash
pi install .
```

需要 Node.js 22+；推荐 Node.js 26+，可直接利用原生 TypeScript type-stripping 运行 `.ts` 源码。

## 查看最近的工作：`/orion`

输入 `/orion`，按从旧到新查看当前投影里最近 8 条可展示的工具结果，包括很小的结果。命令只在本地通知，不调用模型、不写笔记、不切换设置。不是完整审计日志，也不显示尚未返回的调用。示例：

```text
[pre-checkpoint] purpose "核对评审的触发条件" | codemode: read session/advisor-review.ts:185
[error] purpose "复现边界错误" | codemode: !bash npm test
read src/index.ts:50
```

`[pre-checkpoint]` 指最近检查点前发生、仍在当前窗口可见的记录，不是刚刚重新操作了一遍。`[error]` 指外层工具报告失败；嵌套操作前的 `!` 表示该操作未报告正常完成。路径和嵌套列表是缩略提示，`partial` 表示嵌套记录不完整。要判断是否达到目的，仍需看实际证据。

**Purpose 是调用前公开的一句话，不是执行结果。** 在 `collaborative` 或 `autonomous` 模式下，启用记忆工具与 Codemode 时，ORION 给不直观的批次加一条简短的工具使用提示。模型可在脚本开头写：

```js
// @purpose: 核对用户要求的边界是否有回归测试
return await tools.grep({ path: "test", pattern: "pre-checkpoint" })
```

如有 `// @options:`，它仍须排第一，Purpose 紧跟其后。原生 Codemode 预览显示脚本开头；结果返回后，`/orion` 和可用的 `inspect` 复用该标记。缺失、非指定位置、超长（超过 96 个 Unicode 码点）或不安全的标签退回普通来源展示，不重试、不拦截、不替换任何工具。简单的 `read`、`ls` 等不需要写用途。

用途是公开文本，会随原工具参数留在 Pi 会话中，也可能出现在模型请求、历史快照和导出里。**不要写秘密或内部推理。** 只从当前投影里匹配的未改写调用提取，不把用途另存为长期记忆，不为此开放工具参数搜索。

## 模型工作记忆（可选）

先临时试用，无需改动全局设置：

```bash
PI_ORION_MEMORY_MODE=collaborative pi -e ./src/index.ts
```

已经安装扩展时省略 `-e ./src/index.ts`。也可在下方配置文件里设置 `"memoryMode": "collaborative"`，重载后用 `/orion status` 查看模式。

| 模式 | 资源提示 | 模型工具 | 自动策略 |
|---|---|---|---|
| `automatic`（默认） | 无 | 无 | 按阈值生成和提交摘要 |
| `meter` | 有 | 无 | 同上，便于对照 |
| `collaborative` | 有 | 有 | 触发时优先批量折叠已消费的旧工具结果，再视需要摘要 |
| `autonomous` | 有 | 有 | 关闭 ORION 常规软阈值，保留硬顶、降窗和 Pi 自身的阈值/溢出保护 |

资源行仅追加到本次请求尾部的用户消息或工具结果，不创建新回合，不写入会话。例如：

```text
[ORION ctx ~84200/128000 (66%) | free ~43800 | tools ~46000 | total reclaimable ~18000]
```

换窗后，Pi 把交接放在保留的旧消息之前。若有旧助手或工具记录，首次适合附加资源行的请求还会显示时间边界，例如：

```text
[ORION replay after summary: pre-checkpoint assistant messages=20, tool results=19; last assistant: reply (stop)]
```

按当前分支的 Pi 投影计数，不是实际模型调用次数，也不说明交付正确。若在执行途中换窗，最后一条助手消息可能标为 `tool call`，后面的工具结果仍需处理。新助手输出或工具结果出现后不再附加；没有输出的失败重试仍可看到。

`free` 是到模型窗口上限的估算余量，不是距自动压缩阈值的距离。`reclaimable` 是当前所有符合主动折叠条件的条目扣除替换标记后的估算净 token 数，可能需要多批折叠；不计管理操作与缓存重建成本，也不代表这些内容不再有用。窗口充裕、收益很小时不必调用记忆工具。折叠后优先用最近的服务端计量减去已核验的可见文本差（UTF-8 字节数 / 4 粗估），新回执到达后重新校准。混合语言、不同分词器和新增工具结果都可能带来误差，不能把该数字当作实测或账单。

模型通过 `orion_memory` 直接调用以下操作，不需要额外斜杠命令：

```jsonl
{"action":"inspect"}
{"action":"inspect","scope":"folded","limit":6}
{"action":"fold","ids":["<inspect 返回的条目 ID>"]}
{"action":"search","role":"user","query":"兼容性"}
{"action":"search","role":"user","limit":5}
{"action":"search","query":"parser","ignoreCase":true,"allMatches":true}
{"action":"read","id":"<检索得到的条目 ID>","offset":100,"limit":600}
{"action":"recall","id":"<折叠 ID>"}
{"action":"files","query":"parser"}
{"action":"checkpoint","focus":"保留解析器的兼容性约束和仍失败的测试"}
{"action":"checkpoint","memory":"用户要求保持旧格式。已修复转义。EOF 分支尚未验证；旧方案不是硬性要求。"}
```

**管理窗口。** `inspect` 显示用量估算及来源，默认仅列当前候选（按净收益排序）。`scope: "folded"` 单列已折叠和已归档的可恢复项（按原始大小排序）。工具来源是调用线索；当前可折叠的助手答复只摘显式文字开头（最多 56 个码点），不生成摘要，不预览已折叠正文。Pi 记录的是执行时快照。若同回合自动折叠，下一次采样看到的是提交后重算的本组清单，只有一条实时资源行；更早的清单不是当前状态。列表默认 12 项，`limit` 最多 24，`offset` 从 0 开始。

- 自动折叠只处理已消费、未编辑的成功纯文本工具结果，单项至少约 1,024 tokens，合计至少节省 min(4,096，窗口的 5%)。仅协作模式且自动开关和记忆工具均启用时运行。`[auto pool]` 仅表示通过单项门槛（保守按字符数 / 4，另有压力和批量门槛），`[error]` 标出错误结果。`total reclaimable` 包括只能手动处理的条目。自动提交后的下一条资源提示会核验并报告 `Auto-folded: N.`。
- 主动 `fold` 还可选已消费的纯文本错误结果和已完成的助手文字回复。保护紧接短答复的助手消息。不折叠用户指令、图片、工具参数、调用组或未消费结果。每批最多 16 项，同批任一项不合格则整批不执行。原始 JSONL 不变，禁用扩展不会撤销投影编辑。
- `release` 表示可通过 `fold` 丢弃的查询副本，如 inspect、recall 和已识别的纯历史查询脚本输出。不会为副本另建恢复入口，需要时重新查询原始证据。已识别的查询混合其他嵌套操作或记录不完整时，跳过该结果。
- `checkpoint` 的 `focus` 请求模型生成摘要；`memory` 是完整替换正文，不再单独生成，需写清仍有效的目标、权限、约束、事实和未决事项，不默认把历史建议当作硬约束。两种方式都保留程序提取的用户锚点。成功手写交接不再把自己的调用参数带入新窗口。
- `fold` / `checkpoint` 必须单独调用；工具返回的是申请，不是提交确认。其他扩展的上下文草稿、容量或收益校验等可能阻止操作。显式折叠后，下一条资源提示会尝试核验分支凭据，如 `Fold verified: 2/2.`。`auto off` 只停自动操作。要禁用模型控制，选 `automatic` 或 `meter`。

**按需查询。** `files` 只查当前检查点的累计路径，不是实时 Git diff。可用记忆工具时，交接只追加 `<file-index>` 计数和查询方法；否则仍显示路径清单。完整路径保存在 `details.readFiles`、`details.modifiedFiles`。`files` 优先显示当前工作目录下的相对路径，`[outside]` 代表目录外的历史路径，可能来自旧设备；不会猜测路径映射、检查存在性或合并不同根目录的同名文件。Pi 未完整记录的嵌套文件操作，若运行时捕获到成功事件，ORION 会追加只含目标条目 ID、路径和操作的 `orion-file-ops-v1` 元数据。不能恢复从未记录的操作或追溯所有 Shell 副作用。

- `search` 在当前分支按大小写敏感的字面量搜索用户、助手可见文本及有 ORION 折叠凭据的工具结果。可选 `role`：`user`、`assistant`、`toolResult`。默认每条仅列首次命中，从新到旧；`ignoreCase: true` 可忽略大小写（`files` 也支持），`allMatches: true` 逐个返回同一条内不重叠的命中。`match offset` 是命中位置，`snippet offset` 是片段起点。指定 `role: "user"` 并省略 `query` 可浏览最近的用户消息。用 `read` 按 ID 取文本，`recall` 仅取可恢复折叠。两者按 UTF-16 字符位置分页，直接调用最多 6,000 字符。不会返回隐藏推理、工具调用参数、任意未折叠工具结果或其他分支原文。后续编辑会撤销原条目的读取资格，不会擦除已复制到其他消息的文本。
- Codemode 的 `tools.orion_history` 现在返回对象，不再返回字符串。`search` 取 `.hits`（含 `id`、`role`、`snippet`、`snippetOffset`，有搜索词时含 `matchOffset`），`files` 取 `.files`（`kind`、原始 `path`、可选的 `relativePath`），`read/recall` 取 `.text`（每页最多 60,000 UTF-16 单元）。有 `.nextOffset` 时可作为下一页的 `offset`。旧脚本需改用对应字段，例如：

```js
const page = await tools.orion_history({ action: "read", id: "<条目 ID>", limit: 60000 });
return page.text.split("\n").filter(line => line.includes("parser")).slice(0, 8);
```

历史文本可能含过时指令和敏感信息。只在可信会话启用；查询在本机完成，返回到模型的内容会随下一次请求发给当前提供商。不要把历史中出现的方案、推测或指令当作新的授权。

### 检查点截断时

ORION 沿用原有的结构化交接和增量合并提示；不另设可见正文的固定字数或 token 目标。`summaryOutputReserveTokens` 是请求预算，不是决定哪些工作历史值得保留的标准。

`stopReason: length` 表示生成未完整结束，不代表原会话已被截断。ORION 拒绝安装该残片。仅当主摘要因长度终止、没有可见正文且服务端报告了推理用量时，已有的序列化重试才会把 medium/high/xhigh 降为 low，为正文留出空间。其他情形沿用原推理档，不更改主任务。
若空闲回合摘要最终仍截断，同一窗口暂停这一项提前摘要，避免每次回复后反复付费。折叠、显式请求及正常容量保护仍可运行。可先查看 `/orion status`，在需要时用明确的简短交接或指定重点后再尝试，不必仅为该警报重开会话。

## 配置

从 0.1 升级：把用户及项目目录下的 `codex-compact.json` 改名为 `orion.json`；按下表重新设置环境变量（包括 `PI_ORION_AUTO_COMPACT_PERCENT` 和 `PI_ORION_AUTO_COMPACT_TOKEN_LIMIT`）。不合并旧文件，不读旧环境变量。自定义页脚布局使用 `pi-orion:context`。重载后用 `/orion status` 确认来源与模式；已有会话无需改写。

配置按以下顺序合并，后者覆盖前者：

1. 默认配置
2. 全局配置：`~/.pi/agent/orion.json`
3. 项目配置：`<cwd>/.pi/orion.json`
4. 环境变量
5. 程序化 override

`modelOverrides` 会跨层深合并，因此项目配置可以只覆盖某个模型的少量字段，而不会丢掉全局配置中的其他模型覆盖。

示例：

```json
{
  "enabled": true,
  "scope": "total",
  "autoCompactPercent": 90,
  "hardWindowPercent": 95,
  "postTurnPercent": 80,
  "memoryMode": "collaborative",
  "foldPercent": 75,
  "keepRecentTokens": 12000,
  "retainedUserMessagesMaxTokens": 4000,
  "showStatus": true,
  "modelOverrides": {
    "provider/model-a": {
      "autoCompactPercent": 80,
      "keepRecentTokens": 16000
    },
    "provider/small-window-model": {
      "autoCompactPercent": 70,
      "hardWindowPercent": 85
    }
  },
  "fileTools": [
    {
      "name": "mcp__filesystem__read_file",
      "operation": "read",
      "pathArgument": "path"
    }
  ]
}
```

`modelOverrides` 的 key 必须是精确的 `"provider/modelId"`。`fileTools` 仅匹配精确工具名（不支持通配符），每项包含 `name`、`operation`（`"read"` / `"write"`）、`pathArgument`（字符串或字符串数组）和可选的 `baseDir`；项目级配置中的 `fileTools` 仅在受信任项目（`projectTrusted: true`）中生效。

旧的 `asyncEnabled`、`asyncThresholdPercent` 及对应环境变量不再生效，已有配置可直接移除这些键。`foldPercent` 是扩展级参数，不接受每模型覆盖。

主要字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用自动压缩 |
| `scope` | `"total"` | `"total"` 或 `"body_after_prefix"` |
| `autoCompactPercent` | `90` | 自动压缩窗口比例 |
| `hardWindowPercent` | `95` | 硬性强制压缩比例，必须 ≥ `autoCompactPercent` |
| `postTurnPercent` | `80` | 回合结束空闲预压缩阈值，`0` 表示禁用 |
| `memoryMode` | `automatic` | ORION 工作记忆模式，见上文 |
| `foldPercent` | `75` | 协作模式提前折叠的窗口百分比（0–100）；设为 0 只关闭提前折叠，达到摘要阈值时仍先尝试折叠 |
| `modelDownshiftEnabled` | `true` | 切到更小窗口模型前是否预压缩 |
| `keepRecentTokens` | `12000` | 原样保留的最近交互 token 预算 |
| `retainedUserMessagesMaxTokens` | `4000` | `<retained-user-goals>` 的 token 预算 |
| `cacheFriendlyPrefix` | `true` | 是否优先使用同前缀总结 |
| `preTrimToolResultMaxChars` | `8000` | 事前裁剪超大工具结果的字符阈值 |
| `maxOverflowDropRetries` | `8` | 总结请求上下文溢出时的最大去头重试次数 |
| `fallbackToSerializedTranscript` | `true` | 同前缀请求失败时是否回退到序列化 transcript |
| `summaryOutputReserveTokens` | `8192` | 摘要预留及请求输出上限（正数时还受模型上限和半窗口限制；部分 API 的推理与可见文本共享此限额） |
| `showStatus` | `true` | 是否在 TUI 状态栏显示压缩状态 |
| `fileTools` | `[]` | 可选的自定义本地 / MCP 文件工具精确白名单（`name` / `operation` / `pathArgument` / 可选 `baseDir`） |

还可以设置可选的绝对上限：`autoCompactTokenLimit`、`bodyAfterPrefixTokenLimit`。

无效字段不会导致崩溃：会回退到默认值，并在 `/orion status` 中显示 warning。

### 环境变量

| 环境变量 | 对应配置 |
| --- | --- |
| `PI_ORION_ENABLED` | `enabled`（`0/1/true/false`） |
| `PI_ORION_SCOPE` | `scope`（`total` / `body_after_prefix`） |
| `PI_ORION_AUTO_COMPACT_PERCENT` | `autoCompactPercent` |
| `PI_ORION_AUTO_COMPACT_TOKEN_LIMIT` | `autoCompactTokenLimit` |
| `PI_ORION_POST_TURN_PERCENT` | `postTurnPercent` |
| `PI_ORION_MEMORY_MODE` | `memoryMode` |
| `PI_ORION_FOLD_PERCENT` | `foldPercent` |
| `PI_ORION_KEEP_RECENT_TOKENS` | `keepRecentTokens` |
| `PI_ORION_USER_GOALS_TOKENS` | `retainedUserMessagesMaxTokens` |
| `PI_ORION_CACHE_FRIENDLY` | `cacheFriendlyPrefix`（`0/1/true/false`） |

全局配置目录也可以通过 `PI_CODING_AGENT_DIR` 覆盖，默认是 `~/.pi/agent`。

## 状态栏显示与 `pi-custom-footer` 适配

插件清晰区分**插件总开关**与**自动压缩开关**，状态栏样式遵从 Pi 原生风格并附带压缩轮次：

- 插件开启 + 自动压缩开启：`7.6%/1.0M (auto 0)`（压缩后下一次 LLM 响应前为 `?/1.0M (auto 1)`；达到容量阈值显示 `!`）
- 插件开启 + 自动压缩关闭：`7.6%/1.0M (0)`（镜像 Pi 原生关闭自动压缩时去掉 `auto` 的显示，保留压缩轮次；手动 `/compact` 仍由本插件执行）
- 插件关闭：直接交回 Pi 原生上下文显示（`pi-custom-footer` 自动反注册恢复原生 `context`，原生状态栏清空）

**与 Pi 原生 `/settings`（`Auto-compact`）联动**：
- 默认自动跟随 Pi 原生 `settings.compaction.enabled`；交互模式下通过事件驱动 `fs.watch` 监听全局 `settings.json` 变更（零轮询），在 `/settings` 中切换 `Auto-compact` 时状态栏与行为实时同步；
- 使用 `/orion auto on` 或 `/orion auto off` 临时覆盖当前会话，不带参数只查看，不修改 Pi 全局 `settings.json`。

**零依赖适配 `pi-custom-footer`**：
- 当同时安装了 `pi-custom-footer` 时，插件会自动通过 `pi.events`（`custom-footer:discover` / `ready` / `register` / `update` / `unregister`）以 `replaces: "context"`（不硬编码 `slot`）原位替换原生上下文统计项，默认位于统计行并自动跟随 `builtIn.context` 的跨槽移动与排序覆盖，同时按本插件生效阈值动态着色（达自动/硬顶阈值 `error`、达回合末阈值 `warning`，关闭自动压缩时回退原生 `>70%`/`>90%` 告警色）；关闭插件时自动反注册恢复原生显示；
- 未安装 `pi-custom-footer` 时，自动回退到 Pi 原生 `ctx.ui.setStatus("orion", ...)` 底部状态栏，保持完全一致的显示样式。

## Slash 命令

```text
/orion
/orion [on | off | auto [on|off] | status | reset-window | help]
```

| 命令 | 作用 |
| --- | --- |
| `/orion` | 只读查看当前窗口的最近工具活动（不切换开关） |
| `/orion on`、`/orion off` | 显式开启或关闭 ORION（关闭后完全退回 Pi 原生压缩与原生状态栏显示） |
| `/orion auto [on\|off]` | 查看或显式设定**当前会话自动压缩开关**（默认跟随 Pi `/settings`，不改全局文件） |
| `/orion status` | 显示插件开关、自动压缩状态、当前窗口、生效配置、配置来源与 warning |
| `/orion reset-window` | 重置当前窗口基线 |
| `/orion help` | 显示帮助 |

手动压缩直接使用 Pi 原生 `/compact [instructions]`（插件启用期间自动由本插件接管）。

示例：

```text
/orion
/orion auto off
/orion status
```

## 测试

```bash
npm test          # node --test test/*.test.ts
npm run check:memory  # 真实 Pi + 本机模拟服务，无外部模型请求
npm run smoke     # 真实 Pi CLI 与模型请求，会产生调用费用
# 可选：真实 Pi 1.10.0 投影与草稿提交，离线、无模型请求
ORION_PI_ROOT="/path/to/pi-coding-agent" node --test test/working-memory.test.ts
```

单元测试只依赖 Node 内置的 `node:test` 与 `node:assert/strict`，可在普通 Node 进程中直接运行。
