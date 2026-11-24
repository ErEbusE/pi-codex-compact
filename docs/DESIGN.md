# pi-codex-compact 技术设计文档

## 1. 目标与定位

构建一个**完全不依赖 OpenAI 专有压缩服务、全 Provider 通用**的 Pi 自动上下文压缩插件（Pi Extension Package）。
它融合 **OpenAI Codex CLI（本地/通用部分）的执行引擎与调度策略** 与 **Pi 原生的结构化摘要与近端连续性**：

1. **缓存友好同前缀总结（取自 Codex Local）**：直接发送原样系统提示 + 工具定义 + 对话前缀，末尾追加结构化总结指令与 `toolChoice: "none"`，保留 `sessionId` 与 prompt cache 配置，最大化命中服务端 KV Cache。
2. **双层防超窗退化（取自 Codex）**：
   - **事前裁剪**：估算超过模型上下文窗口时，从尾部优先将超大 `toolResult` 替换为占位文本，尽量保住前半段缓存前缀。
   - **事后成组去头重试**：若总结请求仍遇上下文溢出错误，从头部成组移除最旧历史（确保 `assistant(toolCall)` 与对应 `toolResult` 成对移除，防止 400 协议错误）后重试。
   - **序列化文本兜底**：若某 Provider 拒绝同前缀或 `toolChoice: "none"`，自动回退为 Pi 风格的扁平化文本 transcript 总结。
3. **精细触发与窗口状态机（取自 Codex）**：
   - 比例上限 `min(autoCompactTokenLimit, floor(contextWindow * autoCompactPercent / 100))`（默认 90%），避免 1M 窗口模型直到 98.4% 才压缩。
   - `BodyAfterPrefix` 模式：记录窗口首次服务端 `prefillBaselineTokens`，仅按本窗口净增长触发，避免大前缀导致的连续压缩抖动（thrashing）；同时由 `hardWindowPercent`（默认 95%）硬顶兜底。
   - `PostTurn` 空闲预压缩：回合结束无后续工具调用且超过 `postTurnPercent`（默认 80%）时趁空闲压好。
   - `ModelDownshift` 切模型前预压缩：从大窗口模型切到小窗口模型且当前上下文超新模型阈值时，先用旧模型压一次。
4. **后台异步预压缩 + Live Suffix 原子安装（取自 Codex Async Compaction）**：
   - 超过 `asyncThresholdPercent`（默认 75%）且未到硬顶时，后台单飞任务拷贝历史快照异步生成摘要，前台零阻塞。
   - 完成后在下次 `turn_end` / `agent_before_settle` 边界校验快照一致性（仍在同一分支、期间未发生新 compaction、模型未降级），通过 Pi 的 `BoundaryResult` 原子写入 `CompactionEntryDraft`，并将 `firstKeptEntryId` 对齐到 live suffix 起点，确保并发期间新产生的回复与工具结果 100% 不丢失。
5. **混合保留策略 + 100% Pi 原生兼容（融合 Pi + Codex）**：
   - 通过 `firstKeptEntryId` 保留最近 `keepRecentTokens`（默认 12k）的完整交互后缀（含 assistant / toolCall / toolResult），防止 mid-turn 压缩后失忆；
   - 从被压缩区间按 `retainedUserMessagesMaxTokens`（默认 4k）倒序提取历史用户原话锚点，以 `<retained-user-goals>` 块嵌入 `CompactionEntry.summary`；
   - 累积确定性追踪 `<read-files>` 与 `<modified-files>`；
   - **不在 `context` 钩子篡改消息列表**：零额外 Prompt Cache 失效、状态栏 Token 估算准确、禁用插件后 `pi --resume` 100% 原生可用。

---

## 2. 模块架构与职责

