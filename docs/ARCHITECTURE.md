# ORION 现行架构与工程边界

> **Synced-Baseline**: `659fdfa`（2026-12-17） · **Target-Runtime**: Pi v1.10.0 / Node `>=22`（原生 Type-Stripping，当前验证环境 Node 26）
>
> [使命与愿景](DESIGN.md)解释为什么做；本文记录当前实现必须满足的契约。[历史取舍](DECISIONS.md)不是对未来实现的要求。类型以 [src/types.ts](../src/types.ts) 为准；配置与使用见 [README](../README.md)。

## 1. 当前机制与核心不变量

ORION 是 Pi 的工作记忆与证据管理扩展。**用途**说明模型想查什么，不能替代操作和观察。**折叠**改变当前投影，**检索**按权限返回证据副本，**检查点**决定下一窗口默认承接的内容。这些机制都不能替用户下决定。

1. **缓存友好同前缀总结（Cache-Friendly Same-Prefix Summarization）**
   - 直接复用原会话的系统前缀、工具定义与对话前缀，仅在末尾追加结构化总结指令，并保留 `sessionId`，`cacheRetention` 留空（`undefined`）以沿用宿主与 Provider 的默认缓存策略，尽可能复用服务端缓存；是否命中仍取决于供应商。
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
4. **提前折叠与摘要触发独立**
   - `collaborative` 在 `foldPercent` 达标时尝试一批安全折叠。不启动推测性摘要、不缓存候选，不因没有合格条目而提前请求摘要。关闭提前折叠不影响提交阈值下优先折叠。
   - `src/types.ts` 共享契约中遗留的异步字段保持惰性，不能通过设置、模型覆盖或环境变量重启后台任务。
5. **混合保留策略与 Pi 原生投影（Hybrid Retention）**
   - 合法切点校验（`isValidCutPointMessage`）：绝不切在 `toolResult`、`system`、`compactionSummary` 或 `error` / `aborted` / 空内容 / 纯 `thinking` 的 `assistant` 消息上。
   - 通过 `firstKeptEntryId` 在预算和合法切点允许时原样保留最近交互后缀（以 `keepRecentTokens` 为目标）；从被压缩区间按 `retainedUserMessagesMaxTokens` 倒序提取历史用户原话锚点（过滤低信号确认/继续语并去重，最终按时间顺序输出），以 `<retained-user-goals>` 嵌入摘要。
   - **最后一轮纯文本回复有界兜底（`<last-assistant-response>`）**：当最后一条不含 `toolCall`、非 `error`/`aborted` 的最终 `assistant` 回复落入被压缩区（例如单条超 `keepRecentTokens`、降窗收紧，或唯一保留条目被巨型 `thinking`（`>= 4000` tokens 且大于正文）主导而主动转入兜底），且 `keptEntries` 中无更新的 `assistant` 消息、非 `mid_turn` 且 `keepRecentTokens > 0` 时，程序确定性剥离 `thinking`、按阶段与目标窗口比例上限（常规 `min(3000, 10% window)`、`overflow` `min(1500, 5% window)`，并与 `<retained-user-goals>` 共享小窗锚点总预算）做 35%/65% 头尾截断，转义同名标签并附“仅供历史参考、非新指令”标注后写入摘要尾部；连续压缩时先让总结模型吸收旧块事实，再由 `formatCompactionSummary` 剥离模型可能回显的旧块，防止滚雪球。
   - 确定性累积追踪 `<read-files>`（仅真实读文件工具，不含目录/搜索工具）与 `<modified-files>`：结合运行时嵌套调用事件（`tool_execution_start` / `tool_result` / `tool_execution_end`，补齐 Pi 1.9 `NestedCallRecorder` 的 8 KiB / 32 KiB 截断盲区并过滤失败/取消/未完成调用）与持久化 `nestedCalls`（已移除静态源码正则兜底），支持 opt-in 精确名 `fileTools` 白名单；执行与 `details` 统一按 canonical 绝对路径存储去重（拒绝非本地 URI、支持 `file://`、保留合法文件名空格），若记忆工具可用，摘要只附 `<file-index>`，用 `files` 查询 `details`。否则将 `cwd` 内路径缩短为相对路径并仅输出一行 `Relative paths below are relative to <cwd>` 基准说明（重压时自动剥离模型回显块保持幂等）。
   - Pi 未完整记录嵌套调用时，只将观察到成功而缺参数的操作及路径按持久工具结果 ID 补记在 `orion-file-ops-v1`，不用解析脚本猜测。交接只合并被压缩区内关联结果的记录，避免把保留后缀提前计入。
   - 已存在于投影中的前一份摘要不再重复拼入指令。程序生成用户锚点，模型回显的独立同名块不能替换当前锚点。短回复若紧跟问题，带上有限的提问摘录，不推断同意范围。
