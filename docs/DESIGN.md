# pi-codex-compact（ORION）技术设计文档

> - **Project**: `pi-codex-compact`（codename: **ORION**）
> - **Status**: Active（活架构与契约规范）
> - **Synced-Baseline**: `d3ee973`（2026-12-12，Pi v1.10.0 兼容性核验通过）
> - **Target-Runtime**: Pi v1.10.0 / Node `>=22`（原生 Type-Stripping，当前验证环境 Node 26）
> - **SSOT-Pointers**: 类型契约见 `src/types.ts`；默认配置见 `src/config.ts`；用户配置与命令说明见 `README.md`
> - **Owner**: Main Session（Architect / Integrator）

---

## 1. 目标与核心不变量（Invariants）

构建一个**完全不依赖 OpenAI 专有压缩服务、全 Provider 通用**的 Pi 自动上下文压缩插件（Pi Extension Package）。
它融合 **OpenAI Codex CLI（本地/通用部分）的执行引擎与调度策略** 与 **Pi 原生的结构化摘要与近端连续性**，长期维护以下架构不变量：

1. **缓存友好同前缀总结（Cache-Friendly Same-Prefix Summarization）**
   - 直接复用原会话的系统前缀、工具定义与对话前缀，仅在末尾追加结构化总结指令，并保留 `sessionId`，`cacheRetention` 留空（`undefined`）以沿用宿主与 Provider 的默认缓存策略，最大化命中服务端 KV Cache。
   - **保留 Pi 1.6.x 系统前缀**：`convertAgentMessagesToLlm(..., { preserveSystemMessages: true })` 原样保留前置与对话中的 `role: "system"`（含 `sections` / `toolsAdded`）；存在前置 system 消息时不再重复传顶层 `systemPrompt` / `tools`（若前置 system 缺失 `toolsAdded` 且传入了工具列表，则补充到前置 system 上）。
   - **按需施加 `toolChoice: "none"`**：首次同前缀请求**不传 `toolChoice`**，以保持 `toolConfig` / `tool_choice` 与常规回合字节级一致（避免 Gemini / Bedrock / Anthropic 因切换 `toolChoice` 导致缓存失效）；仅当模型忽略提示实际返回 `stopReason === "toolUse"` 且存在已声明工具时，才追加 `toolChoice: "none"` 重试一次。
   - **Pi v1.6.1 协议对齐**：`bashExecution`（含 `fullOutputError` 截断提示）、`custom`、`branchSummary`、`compactionSummary` 的 LLM 转换格式与 Pi v1.6.1 `convertToLlm` 保持一致，避免前缀分叉。