| 模块 | 职责 | 依赖规则 |
|---|---|---|
| `src/types.ts` | 全部共享结构化类型定义（单一事实源） | 零依赖，纯 TypeScript 类型 |
| `src/config.ts` | 默认配置、全局/项目配置文件读取（`~/.pi/agent/codex-compact.json`、`.pi/codex-compact.json`）、环境变量覆盖、per-model 覆盖解析与校验 | 仅依赖 `node:fs`、`node:os`、`node:path`、`./types.ts` |
| `src/token-window.ts` | 窗口状态机（`WindowState`）、基线更新、窗口推进、Token 估算辅助、`evaluateCompactionTrigger()` 触发决策器 | 仅依赖 `./types.ts` |
| `src/history-retention.ts` | 合法切点查找（绝不切在 `toolResult`）、混合保留规划（`buildHybridRetentionPlan`）、历史用户原话锚点提取与预算截断、文件操作确定性累积追踪、最终摘要格式化（附带 `<retained-user-goals>` / `<read-files>` / `<modified-files>`） | 仅依赖 `./types.ts` |
| `src/summarizer.ts` | 缓存友好同前缀请求构造、`convertAgentToLlmMessages`、事前大工具输出裁剪、上下文溢出错误识别、成组去头重试、增量更新 Prompt、防截断检查、序列化文本兜底降级 | 仅依赖 `./types.ts` |
| `src/async-compactor.ts` | 后台单飞异步压缩管理器：启动条件防重、AbortController 生命周期、分支/版本一致性校验、live suffix 起点计算（`resolveAsyncInstall`）、取消清理 | 仅依赖 `./types.ts` |
| `src/ui-status.ts` | TUI 状态栏渲染格式化、通知封装、`/codex-compact` 命令处理器（`status` / `now` / `toggle` / `config` / `reset-window`） | 仅依赖 `./types.ts` |
| `src/index.ts` | Pi Extension 入口：绑定所有生命周期钩子（`session_start`, `model_select`, `before_agent_start`, `session_before_compact`, `session_compact`, `turn_end`, `agent_before_settle`, `session_shutdown`），并桥接 Pi 运行时 API | 可使用 `import type` 引用 `@earendil-works/pi-coding-agent`；将运行时操作通过适配器注入核心模块 |

---

## 3. Pi 生命周期事件编排（`src/index.ts`）

1. **`session_start`**：
   - 加载合并配置（`loadConfig(ctx.cwd)`）；
   - 从 `ctx.sessionManager.getBranch()` 扫描自定义的 `codex-compact-window` custom entries 和已有 `compaction` entries，恢复 `WindowState`；
   - 初始化 `lastModel`（若当前 `ctx.model` 存在）；
   - 取消任何遗留的后台异步压缩任务；更新状态栏。
2. **`model_select`**：
   - 记录 `previousModel = event.previousModel`，若新模型窗口小于旧模型窗口且当前上下文超过新模型阈值，标记 `pendingDownshiftModel = event.previousModel`，并立即取消已过期模型对应的异步压缩任务；
   - 若 `ctx.isIdle()`，可提示用户即将于下次发送前执行 ModelDownshift 压缩（或在 `before_agent_start` / `session_before_compact` 中透明执行，避免在 UI 切模型瞬间阻塞）。
3. **`before_agent_start`**：
   - 若存在 `pendingDownshiftModel` 且仍超新模型阈值，或者当前存在可立即安装的后台异步候选且状态有效，提醒或标记在 `session_before_compact` / `turn_end` 安装；
   - 若 `pendingDownshiftModel` 触发压缩，利用 `ctx.compact()` 或标记 `preferredCompactionModel = pendingDownshiftModel` 交由 `session_before_compact` 使用旧模型执行压缩！
