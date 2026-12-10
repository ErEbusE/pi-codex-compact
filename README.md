# pi-codex-compact

[![License: MIT](https://img.shields.io/github/license/ErEbusE/pi-codex-compact?label=license&color=blue)](./LICENSE)

一个 **provider-agnostic** 的 Pi 自动上下文压缩扩展（Pi Extension Package），借鉴 OpenAI Codex CLI 的本地压缩调度策略，但**完全不依赖 OpenAI 的 hosted compaction service**。

它把 Codex 的执行引擎思路（cache-friendly 同前缀总结、上下文溢出重试、异步预压缩）与 Pi 原生的 `CompactionEntry` 机制结合起来：禁用扩展后，`pi --resume` 仍然可以 100% 原生恢复会话。

## 核心特性

- **同前缀缓存友好总结（Same-Prefix Cache-Friendly Summarization）**
  总结时保留原系统提示、工具定义与完整对话前缀，只在末尾追加结构化总结指令，并设置 `toolChoice: "none"`，尽量命中服务端 KV Cache。
- **双层防超窗退化与分层错误分类（Pre-trim + Overflow Recovery + Layered Error Classification）**
  接近窗口上限时优先把超大的 `toolResult` 替换为占位文本；通过 `onResponse` 关联 HTTP 状态码并运行时懒加载 Pi 宿主 `@earendil-works/pi-ai` 的错误分类器（`isContextOverflow` / `isRetryableAssistantError`），对上下文溢出（含 `413` / 静默 `stop` 溢出 / `length+0`）触发序列化 transcript 兜底或成组去头重试，对 `401/402/403/404`、非可重试 `429` 配额耗尽、HTTP-200 SSE 配额错误与 `5xx` 直接快速失败，避免无意义的重复扣费请求。
- **异步预压缩 + Live Suffix 原子安装（Speculative Async Compaction）**
  超过异步阈值后在后台生成摘要，前台零阻塞；安装时校验分支与模型一致性，并把 `firstKeptEntryId` 对齐到 live suffix 起点，保证并发期间新增的回复和工具结果不丢失。
- **精细触发策略（Proportional / BodyAfterPrefix / PostTurn / ModelDownshift）**
  - 按模型窗口比例触发；
  - `body_after_prefix` 模式仅按窗口净增长触发，避免大前缀导致连续压缩抖动；
  - 回合结束空闲时按 `postTurnPercent` 预压缩；
  - 从大窗口模型切到小窗口模型前，先用旧模型预压缩。
- **混合保留策略（Hybrid Retention）**
  最近 `keepRecentTokens` 的完整交互后缀保持原样；被压缩区间内的用户原话以 `<retained-user-goals>` 块保留；同时通过运行时嵌套调用事件（`tool_execution_start` / `tool_result` / `tool_execution_end`）与持久化的 `nestedCalls` 确定性累积追踪 `<read-files>` 与 `<modified-files>`（内部存储 canonical 绝对路径去重，摘要输出时对 `cwd` 内文件展示相对路径并附单行基准目录说明，并支持通过 `fileTools` 显式接入自定义本地 / MCP 文件工具）。
- **Pi 原生兼容**
  不在 `context` 钩子中篡改消息列表，避免额外的 Prompt Cache 失效，也让状态栏的 token 估算保持准确。

## 安装

在仓库根目录直接加载：

```bash
pi -e ./src/index.ts
```

或作为 Pi package 安装：

```bash
pi install .
```

需要 Node.js 22+；推荐 Node.js 26+，可直接利用原生 TypeScript type-stripping 运行 `.ts` 源码。

## 配置

配置按以下顺序合并，后者覆盖前者：

1. 默认配置
2. 全局配置：`~/.pi/agent/codex-compact.json`
3. 项目配置：`<cwd>/.pi/codex-compact.json`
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
  "asyncEnabled": true,
  "asyncThresholdPercent": 75,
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

主要字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用自动压缩 |
| `scope` | `"total"` | `"total"` 或 `"body_after_prefix"` |
| `autoCompactPercent` | `90` | 自动压缩窗口比例 |
| `hardWindowPercent` | `95` | 硬性强制压缩比例，必须 ≥ `autoCompactPercent` |
| `postTurnPercent` | `80` | 回合结束空闲预压缩阈值，`0` 表示禁用 |
| `asyncEnabled` | `true` | 是否启用后台异步预压缩 |
| `asyncThresholdPercent` | `75` | 启动后台预压缩的窗口比例 |
| `modelDownshiftEnabled` | `true` | 切到更小窗口模型前是否预压缩 |
| `keepRecentTokens` | `12000` | 原样保留的最近交互 token 预算 |
| `retainedUserMessagesMaxTokens` | `4000` | `<retained-user-goals>` 的 token 预算 |
| `cacheFriendlyPrefix` | `true` | 是否优先使用同前缀总结 |
| `preTrimToolResultMaxChars` | `8000` | 事前裁剪超大工具结果的字符阈值 |
| `maxOverflowDropRetries` | `8` | 总结请求上下文溢出时的最大去头重试次数 |
| `fallbackToSerializedTranscript` | `true` | 同前缀请求失败时是否回退到序列化 transcript |
| `summaryOutputReserveTokens` | `8192` | 为摘要输出预留的 token |
| `showStatus` | `true` | 是否在 TUI 状态栏显示压缩状态 |
| `fileTools` | `[]` | 可选的自定义本地 / MCP 文件工具精确白名单（`name` / `operation` / `pathArgument` / 可选 `baseDir`） |

还可以设置可选的绝对上限：`autoCompactTokenLimit`、`bodyAfterPrefixTokenLimit`。

无效字段不会导致崩溃：会回退到默认值，并在 `/codex-compact status` / `config` 中显示 warning。

### 环境变量

| 环境变量 | 对应配置 |
| --- | --- |
| `PI_CODEX_COMPACT_ENABLED` | `enabled`（`0/1/true/false`） |
| `PI_CODEX_COMPACT_SCOPE` | `scope`（`total` / `body_after_prefix`） |
| `PI_CODEX_COMPACT_PERCENT` | `autoCompactPercent` |
| `PI_CODEX_COMPACT_TOKEN_LIMIT` | `autoCompactTokenLimit` |
| `PI_CODEX_COMPACT_POST_TURN_PERCENT` | `postTurnPercent` |
| `PI_CODEX_COMPACT_ASYNC` | `asyncEnabled`（`0/1/true/false`） |
| `PI_CODEX_COMPACT_ASYNC_PERCENT` | `asyncThresholdPercent` |
| `PI_CODEX_COMPACT_KEEP_RECENT_TOKENS` | `keepRecentTokens` |
| `PI_CODEX_COMPACT_USER_GOALS_TOKENS` | `retainedUserMessagesMaxTokens` |
| `PI_CODEX_COMPACT_CACHE_FRIENDLY` | `cacheFriendlyPrefix`（`0/1/true/false`） |

全局配置目录也可以通过 `PI_CODING_AGENT_DIR` 覆盖，默认是 `~/.pi/agent`。

## 状态栏显示与 `pi-custom-footer` 适配

插件清晰区分**插件总开关**与**自动压缩开关**，状态栏样式遵从 Pi 原生风格并附带压缩轮次：

- 插件开启 + 自动压缩开启：`7.6%/1.0M (auto 0)`（压缩后下一次 LLM 响应前为 `?/1.0M (auto 1)`；括号内附瞬态标记：异步中 `⟳`、就绪 `✓`、达阈值 `!`）
- 插件开启 + 自动压缩关闭：`7.6%/1.0M (0)`（镜像 Pi 原生关闭自动压缩时去掉 `auto` 的显示，保留压缩轮次；手动 `/compact` 仍由本插件执行）
- 插件关闭：直接交回 Pi 原生上下文显示（`pi-custom-footer` 自动反注册恢复原生 `context`，原生状态栏清空）

**与 Pi 原生 `/settings`（`Auto-compact`）联动**：
- 默认自动跟随 Pi 原生 `settings.compaction.enabled`；交互模式下通过事件驱动 `fs.watch` 监听全局 `settings.json` 变更（零轮询），在 `/settings` 中切换 `Auto-compact` 时状态栏与行为实时同步；
- 使用 `/codex-compact auto [on|off]` 可仅对当前会话临时覆盖，不修改 Pi 全局 `settings.json`。

**零依赖适配 `pi-custom-footer`**：
- 当同时安装了 `pi-custom-footer` 时，插件会自动通过 `pi.events`（`custom-footer:discover` / `ready` / `register` / `update` / `unregister`）以 `replaces: "context"`（不硬编码 `slot`）原位替换原生上下文统计项，默认位于统计行并自动跟随 `builtIn.context` 的跨槽移动与排序覆盖，同时按本插件生效阈值动态着色（达自动/硬顶阈值 `error`、达异步/回合末阈值 `warning`，关闭自动压缩时回退原生 `>70%`/`>90%` 告警色）；关闭插件时自动反注册恢复原生显示；
- 未安装 `pi-custom-footer` 时，自动回退到 Pi 原生 `ctx.ui.setStatus("codex-compact", ...)` 底部状态栏，保持完全一致的显示样式。

## Slash 命令

```text
/codex-compact [auto [on|off] | status | reset-window | help]
```

| 命令 | 作用 |
| --- | --- |
| `/codex-compact` | 切换**插件总开关**（关闭后完全退回 Pi 原生压缩与原生状态栏显示） |
| `/codex-compact auto [on\|off]` | 切换或显式设定**当前会话自动压缩开关**（默认跟随 Pi `/settings`，不改全局文件） |
| `/codex-compact status` | 显示插件开关、自动压缩状态、当前窗口、生效配置、配置来源与 warning |
| `/codex-compact reset-window` | 重置当前窗口基线 |
| `/codex-compact help` | 显示帮助 |

手动压缩直接使用 Pi 原生 `/compact [instructions]`（插件启用期间自动由本插件接管）。

示例：

```text
/codex-compact
/codex-compact auto off
/codex-compact status
```

## 测试

```bash
npm test          # node --test test/*.test.ts
npm run smoke     # 在真实 pi -e ./src/index.ts 进程中验证扩展加载
```

单元测试只依赖 Node 内置的 `node:test` 与 `node:assert/strict`，可在普通 Node 进程中直接运行。