2. **分层防超窗退化（Pre-Trim + Overflow Recovery + Serialized Fallback）**
   - **事前尾部裁剪（`preTrimLargeToolResults`）**：计入系统消息（含 `sections` / `toolsAdded`）、工具定义、总结指令与 `summaryOutputReserveTokens` 开销；超出预算时从最新到最旧优先将超大 `toolResult` 替换为占位文本（绝不用更长占位文本替换短结果），尽量保住前半段缓存前缀。
   - **交接内容与输出预算分离**：首次交接使用原有结构；更新时将原检查点与新进展、决策依据、验证结果合并，移除已经失效的信息。既不按固定正文长度筛选事实，也不以“下一步是否用到”代替跨阶段约束。当前窗口的用户锚点有预算限制，不能替代前一份摘要中的有效历史。
   - **生成截断与输入超窗分开处理**：拒绝安装 `length` 残片；仅主摘要截断且无可见文本、返回了正数推理 token 时，在既有备用请求把 medium/high/xhigh 降至 low，不增加请求。最终截断警报包含可用的输出、推理用量和可见字符数（推理可能是输出的子集，不能相加），不回显残片。同一会话、模型和窗口暂停已失败的空闲提前摘要，不禁用折叠、手动、常规容量、降窗或硬顶触发。正常停止和结构完整无法证明语义保真，必须用冻结状态续做实验验证。
   - **超窗恢复优先级**：
     - 当 `fallbackToSerializedTranscript: true`（默认）时，若同前缀请求遇到上下文溢出（或被 Provider 拒绝 / 返回截断或空摘要），直接切到覆盖完整 `messagesToSummarize` 的 `serialized_fallback`，避免静默丢弃最早历史；
     - 当 `fallbackToSerializedTranscript: false` 时，遇到上下文溢出才触发最多 `maxOverflowDropRetries` 次**成组去头重试（`dropOldestMessageGroup`）**——保留前置 `system` 消息，成对移除 `assistant(toolCall)` 与对应 `toolResult`，并确保剩余对话以 `role: "user"` 开头，防止 400 协议错误。
   - **分层错误分类与快速失败（Layered Error Classification）**：通过 `streamSimple` 的 `onResponse` 关联 HTTP 状态码，并在 `src/index.ts` 运行时懒加载宿主根入口 `@earendil-works/pi-ai` 的 `isContextOverflow` / `isRetryableAssistantError`（单测与离线环境自动回退到本地收紧规则）。上下文溢出（含 `413`、`length+0` 与静默 `stop` 溢出）按上述策略恢复；`401/402/403/404`、非可重试 `429` 配额耗尽、HTTP-200 SSE 配额错误与 `5xx` 直接快速失败，不再触发无意义的 `serialized_fallback`。
   - **中止不降级**：收到 `AbortSignal` 中止或 `stopReason === "aborted"` 时立即抛出 AbortError，绝不触发回退调用。
3. **精细触发与窗口状态机（Proportional / BodyAfterPrefix / PostTurn / ModelDownshift）**
   - 比例上限 `min(autoCompactTokenLimit, floor(contextWindow * autoCompactPercent / 100))`，避免大窗口模型过晚压缩。
   - `body_after_prefix` 模式：锁定窗口首次服务端 `prefillBaselineTokens`，按本窗口净增长触发，避免大前缀导致连续压缩抖动（thrashing）；同时由 `hardWindowPercent` 硬顶兜底。
   - `PostTurn` 空闲预压缩：回合完成且无后续排队工作、且达到 `postTurnPercent` 时趁空闲压好。
   - `ModelDownshift` 降窗预压缩：从大窗口模型切到小窗口模型且当前上下文超过新模型阈值时，**用旧模型生成摘要，同时按新模型的保留预算（`retentionModel`）规划保留后缀**。
4. **后台异步预压缩 + Live Suffix 原子安装（Speculative Async Compaction）**
   - 达到 `asyncThresholdPercent` 且未到同步阈值时，后台单飞任务拷贝当前分支快照异步生成摘要，前台零阻塞；重复快照去重，新快照自动取消旧任务。
   - 安装前由 `resolveAsyncInstall()` 严格校验一致性：同一分支（`snapshotLeafId` 仍在分支且前置条目未被篡改）、期间无新 compaction、无作用于快照前缀的 `context_edit`、模型未变化；同时由 `sessionEpoch` 防止 `session_start` / `session_tree` / `session_compact` / `session_shutdown` 发生在等待中途导致脏写入。
   - 若计划为 retain-none 且并发期间产生了 live suffix，`firstKeptEntryId` 自动对齐到 live suffix 的合法起点（若开头是 `toolResult` 则回溯至对应 `assistant(toolCall)`，孤儿 `toolResult` 则判定候选失效），保证并发期间的新回复与工具结果 100% 不丢失。
