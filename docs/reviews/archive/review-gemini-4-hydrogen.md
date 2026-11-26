<!--
Project: pi-codex-compact (ORION)
Reviewed Commit: 405e114091ac18de2913112f3671cf7b131020a9 (405e114)
Reviewer Model: gemini-4-hydrogen (thinking: high)
Reviewed Date: 2026-11-25
Status: Archived (baseline review; findings addressed in 6e339d8)
-->

> **Reviewed Repository State:** `405e114` (`405e114091ac18de2913112f3671cf7b131020a9`)  
> **Model:** `gemini-4-hydrogen` (`high`)  
> **Status:** Archived (baseline findings addressed in `6e339d8`)

---

### 1. 总体评价

`pi-codex-compact` 整体架构分层清晰，将窗口状态机、混合保留规划、同前缀总结、异步后台压缩与 Pi 宿主桥接较好地解耦，且在核心纯函数路径上具备较好的防御性（如原型污染过滤、单飞 generation 校验）。但在**与 Pi 1.6.0 真实运行时的交互边界、多厂商 LLM 协议兼容性、以及并发状态转换**上存在数个会直接导致 **HTTP 400、重复无意义压缩、甚至分支状态污染** 的严重缺陷；同时现有集成测试的 Mock 过于理想化，掩盖了上述真实故障路径。

**综合评分：6.5 / 10**

---

### 2. P0（严重缺陷 / 可能导致崩溃、数据丢失、协议 400 或死循环）

#### P0-1：`tools: undefined` 与 `toolChoice: "none"` 并存导致 OpenAI / DeepSeek 等厂商直接 HTTP 400
- **位置**：`src/summarizer.ts` 第 739 行（主路径）、第 835–846 行（Fallback 路径），以及 `src/index.ts` 第 84–112 行（`getActiveToolDefinitions`）。
- **触发路径 / 根因**：
  - `fallbackRequest` 明确传入 `tools: undefined` 且 `toolChoice: "none"`（`src/summarizer.ts:838, 846`）。
  - 主路径在当前会话无活跃工具或 `pi.getActiveTools()` 返回空数组时，`getActiveToolDefinitions(pi)` 返回 `undefined`，同样会发送 `tools: undefined` + `toolChoice: "none"`（`src/summarizer.ts:737, 739`）。
  - OpenAI Chat Completions、DeepSeek、Groq 等兼容接口在 `tools` 未声明或为空时传入 `tool_choice: "none"` 会直接返回 **HTTP 400**（`tool_choice is only allowed when tools are specified`），导致 Fallback 路径在相关厂商下必然失败。
- **修复建议**：仅当 `request.tools && request.tools.length > 0` 时才设置 `toolChoice: "none"`；当 `tools` 为 `undefined` 或空数组时，省略 `toolChoice` 字段（传 `undefined`）。

#### P0-2：`dropOldestMessageGroup` 去头后可能留下 `role: "assistant"` 作为首条消息，触发 HTTP 400
- **位置**：`src/summarizer.ts` 第 538–567 行（`dropOldestMessageGroup`）。
- **触发路径 / 根因**：
  - 函数注释声明“maintaining toolCall/toolResult protocol safety”，但实际逻辑仅跳过紧随被删 `assistant` 后的 `toolResult` 以及头部的孤立 `toolResult`（第 556–560 行）。
  - 若消息序列为 `[user1, assistant1, user2, ...]`，第一次去头删除 `user1` 后，索引 `0` 变为 `assistant1`。Anthropic Messages API 与 Google Gemini 等严格角色交替的厂商要求首条消息必须为 `user`（否则直接 HTTP 400），导致溢出重试直接报错退出。
- **修复建议**：在 `dropOldestMessageGroup` 末尾增加循环，继续跳过非 `user` 角色消息（及其关联的 `toolResult`），确保返回列表（若非 `null`）始终以 `role === "user"` 开头；若无法找到则返回 `null`。