6. **工作记忆与提交边界**
   - 默认 `automatic`，另有 `meter`、`collaborative`、`autonomous`，启用范围见 README。使用宿主投影，旧宿主缺少投影方法时才使用本地实现。资源行只改当前请求末尾，可能影响尾部缓存，不写入历史。资源行给出总量、占比、剩余窗口、工具量和可折叠净量。组成与候选展示使用相同的 UTF-8 文本估计口径。可回收净量是手动可处理的总量，单项自动资格和错误状态在候选中另标。自动批次回执只计最新助手回合后的已核验工具折叠，不把显式申请算入。净量与显式折叠共用资格检查和标记成本，不拼接历史正文。显式折叠后的确认只计算本分支实际存在且仍有效的折叠凭据，不把申请当作成功。
   - `/orion` 只读显示投影中最近 8 个可展示结果的来源，不创建条目或模型请求。与 `inspect` 共享用途提取：只读未改写助手调用的 Codemode 头部 `// @purpose: ` 单行（可位于有界的 `// @options: ` 后），要求同组名称和调用 ID 匹配。引号包裹，拒绝超长、控制/格式字符、行分隔符和尖括号。非敏感性依赖作者，不尝试自动识别凭据。保留操作及错误标识；不改变工具参数、自动准入、折叠权或历史读取权。退出投影后不另建用途索引；旧消息中的副本仍可存在。
   - `[pre-checkpoint]` 依据本分支结果相对最近检查点的顺序，不按投影中的摘要位置、模型自述或时间戳推断。仅给保留的活动记录标记；归档折叠沿用 `archived`。
   - `inspect` 报告上下文组成，默认列当前候选与预计净收益，`scope=folded` 列历史凭据。只为当页提取工具来源或未编辑的助手答复首段短预览，不读隐藏推理，不为标签调用模型。工具执行时报告标记为历史快照。`context_with_system` 仅刷新最新未消费调用组内仍与原文相符的报告，依据已提交投影重算分页和组成，避免自动折叠使候选到达模型前失效；对后置系统补丁不改序，整组仅挂一次资源行。
   - 自动折叠限已消费的成功纯文本工具结果，每批至多 16 条，按保守的字符数 / 4 口径单项至少 1,024 估算 tokens，合计至少节约 min(4096, 5% 窗口)。主动可选错误结果及完成的助手文字回复，不选择紧接短答复的回复、调用参数或图片。编辑后紧跟同分支 `orion-fold-v1` 凭据；释放查询副本则用 `orion-release-v1`，不可凭此读回副本。
   - 折叠后第一次请求前，若最近一次 usage 之后只有已核验的 ORION 编辑，按被替换的可见文本净差校正用量（原文 UTF-8 字节 / 4 减去标记成本，与候选净收益同口径；不改变自动准入、排序和批量门槛），不再只靠全窗口字符数折算；本地投影估算作为下界。跨检查点、第三方编辑或凭据缺失时回到本地估算，下次服务端回执到达后使用新基准。
   - `orion_memory` 直接调用。只读的 `orion_history` 只供嵌套工具，执行时复查主工具启用状态。两者共用分支内的字面量搜索和按 ID 读取：只取用户及助手可见文本和 ORION 折叠工具结果，不开放任意会话文件、隐藏推理、调用参数或已被其他编辑覆盖的原文。命中与片段起点均用原文 UTF-16 偏移，默认每条首个命中，可选忽略大小写、逐命中、仅浏览用户消息。文件索引优先 cwd 内路径，目录外仅作历史标记，不重映射。直调格式化文本、嵌套返回 `structuredContent`，共用同一次授权和分页结果。查询不创建单独数据库，不保证撤销其他位置的文本副本。
   - `memory` 手写交接仅在单次成功的控制调用、结果 ID、正文和投影尾部相符时提交。规划时去掉自身参数和确认回执，以无正文的调用边界表示更早的结果已消费；不把这份正文算成可回收历史。不放宽其他工具组保护。`focus` 仍调用摘要器。
   - 所有 ORION 检查点均以当前投影校验切点、未消费工具组、系统前缀、摘要及实时后缀。估计结果须小于压缩前且低于 min(硬顶, 95% 窗口)，并非精确 tokenizer 保证。通常保留预算最多占目标窗口 40%，未消费工具组优先，可超出该预算。无效结果不安装；溢出恢复必要时仍可交给 Pi。
   - `body_after_prefix` 的提前折叠、回合末与常规触发都看净增长，硬顶始终看总量；恢复时重放当前窗口首次有效服务端输入计量。