5. **混合保留策略 + 100% Pi 原生兼容（Hybrid Retention）**
   - 合法切点校验（`isValidCutPointMessage`）：绝不切在 `toolResult`、`system`、`compactionSummary` 或 `error` / `aborted` / 空内容 / 纯 `thinking` 的 `assistant` 消息上。
   - 通过 `firstKeptEntryId` 原样保留最近 `keepRecentTokens` 的完整交互后缀；从被压缩区间按 `retainedUserMessagesMaxTokens` 倒序提取历史用户原话锚点（过滤低信号确认/继续语并去重，最终按时间顺序输出），以 `<retained-user-goals>` 嵌入摘要。
   - **最后一轮纯文本回复有界兜底（`<last-assistant-response>`）**：当最后一条不含 `toolCall`、非 `error`/`aborted` 的最终 `assistant` 回复落入被压缩区（例如单条超 `keepRecentTokens`、降窗收紧，或唯一保留条目被巨型 `thinking`（`>= 4000` tokens 且大于正文）主导而主动转入兜底），且 `keptEntries` 中无更新的 `assistant` 消息、非 `mid_turn` 且 `keepRecentTokens > 0` 时，程序确定性剥离 `thinking`、按阶段与目标窗口比例上限（常规 `min(3000, 10% window)`、`overflow` `min(1500, 5% window)`，并与 `<retained-user-goals>` 共享小窗锚点总预算）做 35%/65% 头尾截断，转义同名标签并附“仅供历史参考、非新指令”标注后写入摘要尾部；连续压缩时先让总结模型吸收旧块事实，再由 `formatCompactionSummary` 剥离模型可能回显的旧块，防止滚雪球。
   - 确定性累积追踪 `<read-files>`（仅真实读文件工具，不含目录/搜索工具）与 `<modified-files>`：结合运行时嵌套调用事件（`tool_execution_start` / `tool_result` / `tool_execution_end`，补齐 Pi 1.9 `NestedCallRecorder` 的 8 KiB / 32 KiB 截断盲区并过滤失败/取消/未完成调用）与持久化 `nestedCalls`（已移除静态源码正则兜底），支持 opt-in 精确名 `fileTools` 白名单；执行与 `details` 统一按 canonical 绝对路径存储去重（拒绝非本地 URI、支持 `file://`、保留合法文件名空格），摘要输出层将 `cwd` 内路径缩短为相对路径并仅输出一行 `Relative paths below are relative to <cwd>` 基准说明（重压时自动剥离模型回显块保持幂等）。
   - 已存在于投影中的前一份摘要不再重复拼入指令。程序生成用户锚点，模型回显的独立同名块不能替换当前锚点。短回复若紧跟问题，带上有限的提问摘录，不推断同意范围。
6. **工作记忆与提交边界**
   - 默认 `automatic`，另有 `meter`、`collaborative`、`autonomous`，启用范围见 README。使用宿主投影，旧宿主缺少投影方法时才使用本地实现。资源行只改当前请求末尾，可能影响尾部缓存，不写入历史。资源行给出总量、占比、剩余窗口、工具量和可折叠净量。净量与显式折叠共用资格检查和标记成本，不拼接历史正文。显式折叠后的确认只计算本分支实际存在且仍有效的折叠凭据，不把申请当作成功。
   - 仅 `inspect` 为当页结果提取来源，按净收益排序，附助手回复间隔。由投影内的工具调用 ID 关联结果；Codemode 使用宿主记录的嵌套调用。仅展示有限路径后缀、已知命令类别和嵌套调用状态，不复制脚本、命令参数、搜索词或输出，不为标签另发模型请求。
   - `orion_memory` 仅供模型直接调用。读操作分页；写请求跟随成功的工具结果进入边界，不维护跨回合待执行标志。折叠仅替换旧的已消费纯文本工具结果，紧接一条 `orion-fold-v1` 自定义记录。回查要求同分支、标记和记录匹配、无其他编辑；无需额外内容存储。自动批处理最多 16 项，单项至少 1024 估算 token，合计净节约至少 min(4096, 5% 窗口)。
   - 所有 ORION 检查点均以当前投影校验切点、未消费工具组、系统前缀、摘要及实时后缀。估计结果须小于压缩前且低于 min(硬顶, 95% 窗口)，并非精确 tokenizer 保证。通常保留预算最多占目标窗口 40%，未消费工具组优先，可超出该预算。无效结果不安装；溢出恢复必要时仍可交给 Pi。
   - `body_after_prefix` 的异步、回合末与常规触发都看净增长，硬顶始终看总量；恢复时重放当前窗口首次有效服务端输入计量。