#### P0-3：`buildHybridRetentionPlan` 在追加 `codex-compact-window` 后误判为“可再次压缩”，导致重复空压缩
- **位置**：`src/history-retention.ts` 第 382、433–436 行，以及 `src/index.ts` 第 330–334、710–712 行。
- **触发路径 / 根因**：
  - `buildHybridRetentionPlan` 第 382 行仅检查 `branchEntries[branchEntries.length - 1].type === "compaction"` 来防止刚压缩完立即重复压缩。
  - 但 `pi-codex-compact` 每次压缩（无论 `session_compact` 还是 `turn_end`/`agent_before_settle`）都会在 `compaction` 条目**之后**追加一条 `type: "custom"` 的 `codex-compact-window` 条目，导致末条条目类型变成 `"custom"`，绕过第 382 行检查。
  - 当会话刚压缩完、尚无新消息（`compactedEntries` 为空，`hasCompactedMessages === false`），但存在 `previousSummary` 时，第 434 行 `if (!hasCompactedMessages && !previousSummary)` 求值为 **`false`**，导致 `buildHybridRetentionPlan` 返回一个 `compactedEntries: []` 的有效计划并再次调用 LLM 总结（例如 `/codex-compact now` 或低 `postTurnPercent` 下的 `agent_before_settle`）。
- **修复建议**：
  1. 在 `buildHybridRetentionPlan` 开头跳过尾部非上下文条目（如 `custom`、`thinking_level_change`、`model_change` 等）后再判断是否刚发生 `compaction`。
  2. 将第 434 行条件修正为 `if (!hasCompactedMessages) return null;`（没有任何新被压掉的消息时，不应仅凭 `previousSummary` 触发新一轮压缩）。

#### P0-4：`serialized_fallback` 对超窗长对话/超大 `user` 消息无任何截断或分块保护，极端超窗必败
- **位置**：`src/summarizer.ts` 第 573–655、819–861 行。
- **触发路径 / 根因**：
  - `serializeMessagesForFallback` 仅截断 `toolResult` 和 `bashExecution.output`（默认 2000 字符），对超长 `user` 贴入代码/日志或 `assistant` 的大型 `write`/`edit` `toolCall.arguments` 完全不截断。
  - 且 `summarizeForCompaction` 的 Fallback 路径（第 835–861 行）**没有任何预算检查与溢出重试循环**。一旦主路径因超窗或协议问题回退到 `serialized_fallback`，单条超长 `user` 转录文本会再次溢出 `contextWindow` 并直接抛出异常，使压缩彻底失败。
- **修复建议**：在 `serializeMessagesForFallback` 中对单条 `user` 文本及 `toolCall.arguments` 设定单条上限，并在 Fallback 路径增加基于 `contextWindow - summaryOutputReserveTokens` 的分段/去头裁剪或溢出重试机制。

---

### 3. P1（重要缺陷 / 边界逻辑错误、竞态、与 Pi 宿主语义偏差）

#### P1-1：`model_select` 触发 `ctx.compact()` 失败时 `downshiftCompactionPending` 永久卡死为 `true`
- **位置**：`src/index.ts` 第 539–549、616、646 行。
- **触发路径 / 根因**：
  - 对照 `upstream/pi/packages/coding-agent/src/core/agent-session.ts:2947-2956` 与 `compaction/compaction.ts:884-898`，Pi 在发射 `session_before_compact` **之前**会先执行 `prepareCompaction(pathEntries, settings)`。
  - 若当前会话低于 Pi 自身的 `settings.keepRecentTokens`（例如降级到 32k 小模型但对话只有 15k tokens，低于 Pi 默认 20k），`prepareCompaction` 返回 `undefined`，`ctx.compact()` 直接抛错 `"Nothing to compact (session too small)"`，**根本不会触发 `session_before_compact`**。
  - `src/index.ts:547` 调用 `ctx.compact()` 未传 `onError` 回调，导致 `downshiftCompactionPending` 永久卡在 `true`：后续所有 `session_before_compact` 均无法零延迟安装异步候选（第 616 行），甚至用户后续手动 `/compact` 也会被误判为要使用旧的 `pendingDownshiftModel`（第 646 行）。