> 具体配置字段默认值与环境变量映射以 `src/config.ts` 和 `README.md` 为准，本文档不重复维护数值快照。

---

## 2. 模块架构与依赖边界

包名 `pi-orion`。配置文件 `orion.json`、环境变量 `PI_ORION_*`、命令 `/orion` 各有单一入口。页脚项为 `pi-orion:context`。这些界面名称独立于会话持久化协议：`details.source` 和窗口条目的 `customType` 仍使用既有固定值，以免当前分支的证据索引与窗口基线失效。无需改写 JSONL。

| 模块 | 职责与核心导出 | 允许依赖 |
| --- | --- | --- |
| `src/types.ts` | 全部共享结构化类型契约（单一事实源） | 零依赖（纯 TypeScript 类型） |
| `src/config.ts` | 默认配置、全局/项目配置读取与校验、环境变量覆盖、`modelOverrides` 深合并与每模型解析（`DEFAULT_ORION_CONFIG`、`validateConfig`、`loadOrionConfig`、`resolveModelCompactConfig`） | `node:fs`、`node:os`、`node:path`、`./types.ts` |
| `src/token-window.ts` | 窗口状态机（`WindowState`）、基线记录、窗口推进、Token 估算与触发决策（`WINDOW_STATE_CUSTOM_TYPE`、`restoreWindowStateFromEntries`、`estimateActiveContextTokens`、`recordServerUsageBaseline`、`advanceWindowState`、`computeContextWindowStatus`、`evaluateCompactionTrigger`） | `node:buffer`、`history`、`types` |
| `src/working-memory.ts` | 请求资源提示、模型工具、折叠资格、交接控制组校验 | `history`、`token-window`、`observation-label` 及 `config`、`types` 的类型 |
| `src/observation-label.ts` | 从当前投影提取工具来源、可选的公开用途与未折叠助手答复的可见文本预览 | 类型 |
| `src/commit-policy.ts` | 待消费工具组保护、后缀与提交预算 | `token-window` 与类型 |
| `src/history-retention.ts` | 简易会话投影（含 `context_edit` / compaction `systemMessage` / `custom_message` / `branch_summary`）、合法切点查找、混合保留规划（含巨型 `thinking` 分流与最后纯文本回复有界兜底）、用户原话锚点提取、文件操作累积追踪（canonical 绝对路径去重 + 摘要相对路径格式化 + opt-in `fileTools`）、最终摘要格式化与块幂等净化（`buildSimpleProjection`、`isValidCutPointMessage`、`extractFileOpsFromToolInvocation`、`extractFileOperations`、`formatTrackedPathForDisplay`、`extractRetainedUserGoals`、`extractRetainedLastAssistantResponse`、`buildHybridRetentionPlan`、`stripStandaloneBlockTag`、`formatCompactionSummary`） | `node:path`、`node:url`、`./token-window.ts`、`./types.ts` |
| `src/summarizer.ts` | 缓存友好同前缀请求构造、Pi 兼容消息转换、事前大工具输出裁剪、分层上下文溢出与回退资格分类（HTTP 状态码关联 + 上游分类器委托 + 本地收紧回退）、成组去头重试、增量更新 Prompt、截断/空响应/toolUse 校验、序列化文本兜底（`convertAgentMessagesToLlm`、`preTrimLargeToolResults`、`dropOldestMessageGroup`、`serializeMessagesForFallback`、`extractCorrelatedHttpStatus`、`classifyContextOverflow`、`classifyFallbackEligibility`、`isContextOverflowErrorMessage`、`summarizeForCompaction`） | 仅 `./types.ts` |
| `src/history.ts` | 当前分支的折叠凭据、历史检索、文件索引与 Codemode 只读工具 | `node:path`、类型 |
| `src/ui-status.ts` | TUI 状态栏格式化（插件开+自动开 `7.6%/1.0M (auto 0)`、插件开+自动关 `7.6%/1.0M (0)`、插件关返回 `undefined` 交还原生，以及阈值着色 `resolveStatusBarColor`）、`pi-custom-footer` 事件常量、详细报告格式化、`/orion` 参数解析与补全（无参只读 + `on` / `off` / `auto [on\|off]` / `status` / `reset-window` / `help`） | 仅 `./types.ts` |
| `src/index.ts` | Pi Extension 入口与适配器层：导出工厂 `createOrionExtension(deps?)` 与默认实例，绑定 Pi 事件与可选工作记忆工具（含运行时嵌套调用文件追踪 `tool_execution_start` / `tool_result` / `tool_execution_end`）、`/orion` 活动与管理命令（含 Tab 补全）、Pi 原生 `Auto-compact` 设置联动（`pi.getSettings()` + 事件驱动 `fs.watch` 绕行监听 `settings.json`）与可选 `pi-custom-footer` 零依赖事件桥接（插件关闭时自动 `unregister` 交还原生显示），通过 `onResponse` 关联 HTTP 状态并运行时懒加载根入口 `@earendil-works/pi-ai` 分类器，桥接 `ctx.modelRegistry.streamSimple` 与会话条目持久化 | `node:fs`、`node:os`、`node:path` 及内部 `./*.ts`（零静态 `@earendil-works/*` 导入；仅运行时 `import("@earendil-works/pi-ai")` 懒加载兜底） |