> 具体配置字段默认值与环境变量映射以 `src/config.ts` 和 `README.md` 为准，本文档不重复维护数值快照。

---

## 2. 模块架构与依赖边界

| 模块 | 职责与核心导出 | 允许依赖 |
| --- | --- | --- |
| `src/types.ts` | 全部共享结构化类型契约（单一事实源） | 零依赖（纯 TypeScript 类型） |
| `src/config.ts` | 默认配置、全局/项目配置读取与校验、环境变量覆盖、`modelOverrides` 深合并与每模型解析（`DEFAULT_CODEX_COMPACT_CONFIG`、`validateConfig`、`loadCodexCompactConfig`、`resolveModelCompactConfig`） | `node:fs`、`node:os`、`node:path`、`./types.ts` |
| `src/token-window.ts` | 窗口状态机（`WindowState`）、基线记录、窗口推进、Token 估算与触发决策（`WINDOW_STATE_CUSTOM_TYPE`、`restoreWindowStateFromEntries`、`estimateActiveContextTokens`、`recordServerUsageBaseline`、`advanceWindowState`、`computeContextWindowStatus`、`evaluateCompactionTrigger`） | 仅 `./types.ts` |
| `src/working-memory.ts` | 请求资源提示、模型工具、分支内折叠凭据与分页回查 | `token-window`、`observation-label` 与类型 |
| `src/observation-label.ts` | 从当前投影提取直接与嵌套工具的简短来源 | 类型 |
| `src/commit-policy.ts` | 待消费工具组保护、后缀与提交预算 | `token-window` 与类型 |
| `src/history-retention.ts` | 简易会话投影（含 `context_edit` / compaction `systemMessage` / `custom_message` / `branch_summary`）、合法切点查找、混合保留规划（含巨型 `thinking` 分流与最后纯文本回复有界兜底）、用户原话锚点提取、文件操作累积追踪（canonical 绝对路径去重 + 摘要相对路径格式化 + opt-in `fileTools`）、最终摘要格式化与块幂等净化（`buildSimpleProjection`、`isValidCutPointMessage`、`extractFileOpsFromToolInvocation`、`extractFileOperations`、`formatTrackedPathForDisplay`、`extractRetainedUserGoals`、`extractRetainedLastAssistantResponse`、`buildHybridRetentionPlan`、`stripStandaloneBlockTag`、`formatCompactionSummary`） | `node:path`、`node:url`、`./token-window.ts`、`./types.ts` |
| `src/summarizer.ts` | 缓存友好同前缀请求构造、Pi 兼容消息转换、事前大工具输出裁剪、分层上下文溢出与回退资格分类（HTTP 状态码关联 + 上游分类器委托 + 本地收紧回退）、成组去头重试、增量更新 Prompt、截断/空响应/toolUse 校验、序列化文本兜底（`convertAgentMessagesToLlm`、`preTrimLargeToolResults`、`dropOldestMessageGroup`、`serializeMessagesForFallback`、`extractCorrelatedHttpStatus`、`classifyContextOverflow`、`classifyFallbackEligibility`、`isContextOverflowErrorMessage`、`summarizeForCompaction`） | 仅 `./types.ts` |
| `src/async-compactor.ts` | 后台单飞异步压缩生命周期、`AbortController` 管理、去重/取代/等待、分支与 live suffix 一致性校验（`AsyncCompactor`、`resolveAsyncInstall`） | 仅 `./types.ts` |
| `src/ui-status.ts` | TUI 状态栏格式化（插件开+自动开 `7.6%/1.0M (auto 0)`、插件开+自动关 `7.6%/1.0M (0)`、插件关返回 `undefined` 交还原生，以及阈值着色 `resolveStatusBarColor`）、`pi-custom-footer` 事件常量、详细报告格式化、`/codex-compact` 参数解析与补全（无参切换插件开关 + `auto [on|off]` / `status` / `reset-window` / `help`） | 仅 `./types.ts` |
| `src/index.ts` | Pi Extension 入口与适配器层：导出工厂 `createCodexCompactExtension(deps?)` 与默认实例，绑定 Pi 事件与可选工作记忆工具（含运行时嵌套调用文件追踪 `tool_execution_start` / `tool_result` / `tool_execution_end`）、`/codex-compact` 命令（含 Tab 补全）、Pi 原生 `Auto-compact` 设置联动（`pi.getSettings()` + 事件驱动 `fs.watch` 绕行监听 `settings.json`）与可选 `pi-custom-footer` 零依赖事件桥接（插件关闭时自动 `unregister` 交还原生显示），通过 `onResponse` 关联 HTTP 状态并运行时懒加载根入口 `@earendil-works/pi-ai` 分类器，桥接 `ctx.modelRegistry.streamSimple` 与会话条目持久化 | `node:fs`、`node:os`、`node:path` 及内部 `./*.ts`（零静态 `@earendil-works/*` 导入；仅运行时 `import("@earendil-works/pi-ai")` 懒加载兜底） |

