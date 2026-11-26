# pi-codex-compact

一个 **provider-agnostic** 的 Pi 自动上下文压缩扩展（Pi Extension Package），借鉴 OpenAI Codex CLI 的本地压缩调度策略，但**完全不依赖 OpenAI 的 hosted compaction service**。

它把 Codex 的执行引擎思路（cache-friendly 同前缀总结、上下文溢出重试、异步预压缩）与 Pi 原生的 `CompactionEntry` 机制结合起来：禁用扩展后，`pi --resume` 仍然可以 100% 原生恢复会话。

## 核心特性

- **同前缀缓存友好总结（Same-Prefix Cache-Friendly Summarization）**
  总结时保留原系统提示、工具定义与完整对话前缀，只在末尾追加结构化总结指令，并设置 `toolChoice: "none"`，尽量命中服务端 KV Cache。
- **双层防超窗退化（Pre-trim + Overflow Drop Retries）**
  接近窗口上限时优先把超大的 `toolResult` 替换为占位文本；若总结请求仍然上下文溢出，则从头部成组删除最旧历史（确保 `assistant(toolCall)` 与对应 `toolResult` 成对移除）后重试。必要时回退到序列化文本 transcript 总结。
- **异步预压缩 + Live Suffix 原子安装（Speculative Async Compaction）**
  超过异步阈值后在后台生成摘要，前台零阻塞；安装时校验分支与模型一致性，并把 `firstKeptEntryId` 对齐到 live suffix 起点，保证并发期间新增的回复和工具结果不丢失。
- **精细触发策略（Proportional / BodyAfterPrefix / PostTurn / ModelDownshift）**
  - 按模型窗口比例触发；
  - `body_after_prefix` 模式仅按窗口净增长触发，避免大前缀导致连续压缩抖动；
  - 回合结束空闲时按 `postTurnPercent` 预压缩；
  - 从大窗口模型切到小窗口模型前，先用旧模型预压缩。
- **混合保留策略（Hybrid Retention）**
  最近 `keepRecentTokens` 的完整交互后缀保持原样；被压缩区间内的用户原话以 `<retained-user-goals>` 块保留；同时累积追踪 `<read-files>` 与 `<modified-files>`。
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
  }
}
```

`modelOverrides` 的 key 必须是精确的 `"provider/modelId"`。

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

启用 `showStatus`（默认 `true`）时，插件统一使用紧凑格式展示上下文占比、窗口长度、自动压缩状态与压缩轮次：

- 正常：`7.6%/1.0M (auto 0)`
- 刚压缩后（下一次 LLM 响应前，对齐 Pi 原生行为）：`?/1.0M (auto 1)`
- 关闭自动压缩：`7.6%/1.0M (off 0)`
- 瞬态标记（括号内）：后台异步压缩中 `⟳`、后台摘要就绪 `✓`、达到压缩阈值 `!`（如 `77.2%/1.0M (auto 1 ⟳)`、`91.2%/200k (auto 1 !)`）

**零依赖适配 `pi-custom-footer`**：
- 当同时安装了 `pi-custom-footer` 时，插件会自动通过 `pi.events`（`custom-footer:discover` / `ready` / `register` / `update` / `unregister`）以 `replaces: "context"`（不硬编码 `slot`）原位替换原生上下文统计项，默认位于统计行并自动跟随 `builtIn.context` 的跨槽移动与排序覆盖，同时按本插件生效阈值动态着色（达自动/硬顶阈值 `error`、达异步/回合末阈值 `warning`，关闭自动压缩时回退原生 `>70%`/`>90%` 告警色）；
- 未安装 `pi-custom-footer` 时，自动回退到 Pi 原生 `ctx.ui.setStatus("codex-compact", ...)` 底部状态栏，保持完全一致的显示样式。

## Slash 命令

```text
/codex-compact [status|now|toggle|on|off|config|reset-window|help]
```

| 子命令 | 作用 |
| --- | --- |
| `status` | 显示当前窗口、token 使用量、触发阈值、异步状态与配置 warning |
| `now [instructions]` | 立即执行一次压缩，可追加自定义总结指令 |
| `toggle` | 切换自动压缩开关 |
| `on` / `off` | 启用 / 禁用自动压缩 |
| `config` | 显示当前生效配置与来源信息 |
| `reset-window` | 重置当前窗口基线 |
| `help` | 显示帮助 |

示例：

```text
/codex-compact status
/codex-compact now focus on API changes and failing tests
/codex-compact off
```

## 测试

```bash
npm test          # node --test test/*.test.ts
npm run smoke     # 在真实 pi -e ./src/index.ts 进程中验证扩展加载
```

单元测试只依赖 Node 内置的 `node:test` 与 `node:assert/strict`，可在普通 Node 进程中直接运行。