**依赖方向约束**：`types.ts` 位于最底层；`config` / `token-window` / `summarizer` / `ui-status` 互不循环依赖；`history-retention` 单向复用 `token-window` 的估算函数；`index.ts` 作为唯一装配层汇总所有核心模块。

---

## 3. Pi 生命周期事件编排（`src/index.ts`）

`src/index.ts` 通过单调递增的 `sessionEpoch`（防止跨分支/重载脏写入）和 `activeCompactionToken`（防止同会话并发重入）协调以下生命周期钩子（另订阅 `tool_execution_start` / `tool_result` / `tool_execution_end` 维护有界运行时嵌套调用文件操作缓存，并在 `session_start` / `session_tree` / `session_shutdown` 时清理或按分支剪枝）：

1. **`session_start`**
   - 递增 `sessionEpoch`，调用 `loadOrionConfig({ cwd, override })` 加载合并配置并记录 sources/warnings；
   - 清空降窗与活动压缩状态，调用 `restoreWindowStateFromEntries()` 从当前分支恢复 `WindowState`；
   - 存在配置 warning 时提示用户，刷新状态栏，并通过 `pi.events` 发现/注册可选的 `pi-custom-footer` 页脚替换项（`replaces: "context"`、不显式固定 `slot` 以跟随 `context` 生效插槽与排序，按本插件生效阈值动态同步 `color`）。
2. **`session_tree`**（分支切换 / 会话树导航）
   - 递增 `sessionEpoch`，清空 `pendingDownshiftModel`；
   - 基于新分支条目重建 `WindowState` 并刷新状态栏。
3. **`model_select`**
   - 更新 `windowState.lastModel`；
   - 若触发 `model_downshift`：记录 `pendingDownshiftModel = previousModel`；若 `ctx.isIdle()` 为真且 `ctx.compact` 可用，立即标记 `downshiftCompactionPending = true` 并调用 `ctx.compact()`（失败回调会复位标记，避免误影响后续手动压缩）；否则延迟到后续钩子执行。
4. **`before_agent_start`**
   - 记忆工具可用且选中 Codemode 时，在宿主 `toolGuidelines.codemode` 中补充一条用途提示。保留其他指南，不改工具 schema、不覆盖自定义系统提示或原生渲染器。
   - 若存在 `pendingDownshiftModel` 且插件启用，重新评估 `pre_turn` 触发条件：仍需降窗压缩则提示用户即将用旧模型压缩，不再超限则自动清除 `pendingDownshiftModel`；刷新状态栏。