**依赖方向约束**：`types.ts` 位于最底层；`config` / `token-window` / `summarizer` / `async-compactor` / `ui-status` 互不循环依赖；`history-retention` 单向复用 `token-window` 的估算函数；`index.ts` 作为唯一装配层汇总所有核心模块。

---

## 3. Pi 生命周期事件编排（`src/index.ts`）

`src/index.ts` 通过单调递增的 `sessionEpoch`（防止跨分支/重载脏写入）和 `activeCompactionToken`（防止同会话并发重入）协调以下生命周期钩子（另订阅 `tool_execution_start` / `tool_result` / `tool_execution_end` 维护有界运行时嵌套调用文件操作缓存，并在 `session_start` / `session_tree` / `session_shutdown` 时清理或按分支剪枝）：

1. **`session_start`**
   - 递增 `sessionEpoch`，调用 `loadCodexCompactConfig({ cwd, override })` 加载合并配置并记录 sources/warnings；
   - 取消残留后台任务、清空降窗与活动压缩状态，调用 `restoreWindowStateFromEntries()` 从当前分支恢复 `WindowState`；
   - 存在配置 warning 时提示用户，刷新状态栏，并通过 `pi.events` 发现/注册可选的 `pi-custom-footer` 页脚替换项（`replaces: "context"`、不显式固定 `slot` 以跟随 `context` 生效插槽与排序，按本插件生效阈值动态同步 `color`）。
2. **`session_tree`**（分支切换 / 会话树导航）
   - 递增 `sessionEpoch`，立即取消进行中或就绪的后台任务、清空 `pendingDownshiftModel`；
   - 基于新分支条目重建 `WindowState` 并刷新状态栏。
3. **`model_select`**
   - 取消旧模型对应的后台异步任务，更新 `windowState.lastModel`；
   - 若触发 `model_downshift`：记录 `pendingDownshiftModel = previousModel`；若 `ctx.isIdle()` 为真且 `ctx.compact` 可用，立即标记 `downshiftCompactionPending = true` 并调用 `ctx.compact()`（失败回调会复位标记，避免误影响后续手动压缩）；否则延迟到后续钩子执行。
4. **`before_agent_start`**
   - 若存在 `pendingDownshiftModel` 且插件启用，重新评估 `pre_turn` 触发条件：仍需降窗压缩则提示用户即将用旧模型压缩，不再超限则自动清除 `pendingDownshiftModel`；刷新状态栏。