- **修复建议**：调用 `ctx.compact({ onError: () => { downshiftCompactionPending = false; } })`；同时若 `pendingDownshiftModel` 在 `ctx.isIdle()` 期间未成功触发 Pi 原生压缩，应在 `before_agent_start` 中显式处理或提示，避免新 turn 直接发往小模型导致 400 溢出。

#### P1-2：`agent_before_settle` 在 `await asyncCompactor.waitForPending()` 期间存在并发竞态，可能把过期分支摘要装入新分支
- **位置**：`src/index.ts` 第 851–936 行。
- **触发路径 / 根因**：
  - `agent_before_settle` 在第 851–852 行快照了 `branchEntries` 与 `projection`，随后在第 888 行执行 `await asyncCompactor.waitForPending()`（此时 `isCompactingLocally` 仍为 `false`）。
  - 若等待期间并发发生 `session_tree` 切分支或 `session_before_compact` 手动压缩：`waitForPending()` 因 `cancel()` 返回 `null`，但 `agent_before_settle` 恢复执行后，第 924–926 行**仍使用等待前已过期的 `branchEntries` 和 `precomputedProjection: projection`** 执行同步压缩，并将基于旧分支生成的 `CompactionEntryDraft` 提交到当前新分支。
- **修复建议**：在 `await asyncCompactor.waitForPending()` 返回 `null` 后，必须重新调用 `getBranchEntries(ctx)`、检查是否已发生 `session_tree`/分支变更或刚完成压缩，并重新构建 `projection`（或直接重新走触发评估）再决定是否同步压缩。

#### P1-3：`convertAgentMessagesToLlm` 未过滤仅含 `thinking` 块的 `assistant` 消息，且 `buildSimpleProjection` 对 `context_edit` 语义与 Pi 原生不一致
- **位置**：`src/summarizer.ts` 第 420–425 行；`src/history-retention.ts` 第 151–156 行。
- **触发路径 / 根因**：
  1. `convertAgentMessagesToLlm` 在 `toolCallIds.size > 0` 分支使用了 `hasSubstantiveAssistantContent(filteredContent)` 过滤纯 `thinking` 消息，但在 `toolCallIds.size === 0` 分支（第 421 行）仅判断 `parts.length > 0`。若某条 `assistant` 消息仅含 `thinking` 块（无 `text`），会被原样保留并发送给模型，在 Anthropic/OpenAI 适配层剥离或校验空文本时可能引发 400。
  2. 对照 `upstream/pi/.../session-manager.ts:529-534`，Pi 对 `assistant` / `toolResult` 执行字符串 `context_edit` 时会包装为 `[{ type: "text", text: replacement.content }]`；而 `buildSimpleProjection` 直接将原始 `string` 赋给 `content`。后续 `convertAgentMessagesToLlm` 检查 `Array.isArray(current.content)` 为 `false`，会**静默丢弃**被编辑过的 `assistant` 消息，且 `measureToolResultChars` 遍历字符串导致字符统计为 0。
- **修复建议**：`convertAgentMessagesToLlm` 第 421 行改为 `hasSubstantiveAssistantContent(parts)`；`buildSimpleProjection` 在 `context_edit` 替换 `assistant`/`toolResult` 时与 Pi 保持一致，将 `string` 包装为 `[{ type: "text", text }]`。

#### P1-4：`convertAgentMessagesToLlm` + `instructionMessage` 可能产生连续 `user` 消息；`preTrimLargeToolResults` 漏算 `tools` 与 `instructionText` 的 Token
- **位置**：`src/summarizer.ts` 第 478–529、734–740 行。
- **触发路径 / 根因**：
  1. `custom`、`bashExecution`、`branchSummary`、`compactionSummary` 均被转换为 `role: "user"`，若会话末尾本身是 `user`（如未回复的提问或 `custom_message`），末尾再追加 `instructionMessage`（`role: "user"`）会产生连续 `user` 消息，在部分严格校验角色交替的后端可能报错或破坏缓存前缀边界。
  2. `preTrimLargeToolResults` 计算 `estimatedTokens` 时未计入 `input.tools`（JSON Schema 通常占数千至上万 tokens）和 `instructionText` 自身长度，导致在临界窗口下误判“未超预算”而跳过事前裁剪，白白触发一次上游溢出 400 重试。