4. **`session_before_compact`**（覆盖手动 `/compact`、Pi 自动 `threshold`、`overflow` 恢复）：
   - 当 `config.enabled` 为 `true` 时接管：
   - 若已有有效且匹配当前分支的后台异步候选（且非用户带 `customInstructions` 的手动压缩），**零延迟直接复用候选结果返回**；
   - 否则取消后台任务，使用 `buildHybridRetentionPlan()` + `summarizeWithCacheFriendlyPrefix()` 生成摘要，返回 `{ compaction: { summary, firstKeptEntryId, tokensBefore, usage, details } }`；
   - 若发生不可恢复错误（且非取消），记录警告并返回 `undefined` 以允许 Pi 内置默认压缩兜底，绝不弄坏会话。
5. **`session_compact`**：
   - 推进 `WindowState`（`windowNumber + 1`、清空 `prefillBaselineTokens`、记录 `lastCompactionLeafId`）；
   - 通过 `pi.appendEntry("codex-compact-window", ...)` 持久化窗口状态；
   - 取消任何旧的后台异步任务，刷新状态栏。
6. **`turn_end`**（支持返回 `BoundaryResult`）：
   - 若 `event.outcome !== "completed"`：跳过自动压缩（保留错误/中断交给 Pi 现有恢复机制）。
   - 用 `event.message` 的有效 `usage` 更新 `WindowState.prefillBaselineTokens`（首次服务端观测锁定）。
   - 先检查是否有**已完成的后台异步压缩候选**：
     - 若有且 `resolveAsyncInstall()` 校验通过 → 直接通过 `return { entries: [...event.entries, compactionDraft] }` 原子落盘！
   - 否则计算当前活跃 token，调用 `evaluateCompactionTrigger()`：
     - `sync_compact`（mid-turn 达到比例/BodyAfterPrefix/硬顶）→ 同步调用 `buildHybridRetentionPlan` + `summarize`，通过 `BoundaryResult` 原子写入 `CompactionEntryDraft`；
     - `start_async`（超过异步阈值且未达同步阈值）→ 启动后台单飞异步压缩任务，立即返回不阻塞当前 turn。
7. **`agent_before_settle`**（回合彻底结束前的最终可操作边界）：
   - 仅当 `event.outcome === "completed"` 且无排队消息时：
   - 若后台异步压缩已完成且有效 → 原子安装；
   - 若达到 `post_turn_compact` 阈值（如 80%）→ 趁空闲同步（或等待正在进行的后台压缩完成）并原子写入 `CompactionEntryDraft`；
   - 若达到 `start_async` → 也可触发后台预压以便下一轮直接命中。
8. **`session_shutdown`**：
   - 中止所有进行中的后台 `AbortController`，清理定时器与状态。

---

## 4. 硬性编码约束（Node 26 + Pi 运行时兼容）

1. **严格 TypeScript + Node 26 原生可执行（Type-Stripping 兼容）**：
   - 所有相对路径导入必须带 `.ts` 扩展名；
   - 纯类型导入必须使用 `import type { ... }`；
   - **禁止**使用 TypeScript `enum`、`namespace`、构造函数参数属性（如 `constructor(private x: number)`）等非擦除语法；请使用 string union / `as const` 对象与显式字段声明。
2. **宿主隔离原则**：
   - `src/config.ts`、`src/token-window.ts`、`src/history-retention.ts`、`src/summarizer.ts`、`src/async-compactor.ts`、`src/ui-status.ts` 禁止任何对 `@earendil-works/*` 的运行时 import；
   - 仅 `src/index.ts` 可 `import type`（及可选动态/安全桥接）Pi 类型，且 `src/index.ts` 必须导出一个可被单测直接注入 mock `pi` 的工厂函数（如 `export function createCodexCompactExtension(deps?)` 和 `export default createCodexCompactExtension()`）。
3. **测试标准**：
   - 使用 Node 内置 `node:test` 与 `node:assert/strict`；
   - `npm test`（即 `node --test test/*.test.ts`）必须 100% 通过且耗时 < 3 秒；
   - `npm run smoke` 必须能在真实 `pi -e ./src/index.ts` 进程下加载无报错。