5. **`session_before_compact`**（接管手动 `/compact`、Pi 自动阈值与 `overflow` 恢复）
   - 若无 `customInstructions` 且非降窗待压状态，先检查已就绪的异步候选：分支、窗口与预算校验均通过才复用；
   - 否则取消后台任务，按需选择旧模型（降窗场景下同时以 `currentModel` 作为 `retentionModel`），受 `activeCompactionToken` 保护执行 `buildHybridRetentionPlan()` + `summarizeForCompaction()` + `formatCompactionSummary()`；
   - 遇中止返回 `{ cancel: true }`；遇不可恢复错误记录警告并返回 `undefined`，交由 Pi 内置默认压缩兜底，绝不破坏会话。
6. **`session_compact`**
   - 递增 `sessionEpoch`，调用 `advanceWindowState()` 推进窗口号并清空基线，清空降窗与异步状态；
   - 通过 `pi.appendEntry("codex-compact-window", windowState)` 持久化窗口状态并刷新状态栏。
7. **`turn_end` / `agent_before_settle`**（共用 `handleBoundary`）
   - 优先读取 `event.context.contextEntries`。如上游已有非元数据草稿，推迟到持久 ID 可用后再评估，避免丢失新增内容或恢复已删除内容。
   - 成功回合先锁定基线、读取显式请求，再决定是否要准备、折叠或提交。协作模式优先尝试低成本折叠；自主模式只响应显式操作、硬顶或降窗。模型可提交完整交接文本（`model_checkpoint`）或指定摘要重点。
   - 就绪不等于提交。只有需要提交时才核验候选；空闲边界可等待在途任务最多 15 秒，等待后必须重新求值。同步和异步走同一摘要构建函数。提交通过时联合提议 `compaction` 和窗口草稿，最终以宿主提交为准。
8. **`context_with_system`**：非默认模式给请求末尾的用户消息或工具结果附加单行用量；不触碰系统补丁，不创建额外对话回合。
9. **`session_shutdown`**
   - 递增 `sessionEpoch`，中止所有进行中的后台 `AbortController`，注销 `pi-custom-footer` 注册项并清理监听状态。

---

## 4. 硬性编码与测试约束

1. **Node `>=22` 原生 TypeScript（Type-Stripping）兼容**
   - 相对路径导入必须带 `.ts` 扩展名；
   - 纯类型导入必须使用 `import type { ... }`（`tsconfig.json` 启用 `verbatimModuleSyntax: true`）；
   - **禁止**使用 `enum`、`namespace`、构造函数参数属性（`constructor(private x: number)`）等非擦除语法；统一使用 string union / `as const` 与显式字段声明。
2. **宿主隔离与可测性**
   - `src/` 下全部核心模块禁止运行时导入 `@earendil-works/*`；当前 `src/index.ts` 亦完全基于 `src/types.ts` 结构化类型运行，确保所有单测与集成测试可在纯 Node 进程下直接执行；
   - `src/index.ts` 必须保持可依赖注入的工厂签名 `createCodexCompactExtension(deps?)`，以便模拟 `pi` / `ctx` / `summarize` / `now`。
3. **验证门禁**
   - 单元测试使用 Node 内置 `node:test` + `node:assert/strict`，`npm test`（`node --test test/*.test.ts`）必须 100% 通过且保持秒级完成；
   - 端到端冒烟 `npm run smoke`（`scripts/smoke-test.mjs`）验证真实 `pi -e ./src/index.ts` 干净加载与真实 post-turn 压缩 JSONL 持久化（含 `compaction`、`codex-compact-window` 与 `<retained-user-goals>`）。

---

## 5. 扩展点约定（Extension Points）

面向后续迭代，新增能力应遵循以下稳定扩展路径，避免破坏现有不变量：