5. **`session_before_compact`**（接管手动 `/compact`、Pi 自动阈值与 `overflow` 恢复）
   - 按需选择旧模型（降窗场景下同时以 `currentModel` 作为 `retentionModel`），受 `activeCompactionToken` 保护执行 `buildHybridRetentionPlan()` + `summarizeForCompaction()` + `formatCompactionSummary()`；
   - 遇中止、分支或模型变化返回 `{ cancel: true }`。安装校验失败时取消，溢出场景可交由 Pi 恢复；其他生成异常记录警告并返回 `undefined`，允许 Pi 内置压缩兜底。
6. **`session_compact`**
   - 递增 `sessionEpoch`，调用 `advanceWindowState()` 推进窗口号并清空基线，清空降窗状态；
   - 通过 `pi.appendEntry("codex-compact-window", windowState)` 持久化窗口状态并刷新状态栏。
7. **`turn_end` / `agent_before_settle`**（共用 `handleBoundary`）
   - 优先读取 `event.context.contextEntries`。如上游已有非元数据草稿，推迟到持久 ID 可用后再评估，避免丢失新增内容或恢复已删除内容。
   - 成功回合先锁定基线、读取显式请求，再决定是否要折叠或提交。协作模式优先尝试低成本折叠；自主模式只响应显式操作、硬顶或降窗。模型可提交完整交接文本（`model_checkpoint`）或指定摘要重点。
   - 同步摘要在提交前复核会话代次、模型、取消状态和容量。通过时联合提议 `compaction` 和窗口草稿，最终以宿主提交为准。
8. **`context_with_system`**：非默认模式在本次请求中刷新刚生成的 `inspect` 页，给末尾用户消息或工具结果附加一条资源行；不触碰系统补丁，不创建额外回合。请求含交接且保留了助手或工具记录时，资源行附带一条时间说明：以分支切点区分旧记录，按 Pi 投影统计旧助手消息和工具结果，标明最后助手消息类型。包括以保留工具结果续跑的情形；出现新助手输出或工具结果后停止，空错误或空取消不消费提示。与资源行一样不落盘，不拆开调用组，不代表已完成或允许重试。
9. **`session_shutdown`**
   - 递增 `sessionEpoch`，注销 `pi-custom-footer` 注册项并清理监听状态。

---

## 4. 硬性编码与测试约束

1. **Node `>=22` 原生 TypeScript（Type-Stripping）兼容**
   - 相对路径导入必须带 `.ts` 扩展名；
   - 纯类型导入必须使用 `import type { ... }`（`tsconfig.json` 启用 `verbatimModuleSyntax: true`）；
   - **禁止**使用 `enum`、`namespace`、构造函数参数属性（`constructor(private x: number)`）等非擦除语法；统一使用 string union / `as const` 与显式字段声明。
2. **宿主隔离与可测性**
   - 核心模块禁止运行时导入 `@earendil-works/*`。宿主适配器 `src/index.ts` 仅按需动态加载 Pi 错误分类器，缺失时走本地回退；默认测试不依赖宿主安装；
   - `src/index.ts` 必须保持可依赖注入的工厂签名 `createOrionExtension(deps?)`，以便模拟 `pi` / `ctx` / `summarize` / `now`。
3. **验证门禁**
   - 单元测试使用 Node 内置 `node:test` + `node:assert/strict`，`npm test`（`node --test test/*.test.ts`）必须 100% 通过且保持秒级完成；
   - `npm run check:memory` 用本地模拟服务核验实际请求和落盘：交接正文仅一份、文件按需可查、嵌套记录可补齐且 Codemode 可筛选历史；不连接模型服务。
   - 端到端冒烟 `npm run smoke`（`scripts/smoke-test.mjs`，会调用真实模型，须另获授权）验证真实 `pi -e ./src/index.ts` 干净加载与真实 post-turn 压缩 JSONL 持久化（含 `compaction`、`codex-compact-window` 与 `<retained-user-goals>`）。

---

## 5. 扩展点约定（Extension Points）

面向后续迭代，新增能力应遵循以下稳定扩展路径，避免破坏现有不变量：