- **修复建议**：在 `preTrimLargeToolResults` 预算计算中纳入 `tools` 序列化长度与 `instructionText` 估算 tokens；对末尾为 `user` 的情况可视厂商策略合并或保留（需注意不破坏前序缓存前缀）。

#### P1-5：`resolveModelCompactConfig` 未对 `modelOverrides` 后的 `hardWindowPercent >= autoCompactPercent` 做二次钳位
- **位置**：`src/config.ts` 第 480–499 行。
- **触发路径 / 根因**：`validateConfig`（第 326–333 行）对全局配置执行了 `hardWindowPercent = Math.max(hardWindowPercent, autoCompactPercent)` 钳位，但 `resolveModelCompactConfig` 合并 `modelOverrides[modelKey]` 后未再次校验。若用户仅在某模型覆盖中提高 `autoCompactPercent: 98` 而未改 `hardWindowPercent`（默认 95），`hardLimitReached` 会在 95% 提前抢占触发。
- **修复建议**：在 `resolveModelCompactConfig` 返回前补充 `if (resolved.hardWindowPercent < resolved.autoCompactPercent) resolved.hardWindowPercent = resolved.autoCompactPercent;`。

---

### 4. P2（改进建议 / 性能、可维护性、测试盲区）

1. **`formatCompactionSummary` 的防重复检测过于宽松**（`src/history-retention.ts:466-494`）：使用 `!trimmedBody.includes("<retained-user-goals>")` 判断是否已包含保留目标或文件列表。若 LLM 在总结正文中恰好引用了该 XML 标签名，会导致真实的 `<retained-user-goals>` 或 `<modified-files>` 块被静默跳过。建议仅在标签成对出现（同时包含开闭标签）或作为独立区块出现时才跳过追加。
2. **`ctx.thinkingLevel` 为 `"off"` 时直接透传给 `streamSimple`**（`src/index.ts:284`）：对照 `upstream/pi/.../model-runtime.ts:759`，Pi 内部会将 `"off"` 转为 `undefined`。建议在传入 `SummaryModelRequest.reasoning` 前做 `thinkingLevel === "off" ? undefined : thinkingLevel` 归一化。
3. **测试盲区（`test/extension-integration.test.ts` 等）**：
   - Mock Harness 中的 `ctx.compact()` 永远成功且必触发 `session_before_compact`，未覆盖 Pi `prepareCompaction` 返回 `undefined` 抛错的场景（掩盖了 P1-1）。
   - `onStreamSimple` Mock 未校验厂商协议约束（`tools: undefined` + `toolChoice: "none"`、去头后首条为 `assistant`、仅含 `thinking` 的 `assistant`），掩盖了 P0-1/P0-2/P1-3。
   - 缺少 `agent_before_settle` 正在 `waitForPending()` 时并发触发 `session_tree` / `session_before_compact` 的竞态测试（掩盖了 P1-2）。
   - 缺少“压缩后紧跟 `codex-compact-window` 条目再次触发规划”以及“`serialized_fallback` 超长 `user` 输入”的测试（掩盖了 P0-3/P0-4）。

---

### 5. 亮点肯定

1. **零运行时耦合与纯函数可测性**：全量核心模块仅依赖 `./types.ts` 结构化契约，不直接 runtime-import `@earendil-works/pi-*`，使得全套逻辑可在原生 Node 测试运行器下毫秒级独立验证。
2. **`AsyncCompactor` 单飞与生成代（generation）隔离**：通过 `snapshotKey` 去重、`generation` 递增校验、`AbortController` 抢占与错误静默吞吐，有效避免了后台异步任务乱序写回或导致宿主未捕获异常崩溃，且 `resolveAsyncInstall` 对并发产生的 `liveSuffix` 的锚定设计非常严谨。
3. **同前缀缓存保护意识**：`convertAgentMessagesToLlm` 在 `toolCall`/`toolResult` 完整配对时保持原对象引用不变，`preTrimLargeToolResults` 从新到旧裁剪以尽可能保留历史 KV Cache 前缀，并支持 `body_after_prefix` 与服务器实测基线锁定。