| 扩展场景 | 规范改动路径 |
| --- | --- |
| 新增配置项或每模型覆盖 | 1) `src/types.ts` 扩展 `CodexCompactConfig` / `ModelCompactOverride` → 2) `src/config.ts` 补充默认值、校验与环境变量映射 → 3) 补齐 `test/config.test.ts` → 4) 同步 `README.md`（若改变核心行为再同步本文档） |
| 新增触发阶段或触发策略 | 1) `src/types.ts` 扩展 `TriggerPhase` / `TriggerAction` → 2) `src/token-window.ts` 在 `evaluateCompactionTrigger()` 中明确优先级 → 3) `src/index.ts` 编排调用并遵守 `sessionEpoch` 与 `activeCompactionToken` 守卫 |
| 新增消息角色或对齐新 Pi 协议 | 1) `src/types.ts` 补齐结构化字段 → 2) 同步更新 `src/history-retention.ts`（投影/切点）、`src/token-window.ts`（估算）与 `src/summarizer.ts`（`convertAgentMessagesToLlm` / 序列化）→ 3) 增加 Pi 协议对齐单测 |
| 新增文件/目标过滤规则 | 在 `src/history-retention.ts` 增量维护工具白名单与低信号短语表，确保不引入误报或遗漏 `codemode` 嵌套调用 |
| 新增 Slash 子命令或状态字段 | 1) `src/ui-status.ts` 扩展 `CodexCompactSubcommand`、解析与帮助文本 → 2) `src/index.ts` 接入处理分支 → 3) 同步 `README.md` 与本文档第 2 节 |

---

## 6. 关键设计决策日志（Decision Log）

> 仅记录“推翻初始设计或影响核心不变量”的架构决策，避免后人重复踩坑。正文始终描述**现行设计**，被废弃方案只在此保留一行原因。