| 扩展场景 | 规范改动路径 |
| --- | --- |
| 新增配置项或每模型覆盖 | 1) `src/types.ts` 扩展 `CodexCompactConfig` / `ModelCompactOverride` → 2) `src/config.ts` 补充默认值、校验与环境变量映射 → 3) 补齐 `test/config.test.ts` → 4) 同步 `README.md`（若改变核心行为再同步本文档） |
| 新增触发阶段或触发策略 | 1) `src/types.ts` 扩展 `TriggerPhase` / `TriggerAction` → 2) `src/token-window.ts` 在 `evaluateCompactionTrigger()` 中明确优先级 → 3) `src/index.ts` 编排调用并遵守 `sessionEpoch` 与 `activeCompactionToken` 守卫 |
| 新增消息角色或对齐新 Pi 协议 | 1) `src/types.ts` 补齐结构化字段 → 2) 同步更新 `src/history-retention.ts`（投影/切点）、`src/token-window.ts`（估算）与 `src/summarizer.ts`（`convertAgentMessagesToLlm` / 序列化）→ 3) 增加 Pi 协议对齐单测 |
| 新增文件/目标过滤规则 | 在 `src/history-retention.ts` 增量维护工具白名单与低信号短语表，确保不引入误报或遗漏 `codemode` 嵌套调用 |
| 新增 Slash 子命令或状态字段 | 1) `src/ui-status.ts` 扩展 `OrionSubcommand`、解析与帮助文本 → 2) `src/index.ts` 接入处理分支 → 3) 同步 `README.md` 与本文档第 2 节 |

---

## 6. 边界如何验收

跨模块失守会改变任务含义、撤销语义或外部行为的边界，在这里给出验收入口。具体反例、输入和预期只在测试里维护。若新增故障需要跨系统的人工恢复操作，再为操作员写处置文档。

| 风险 | 应保持的行为 | 回归入口 |
| --- | --- | --- |
| 用途冒充结论、串到另一个调用或把旧消息误作新操作 | 只认有界公开头和当前投影的匹配调用，保留操作、错误和检查点位置；没有用途也能执行 | [working-memory：purpose / recent activity](../test/working-memory.test.ts) · [本地回环](../scripts/check-memory.mjs) |
| 换分支、改写或释放查询副本后，旧 ID 仍能读到被撤销的原文 | 不跨分支、不绕过后续编辑、不生成第二个召回入口；这不是从磁盘抹除数据 | [working-memory：lookup / redaction / branch](../test/working-memory.test.ts) |
| 刚拿到工具返回、另一个扩展同时改投影，或手写交接自身被重放 | 未消费的组先保留；有冲突推迟；成功的交接只消费自己的控制组 | [commit-policy](../src/commit-policy.ts) · [working-memory：parallel / stale / pending](../test/working-memory.test.ts) |
| 超窗、生成截断、用户中止、切换到小窗口 | 区分输入过大与输出不完整；不安装残片，不在中止后追加请求，保留预算按目标窗口 | [summarizer](../test/summarizer.test.ts) · [extension-integration](../test/extension-integration.test.ts) |
| 折叠改变了上一轮用量基准，或候选表先于批次提交 | 仅用可信编辑修正，避免重复扣减；请求按已提交结果刷新，旧报告仍是快照 | [token-window](../test/token-window.test.ts) · [Pi 回环](../scripts/check-memory.mjs) |
| 原话、文件、上一轮答复被摘要重复拼接或误作新命令 | 程序附加块去重、限额并转义；历史路径不证明当前文件存在 | [history-retention](../test/history-retention.test.ts) · [working-memory](../test/working-memory.test.ts) |

这些测试能证明协议行为，不能证明摘要准确表达意图，也不能证明模型做出了更好的判断。后者见[设计中的比较方法](DESIGN.md)。

## 7. 维护约定

- 改动模块边界、生命周期、持久化条目、目标宿主或核心不变量时，同步本文和相关测试；默认值、命令用法分别维护在 `src/config.ts` 和 README。纯重构和补测试无需追加决策。
- 本文基线指最后核对的实现提交。巡检用 `git log <基线>..HEAD --oneline -- src/ package.json tsconfig.json`，不必为了更新文档而追逐文档自身的提交号。
- 只有目标、价值冲突或成功标准改变才改 [DESIGN](DESIGN.md)；容易重犯且重建代价高的取舍，选择性记入 [DECISIONS](DECISIONS.md)。具体判据见该文开头。