| 日期 | 基线提交 | 决策与取舍 |
| --- | --- | --- |
| 2026-12-12 | 工作区 | ORION 工作记忆：先提供可恢复折叠，再按需建检查点。模型控制可选，宿主保留分支与容量校验。准备与提交分离，避免提前安装。 |
| 2026-11-25 | `6e339d8` | **多模型评审强化**：超窗且 `fallbackToSerializedTranscript: true` 时优先切换覆盖全量区间的序列化兜底而非先丢弃最早历史；新增 `session_tree` 钩子与 `sessionEpoch` / `activeCompactionToken` 竞态守卫；降窗压缩改用旧模型总结 + 新模型保留预算；异步安装增加 `context_edit` 脏前缀检测与 `toolResult` 回溯；修复 `__proto__` 配置污染。 |
| 2026-11-25 | `008a678` | **保留 Pi 1.6 系统前缀**：`convertAgentMessagesToLlm` 新增 `preserveSystemMessages` 选项，原样透传前置与对话中 `role: "system"`（含 `sections` / `toolsAdded`），避免破坏 Prompt Cache 前缀；增强 `codemode` 文件提取与 `isValidCutPointMessage` 过滤。 |
| 2026-11-25 | `ba0b2b9` | **初始同前缀请求省略 `toolChoice`**：废弃“首请求强制 `toolChoice: "none"`”的初始设计，因 Gemini / Bedrock / Anthropic 变更 `toolChoice` 会导致 KV Cache 失效；改为仅在模型误返回 `stopReason: "toolUse"` 时才带 `toolChoice: "none"` 重试一次。同时收窄 `READ_TOOL_NAMES` 并扩充低信号用户消息过滤表。 |
| 2026-11-27 | `ec55143` | **Pi v1.6.1 协议对齐**：对齐 `bashExecution` 文本格式、`fullOutputError` 截断提示、`branchSummary` / `compactionSummary` 包装结构及 `request_too_large` 边界正则，保持同前缀消息与宿主字节级一致。 |
| 2026-12-03 | `6f42c1e` | **最后一轮纯文本回复有界兜底（零侵入投影层）**：放弃在 `context` 钩子或 `context_edit` 动态改写历史条目 `thinking` 及复杂的 `isSplitTurn` 回溯配对（避免 Prompt Cache 击穿与会话树污染）；改为在 `history-retention.ts` 实现单源双通道兜底——单条超预算、降窗收紧或唯一保留条目被巨型 `thinking` 主导时，剥离 `thinking` 并将纯文本头尾截断写入摘要尾部 `<last-assistant-response>` 块（按阶段限额、转义防注入、连续压缩吸收后剥离旧块），同时修复 `isValidCutPointMessage` 误放行纯 `thinking` 消息。 |
| 2026-12-03 | `8742d8d+` | **拆分插件开关与自动压缩开关 + 精简 Slash 命令**：无参 `/codex-compact` 切换插件总开关（关闭即退回 Pi 原生压缩并反注册/清空状态栏）；自动压缩开关默认单向跟随 Pi `/settings`（通过事件驱动 `fs.watch` 绕行监听 `settings.json` 实时刷新状态栏，未来若 Pi 开放 `settings_change` 钩子再迁移），并支持 `/codex-compact auto [on|off]` 做会话级临时覆盖（不反向改写 Pi 全局配置；关闭自动时仍接管手动 `/compact` 并拦截原生 `threshold` 自动触发）。移除冗余子命令 `now` / `config` / `toggle` / `on` / `off`，新增 `getArgumentCompletions` 补全。 |
| 2026-12-11 | `HEAD` | **Pi v1.9.0 对齐与三项架构强化**：1) 废弃纯正则错误分类，改为 `onResponse` HTTP 状态关联 + 懒加载宿主根入口 `@earendil-works/pi-ai` 分类器 + 本地收紧回退，对 401/402/403/404、配额耗尽 429/SSE 与 5xx 直接快速失败；2) 移除不可靠的 `codemode` 源码正则兜底，改由运行时 `tool_execution_start`/`tool_result`/`tool_execution_end` 补齐 Pi 1.9 `NestedCallRecorder` 8 KiB/32 KiB 截断盲区并过滤失败调用，同时新增受信任项目门控的 opt-in 精确名 `fileTools` 白名单；3) 路径追踪解耦为“canonical 绝对路径存储去重（拒绝非本地 URI、支持 `file://`）+ 摘要输出层 `cwd` 相对路径展示与单行基准目录说明”，重压时自动剥离回显块保证幂等。 |

---

## 7. 文档可持续更新机制

1. **职责边界（防膨胀、防重复）**
   - 本文档只记录**架构不变量、模块依赖边界、生命周期编排、编码约束、扩展点与关键决策**；
   - 不抄写完整配置表、环境变量表或实时测试数量——这些分别以 `src/config.ts` / `README.md` / `npm test` 为单一事实源。
2. **事件驱动同步触发器（满足任一条即须同步本文档）**
   - 新增/删除/重命名 `src/` 模块或调整模块间依赖；
   - 增删 Pi 生命周期钩子、Slash 子命令或持久化 custom entry 类型；
   - 修改核心不变量（缓存前缀策略、超窗恢复优先级、异步安装校验、保留/切点规则）；
   - 升级目标 Pi 宿主版本或 Node / Type-Stripping 约束；
   - 推翻既有设计或做出重要架构取舍（更新正文并向第 6 节追加一行 Decision Log）。
   - *不触发更新*：纯内部重构、单测补齐、不影响契约与不变量的局部 bugfix。
3. **防漂移增量巡检**
   - 每次同步必须更新顶部 `Synced-Baseline`（当前提交短 hash 与日期）；
   - 巡检文档漂移时运行：
     ```bash
     git log <Synced-Baseline>..HEAD --oneline -- src/ package.json tsconfig.json
     ```
   - 在版本发布前或每轮多模型 Code Review 归档前，由主会话执行一次漂移巡检并完成收口。
