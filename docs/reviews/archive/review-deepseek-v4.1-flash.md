<!--
Project: pi-codex-compact (ORION)
Reviewed Commit: 405e114091ac18de2913112f3671cf7b131020a9 (405e114)
Reviewer Model: deepseek-v4.1-flash (thinking: high)
Reviewed Date: 2026-11-25
Status: Archived (baseline review; findings addressed in 6e339d8)
-->

> **Reviewed Repository State:** `405e114` (`405e114091ac18de2913112f3671cf7b131020a9`)  
> **Model:** `deepseek-v4.1-flash` (`high`)  
> **Status:** Archived (baseline findings addressed in `6e339d8`)

---

# pi-codex-compact 独立代码审计报告

> **评审覆盖度声明（必须先读）**：本次附带的源码在 `src/token-window.ts` 第 204 行处被截断（提示 `Showing lines 1-1367 of 4778`）。因此 `history-retention.ts`、`summarizer.ts`、`async-compactor.ts`、`ui-status.ts`、`index.ts` 以及全部测试文件 **未实际进入我的上下文**。我无法为这些文件虚构行号，也不会伪造结论。下述 P0/P1 分为两类：
> - **【实测】**——基于已附的 `types.ts`、`config.ts`、`token-window.ts(1-204)` 可直接定位的证据；
> - **【契约级·待核实】**——由 `types.ts` 中的类型契约推导出的、必然在未附源码某处爆发的高风险缺陷，附上验证入口。
>
> 任何声称"必然 400 / 必然死循环"而我没有源码证据的地方，我都明确标注为待核实，不做表演式断言。

---

## 1. 总体评价

可见部分的工程质量高于同类扩展平均水平：配置校验采用"逐字段解析 + 人类可读 warning + 永不抛异常"的健壮范式，`restoreWindowStateFromEntries` 用 `hasValid*Field` 三段式做字段级容错（`token-window.ts:98-129`）体现了对持久化脏数据的真实防御意识，类型层刻意与 `@earendil-works/pi-*` 运行时解耦以便 `node:test` 直跑，也是正确取舍。

但同时暴露出三类结构性问题：**（a）类型契约内部自相矛盾**——`firstKeptEntryId` 一处是 `string | undefined`、另一处是 `string | null`，retain-none 这条核心路径在类型层就是不合法的；**（b）配置缺少跨字段序关系与上下文窗口相关性校验**，`keepRecentTokens` / `summaryOutputReserveTokens` 可以合法地配出必然触发死循环或必然 400 的值；**（c）窗口状态恢复对条目顺序敏感且跨分支不安全**，`windowNumber` 存在回退与双增两条独立路径。

关于被重点追问的 "Prompt Cache 真实性"：从 `types.ts:368-374` 的契约看，同一前缀总结请求仍然携带 `tools` 且强制 `toolChoice: "none"`，而 `preTrimLargeToolResults`/`dropOldestMessageGroup`（`types.ts:399-402` 的计数回传）**会改写历史消息内容**——这两件事在 KV-cache 语义下是互斥的：一旦前缀被改写，`cacheReadTokens` 必然归零，所谓"cache-friendly"只在"未触发裁剪"的窄路径成立。这个矛盾不是实现 bug，是设计层的口径问题，应在文档与状态栏如实呈现。

**评分：6/10**（仅针对可见 ~30% 代码；整体结论需补齐源码后复核，当前不具备给出终评的条件）。

---

## 2. P0（严重缺陷 / 崩溃、数据丢失、协议 400、死循环）

### P0-1【契约级·待核实】`toolChoice: "none"` 是必填字段，但 `tools` 是可选的 → 无工具请求必然面临 400 风险

- **位置**：`src/types.ts:365-375`（`SummaryModelRequest`），消费点应为 `src/summarizer.ts` 的 `runModel` 组装处（**未附**）。
- **根因**：`toolChoice: "none"` 被声明为非可选（第 370 行），而 `tools?: ToolLike[]` 是可选（第 368 行）。这意味着契约允许"不下发 tools，但下发 tool_choice"。Anthropic Messages API 在 `tool_choice` 存在但 `tools` 缺失时直接 400；部分 OpenAI 兼容网关（vLLM / 自建代理 / 某些 Azure 部署）同样对"无 tools 却有 tool_choice"报参数错误；Gemini 的 `functionCallingConfig.mode=NONE` 需与 `tools` 同时存在才合法。
- **触发路径**：`before_agent_start` 阶段工具尚未就绪（`pi.getActiveTools()` 返回空数组或 `undefined`）→ 若 summarizer 直接透传空 `tools` 并恒发 `tool_choice`，第一次自动压缩即 400；若 `fallbackToSerializedTranscript=true`，则降级路径同样携带该字段，**两次都失败**，压缩彻底失效——而压缩失效在 90% 阈值上意味着下一次真实请求直接超窗。
- **修复建议**：
  1. 把契约改成 `toolChoice?: "none"`，并在运行时用 `tools?.length ? {toolChoice:"none"} : {}` 组装；
  2. 在 `summarizer.ts` 增加"provider 能力矩阵"，对 Anthropic/OpenAI/Gemini 分别组装，而不是发一个通用的 `toolChoice` 字段；
  3. 对 400 做一次"去 tool_choice 重试"（与既有 `maxOverflowDropRetries` 同级），仅重试一次，避免放大计费。

### P0-2【契约级·待核实】`firstKeptEntryId: null`（retain-none）在类型层不合法，极可能被宿主当成"未压缩"

- **位置**：`src/types.ts:156`（`SessionEntryLike.firstKeptEntryId?: string`）vs `src/types.ts:336`（`HybridRetentionPlan.firstKeptEntryId: string | null`，注释明确 "null => retain-none"）vs `src/types.ts:444`（`AsyncInstallResolution.firstKeptEntryId: string | null`）。
- **根因**：同一个语义在三个类型里出现了三种表述。写入 `CompactionEntryDraft` 时若要落 `null`，`src/index.ts` 必然依赖 `as any` / 双重断言绕过检查；一旦 Pi 1.6.0 的 `CompactionEntry.firstKeptEntryId` 实际类型是 `string | undefined`（历史版本常见做法），运行时会得到 `undefined`，而 Pi 的投影逻辑对 `undefined` 的解释是"保留全部/不做切割"，结果就是**压缩条目已写入但上下文未缩短** → 下一轮仍超阈值 → 再压缩 → 每轮都产生一个无用 compaction entry（session 文件持续膨胀 + 每轮额外一次 LLM 调用计费）。这正是"重复压缩/死循环"的最可能入口。
- **修复建议**：
  1. 补齐源码后，**第一件事**是核对 Pi 1.6.0 的 `CompactionEntry` 与 `SessionManager.appendCompaction` 签名，确认 retain-none 的表达方式（`null` / `undefined` / 必须给最小 entry id）；
  2. 把 `SessionEntryLike.firstKeptEntryId` 改为 `string | null | undefined`，消除断言；
  3. 在写入后立即回读校验：`entry.firstKeptEntryId` 与期望不一致则 abort 并回退，不要静默继续；
  4. 增加"压缩后 token 未下降则本 window 内禁止再次压缩"的去抖（见 P1-4）。

### P0-3【设计层·实测可证】"同前缀 cache-friendly" 与 "事后去头重试" 在同一请求内互斥，最坏情况是放大成本而非省钱

- **位置**：`src/types.ts:399-402`（`preTrimmedToolResults` / `droppedOldestGroups` 回传计数）、`src/types.ts:383-386`（`activeMessages` 用于"same-prefix cache hit"）、`src/config.ts:32-34`（`preTrimToolResultMaxChars`、`maxOverflowDropRetries`）。
- **根因**：同前缀总结要命中 Prompt Cache，要求 **system + tools + messages 前缀逐字节不变**。而 `preTrimLargeToolResults` 会改写历史 toolResult 的内容、`dropOldestMessageGroup` 会删除历史消息组——两者都发生在"请求已经超窗"时，也就是**最需要压缩的场景**。此时前缀必然变化，`cacheReadTokens = 0`，且因为丢弃了旧组，Anthropic 侧还会因为"从中间切断"而产生孤立 `toolCall`（见 P1-1），400 概率反而上升。
- **触发路径**：超长 agent 会话（工具输出为主）→ 达到 90% → 首次同前缀请求因超窗 400/413 → 裁剪后重试 → 前缀失效，cache 写入成本 + 全量输入 token 计费 → 若裁剪后仍超窗，`maxOverflowDropRetries=8` 意味着最多 8 次全量请求，**单次压缩可能产生 8 倍于正常成本的费用**。
- **修复建议**：
  1. 明确双模式：**小于阈值走 cache-friendly，超窗直接走 serialized fallback**，不要在 cache-friendly 路径上做裁剪重试（`droppedOldestGroups > 0` 时把 `strategy` 记为 `serialized_fallback`，别再声称命中缓存）；
  2. `maxOverflowDropRetries` 默认值 8 过高，建议 2，并且每次重试必须**先**验证消息合法性（P1-1 的校验器）；
  3. 把总重试的 token 预算计入一个硬上限，超出即放弃压缩并向上层返回明确的 `overflow` 事件，让宿主决定截断。

---

## 3. P1（重要缺陷 / 边界逻辑错误、竞态、与宿主语义偏差）

### P1-1【待核实·高置信】裁剪/去头必然产生孤立 `toolCall` 与 `toolResult`，且会破坏 `thinking` 块与角色交替

- **位置**：`src/types.ts:25-37`（`ToolCallContentPart` / `ThinkingContentPart`），`src/types.ts:88-96`（`ToolResultLikeMessage` 独立 role），裁剪入口 `src/summarizer.ts`（**未附**）。
- **根因**：本协议中 `toolCall` 内嵌于 `assistant.content`，`toolResult` 是 **独立 role 的消息**。因此"按消息组删除"若按单条消息粒度或按 token 预算切断，就会出现：
  - 留下 `assistant(toolCall id=X)` 而删掉 `toolResult(toolCallId=X)` → Anthropic 报 "tool_use ids were found without tool_result blocks"；OpenAI 报 "messages with role 'tool' must be a response to a preceding message with 'tool_calls'"。
  - 反向则留下孤儿 `toolResult` → 同样是 400。
  - 截断 `thinking` 块：Anthropic extended thinking 要求 `thinking` 块内的 `thinkingSignature` 原样保留且在签名模式下属不可改；对 `ThinkingContentPart.thinking` 做字符串截断会直接 400（"Invalid signature"）。
  - 角色交替：`user → assistant(toolCall)` 后必须紧跟 `toolResult`，删组后可能出现 `user → user`，Anthropic 拒绝连续同角色。
- **修复建议**：在 `summarizer.ts` 内实现单一入口的不变式校验器 `assertLlmMessageInvariants(messages)`，在**每次**构造/修改后调用：`toolCall` 集合 === `toolResult` 的 `toolCallId` 集合、无空 `content`、无首条 `toolResult`、无相邻同 role、`thinking` 块不得被改写（只允许整块删除且同步删除其 span）。删除单元必须是"assistant(toolCalls…) + 其全部 toolResult"这一完整组，且不能落在 summary 边界上导致 split turn 语义漂移。

### P1-2【实测】`windowNumber` 恢复对条目顺序敏感：既可能回退也可能双增

- **位置**：`src/token-window.ts:92-161`。
- **根因（回退路径）**：`custom(codex-compact-window)` 条目走 **无条件覆盖**（第 131-138 行），而 `compaction` 条目走 `Math.max` / `+1`（第 143-152 行）。若实际持久化顺序是 `[.., compaction, custom]`（例如压缩后紧接着 `session_compact` 里写窗口状态），则 `compaction` 先把 `windowNumber` 增到 N+1，随后 `custom` 用**压缩前**写入的 N 覆盖回去。结果：`windowNumber` 永久停滞在 N，所有依赖"N 变化"的去重/幂等逻辑（重复压缩保护、状态栏"第 N 窗"、`AsyncCompactionSnapshot.windowNumber` 失效判定）全部失效。
- **根因（双增路径）**：`compaction` 条目若带有 `details.windowNumber = 0`（第一条压缩，或本扩展早期版本写入），第 145 行 `Math.max(0, 0) = 0`，`windowNumber` 停在 0；而 Pi 原生 compaction（无 `details`）走 `+1`。**同一个会话里混用原生压缩与本扩展压缩时，窗口编号会有两套语义**，UI 与阈值判定都会漂移。
- **修复建议**：`custom` 分支改为单调：`windowNumber = Math.max(state.windowNumber, incoming)`；`details.windowNumber` 缺失时统一 `+1`，存在时统一取 `max(state.windowNumber + 1, details)`；为"窗口编号"增加单元测试用例矩阵（顺序 2! × 有无 details × 是否混用原生）。

### P1-3【实测】`prefillBaselineTokens` 可被旧窗口状态回写，`scope=body_after_prefix` 下产生负数或巨大派生的 scopeTokens

- **位置**：`src/token-window.ts:96-99, 123-134`，消费点 `src/types.ts:283-296`（`scopeTokens`、`prefillBaselineTokens`）与 `src/index.ts`（**未附**）。
- **根因**：与 P1-2 同源——`custom` 覆盖使 `prefillBaselineTokens` 恢复为压缩前的旧基线。`scopeTokens = activeContextTokens - prefillBaselineTokens`，若基线来自一个**更大的旧上下文**，则 `scopeTokens` 为负；若基线来自**上一个已压缩的窗口**，则 `scopeTokens` 略大于真实净增量，导致 `body_after_prefix` 阈值（`config.ts:218`）迟迟不触发，用户在"看起来很满"时得不到压缩。
- **修复建议**：`compaction` 分支已正确清空基线（第 153-155 行），应保证 `custom` 分支**不接受**早于最近一次 compaction 的基线：恢复时记录 `lastCompactionAt`，若 `custom` 条目 timestamp < `lastCompactionAt` 则丢弃其 `prefillBaselineTokens`；`computeStatus` 里对 `scopeTokens` 做 `Math.max(0, …)` 兜底并单独计数"负基线异常"以便观测。

### P1-4【实测】配置缺少跨字段序关系校验 → 可合法配出"永远来不及走异步 / 每轮同步压缩"的抖动配置

- **位置**：`src/config.ts:419-425`（只做 `hardWindowPercent >= autoCompactPercent` 单向 clamp），`src/config.ts:20-38`（默认值 `auto=90, hard=95, postTurn=80, async=75`）。
- **根因**：默认值本身是合理的（async 75 < postTurn 80 < auto 90 < hard 95），但校验器不强制这个序关系。用户或 `modelOverrides` 可配置 `postTurnPercent=90`、`asyncThresholdPercent=95`：`turn_end` 时 `postTurnReached` 先成立并触发**同步压缩**，`async` 永远达不到，于是每一轮结束都同步压缩一次——表现为"每轮多一次 30s 停顿 + windowNumber 暴涨 + 状态栏跳动"，且每次压缩只多压缩一点点（因为 `keepRecentTokens` 保留了大半），形成**慢性压缩抖动**而非死循环，更难定位。
- **修复建议**：validateConfig 增加强制序关系并给出具体 warning：
  `asyncThresholdPercent <= postTurnPercent <= autoCompactPercent <= hardWindowPercent`；
  `postTurnPercent === 0` 时显式放行（已有注释语义）；违反时**钳制数值并 warn**，而不是仅告警；同时把 `modelOverrides` 合并后的结果再过一遍同一序关系校验（当前 `resolveModelCompactConfig` 第 646-664 行完全不做二次校验，逐模型 override 可以绕过全局序关系）。

### P1-5【实测】`keepRecentTokens` / `summaryOutputReserveTokens` 不与模型 `contextWindow` / `maxTokens` 关联 → 可合法配出"压缩后仍然超窗"的死重复

- **位置**：`src/config.ts:234-241`（override 允许任意 `keepRecentTokens`）、`src/config.ts:29,35`（默认 12k / 8k）、`src/types.ts:179-180`（`contextWindow`、`maxTokens?`）。
- **根因**：
  1. `keepRecentTokens` 可以是 500000，而模型窗口 200000。此时"保留最近部分"本身就超窗，压缩等于没压；若 `history-retention.ts` 因此在 `firstKeptIndex` 上退化到 `boundaryStartIndex`（压缩区为空），`compactedEntries` 为 0，摘要请求要么空、要么照样超窗 → 每次 turn_end 都尝试压缩。
  2. `summaryOutputReserveTokens` 固定 8192，若目标模型 `maxTokens` 为 4096（或 `maxTokens` 为 undefined 而厂商默认更小），摘要请求的 `max_tokens` 超过上限 → 400，且因为 `fallbackToSerializedTranscript` 同样使用该 reserve，**降级也失败**。
- **修复建议**：
  1. 运行时钳制：`keepRecentTokens = min(config.keepRecentTokens, floor(contextWindow * 0.5))`，并在 `keepRecentTokens >= autoCompactLimit * 0.9` 时强制 retain-none（这正是 `firstKeptEntryId: null` 该发挥作用的场景）；
  2. `summaryOutputReserveTokens` 改为 `min(config.summaryOutputReserveTokens, (model.maxTokens ?? floor(contextWindow*0.1)) * 0.5)`；
  3. 在 `ModelCompactOverride`（`types.ts:197-206`）中补 `summaryOutputReserveTokens` 与 `summaryMaxTokens`，否则小窗口模型无法被正确配置。

### P1-6【实测】`calculateUsageInputTokens` 对"input 已含 cache"的厂商会双计

- **位置**：`src/token-window.ts:185-193`。
- **根因**：`input + cacheRead + cacheWrite`。Anthropic 的 `input_tokens` **不含** cache_read/creation，求和正确；OpenAI 的 `prompt_tokens` **已包含** `prompt_tokens_details.cached_tokens`，若 Pi 归一化时 `usage.input` 保留了含 cache 的口径，则同一批 token 被计两次 → `activeContextTokens` 虚高约 2 倍 → 50% 实际占用就触发 90% 压缩，且 `cacheRead` 越大偏差越大（恰恰是缓存友好的长会话，偏差最严重）。`calculateUsageTotalTokens`（第 173-183 行）优先用 `totalTokens` 规避了该问题，说明作者已经意识到口径差异，但 `InputTokens` 这条路径没有做同样的防护。
- **修复建议**：以 `model.api` 或 `totalTokens` 为基准做归一化：`inputOnly = totalTokens ? totalTokens - output : …`；或在 `types.ts` 的 `TokenUsage` 上明确注释"input 是否包含 cache"，并在 `token-window.ts` 加 provider 判定表；补一个针对"input 含 cache"的单一真值测试。

### P1-7【实测】`restoreWindowStateFromEntries` 不具备分支过滤能力，`session_tree` 切换后会读到其它分支的窗口状态

- **位置**：`src/token-window.ts:86-171`（接收 `entries` 全量数组，遍历并取 `Math.max`）。
- **根因**：`entries` 若不是"当前活动分支"而是 session 全量条目，则第 143-145 行的 `Math.max` 会把**并行的另一条分支**上的 `windowNumber` 取过来；同时 `lastCompactionLeafId` 会被设置为另一分支上的 compaction entry id。后果：
  1. `windowNumber` 与本分支实际压缩次数不符（状态栏错误、去重逻辑错）；
  2. 若 `index.ts` 用 `lastCompactionLeafId !== currentLeafId` 判断"是否需要压缩"，则跨分支切换后该条件恒真或恒假，形成**切分支即压缩 / 永远不压缩**两种极端；
  3. `AsyncCompactor` 的候选校验（`AsyncCompactionSnapshot.branchEntryIds`，`types.ts:426-431`）若只比较 id 列表成员而未校验 `snapshotLeafId` 是否仍为当前叶，则过期候选可能被装到新分支上（**该风险点必须在 `async-compactor.ts` 中逐行核实**）。
- **修复建议**：签名改为 `restoreWindowStateFromEntries(activeBranchEntries, currentLeafId, model)`，并在入口断言 `entries` 为线性链（相邻 `parentId` 首尾相接）；`session_tree` 回调里必须重算 baseline 与 `windowNumber`，不能复用旧值。

### P1-8【实测】`types.ts` 的 `ContentPart` 兜底成员让整个判别联合失效

- **位置**：`src/types.ts:39-44`（`| { type: string; [key: string]: unknown }`）。
- **根因**：兜底成员的结构包含 `type: string`，因此 `part.type === "toolCall"` **不会**窄化到 `ToolCallContentPart`——TS 只能保证兜底类型，`part.id`、`part.arguments`、`part.thinking` 全部退化为 `unknown`。所有对 `toolCall`/`toolResult`/`thinking` 的协议处理（包括 P1-1 所说的裁剪器、`extractFileOperations`、`extractRetainedUserGoals`）都在**没有类型保护**的状态下运行，唯一的防线是手写 `typeof` 判断；一处漏判就是运行期 `undefined.arguments` 崩溃或静默生成畸形消息。
- **修复建议**：拆为 `export type KnownContentPart = Text|Image|ToolCall|Thinking;` `export type UnknownContentPart = {type: Exclude<string, …>} & Record<string, unknown>`，并提供 `isToolCallPart(p): p is ToolCallContentPart` 等守卫；在 `summarizer.ts` / `history-retention.ts` 中**只允许**通过守卫访问字段。

### P1-9【实测】`mergeConfigLayers` 用赋值写入任意键，`__proto__` 键会替换合并对象的原型

- **位置**：`src/config.ts:430-446`，危险赋值在第 443 行 `merged[key] = value`；`validateModelOverrides` 里的保留键检查（第 164-167 行）**只覆盖 modelOverrides 内部**，不覆盖顶层键。
- **根因**：`JSON.parse('{"__proto__":{"modelOverrides":{…}}}')` 会产生 **自有** `__proto__` 属性，`Object.entries` 能枚举到它；`merged["__proto__"] = value` 走 setter → 替换 `merged` 的原型。当前 `validateConfig` 全程使用 `hasOwn`（第 46-48 行及其所有调用点），**恰好**使注入值不会被采纳，所以这不是可利用的提权漏洞；但第 436 行 `isRecord(merged.modelOverrides)` 是**原型链读取**，若后续某一层显式提供 `modelOverrides`，被注入的原型对象会被 `{...previous, ...value}` 转成自有属性并通过校验——即保留键防护可被"两段式配置"绕过。
- **修复建议**：`mergeConfigLayers` 使用 `Object.create(null)` 作为容器或 `Object.defineProperty(merged, key, {value, enumerable:true, writable:true, configurable:true})`；对顶层 key 也加 `__proto__/constructor/prototype` 黑名单并 warn；第 436 行改为 `hasOwn(merged,"modelOverrides") ? merged.modelOverrides : undefined`。

### P1-10【待核实】`lastCompactionLeafId` 被赋值为 compaction entry 自身的 id，语义疑似错位

- **位置**：`src/token-window.ts:155`（`lastCompactionLeafId: entry.id`），类型 `src/types.ts:270`。
- **根因**：字段名是 "leafId"，但写入的是"压缩条目本身的 id"。若 `src/index.ts` 用它和 `ctx.sessionManager.getLeafId()` 比较以判断"本 leaf 是否已压缩过"，则二者**永不相等**（compaction entry id ≠ leaf id），压缩去重条件恒成立 → 每轮重复压缩。这是与 P0-2 并列的"重复压缩"第二入口。
- **修复建议**：确认语义。若需要"压缩发生时的叶 id"，应在 Pi 的 `session_before_compact` / `session_compact` 事件负载里取当时的 leaf（或 `firstKeptEntryId` 的父链末端）并持久化；若只是想存"最近一次压缩条目 id"，请把字段改名为 `lastCompactionEntryId`，避免下一位维护者按名字误用。

---

## 4. P2（改进建议 / 性能、可维护性、测试盲区）

### P2-1 配置读取是同步阻塞 + 无缓存
`src/config.ts:448-474` 每次 `loadCodexCompactConfig` 都 `readFileSync` 两个文件。若 `index.ts` 在 `turn_end`/`before_agent_start` 每轮调用（很可能，因为需要 `cwd` 相关的项目级覆盖），就是每轮 2 次同步磁盘 I/O，在 TUI 主线程上是可感知的卡顿。建议按 `(path, mtimeMs, size)` 做进程内缓存，或改为 `session_start` 读取一次并把 `sources`+`warnings` 缓存起来。

### P2-2 配置告警会重复刷屏
`validateConfig` 对每个非法字段各发一条 warning，`loadCodexCompactConfig` 又把它们拼接返回（第 632-633 行）。若上层每条 warning 都 `ui.notify`，一个写坏的配置文件会在**每轮**弹出 10+ 条通知。建议：warning 去重 + 按 `sources` 聚合为一条摘要，首次出现时详述，之后降级为计数。

### P2-3 `CodexCompactionDetails` 无界膨胀
`src/types.ts:409-423` 把 `readFiles` / `modifiedFiles` 全量写进每个 compaction entry 的 `details`。长会话下这会成为 session 文件里最大的字段，且每次压缩都会复制一份历史全量路径（O(n²) 存储增长）。建议：只存**增量**（`readFilesDelta`）+ 一个 `cumulativeFileCount`，或存 hash + 单独落盘索引；同时给数组加硬上限（如 200 项）并按 LRU 截断。

### P2-4 `Type`/运行时不匹配的"宽进窄出"
- `TokenUsage.totalTokens` 声明为必填（`types.ts:51`），但 `positiveOrZero(usage.totalTokens)`（`token-window.ts:175`）显然预期它可能是 `undefined`/`0`；建议改 `totalTokens?: number`，让类型反映现实。
- `SessionEntryLike.timestamp: string` 必填（`types.ts:153`），而 `token-window.ts:147-148` 专门做了 `typeof === "string"` 判断，说明现实里可能非 string。建议放宽为 `string | number` 并在 `token-window.ts` 统一解析（现在 `Date.parse` 对数字型 timestamp 会得到 NaN → `lastCompactionAt` 丢失）。
- `AssistantLikeMessage.content` 声明为数组，但 Pi 的某些自定义消息/错误消息可能是纯字符串 → 建议运行期先 `normalizeContent()`。

### P2-5 魔数与启发式缺少集中管理
`ESTIMATED_IMAGE_CHARS = 4800`（`token-window.ts:19`）硬编码在模块内，而 `charsPerToken` 之类的估算系数没有出现在可见代码里。建议把所有估算常量集中到 `token-window.ts` 顶部导出的 `ESTIMATION` 对象，并允许配置覆盖，便于按厂商校准——尤其是在 P1-6 的口径问题修复后需要重新标定。

### P2-6 测试盲区（测试文件未附，此处为应覆盖清单）
现有 75 个测试据称覆盖了功能路径，但以下用例**如果缺失，会正好掩盖上面每一条 P0/P1**：

1. **契约层**：`firstKeptEntryId = null` 的真实往返（构造 draft → 宿主 API → 回读 → 投影），断言上下文 token **确实下降**；
2. **裁剪器不变式**：构造包含 `assistant [text, toolCall(X), toolCall(Y)] + toolResult(X) + toolResult(Y)` 的消息，删除 Y 的 result，断言校验器**抛错**而不是发出 400；再覆盖 `thinking` 块被截断的场景；
3. **厂商矩阵**：Anthropic / OpenAI / Gemini / DeepSeek 四种 `api` 下 `tools` 为空、`tools` 非空但 `toolChoice:"none"` 的请求体快照测试（**注意：当前 mock 若只断言"函数被调用"，必然漏掉 400**，这是最大的 mock 理想化风险）；
4. **顺序矩阵**：`restoreWindowStateFromEntries` 对 `[custom, compaction]`、`[compaction, custom]`、`[compaction(no details), compaction(details:0)]` 的 `windowNumber` 期望值；
5. **分支隔离**：两条并行分支各自压缩后，切换 `session_tree` 断言 baseline/`windowNumber` 不串味；
6. **配置序关系**：`postTurn=90 & async=95`、`keepRecentTokens=500000 & window=200000`、`summaryOutputReserveTokens=8192 & maxTokens=4096` 三组"合法但致病"的输入必须被钳制并有断言；
7. **原型污染**：`{"__proto__":{"modelOverrides":{"a/b":{"autoCompactPercent":1}}}}` 不得改变最终 `config`；
8. **并发**：`AsyncCompactor` 飞行中触发 `turn_end` / `model_select` / `session_before_compact`，断言不产生重复压缩、候选被正确作废（`types.ts:425-439` 的 `snapshotLeafId` + `branchEntryIds` 必须在测试中被动过——例如 append 一条新消息后安装，断言 `valid=false`）；
9. **超窗极端输入**：单条 toolResult 即占满窗口；`dropOldestMessageGroup` 在"只剩一组且超窗"时必须**终止并返回明确失败**，而不是循环（对应 `maxOverflowDropRetries` 的退出条件测试）。

---

## 5. 亮点肯定

1. **配置校验的工程化程度高**：`config.ts:263-428` 的"逐字段解析 + 默认回退 + 人类可读 warning + 永不抛异常"范式，配合 `describeValue` 的 `try/catch` 序列化兜底（第 50-61 行），以及 `validateModelOverrides` 里显式的 `__proto__/constructor/prototype` 黑名单（第 164-167 行），说明作者是带着"配置是攻击面"的意识写的，不只是 happy path。
2. **持久化恢复的字段级容错设计正确**：`token-window.ts:98-129` 用 `hasValidBaselineField` / `hasValidSourceField` / `hasValidLastModelField` 三组"字段存在但值非法"的判定，把"字段缺失"与"字段损坏"区分开，并统一做了 baseline 与 source 的联动一致性（source 在 baseline 为 null 时强制置 null，第 123-129 行）——这类细节在同类扩展里几乎见不到。
3. **类型层与宿主解耦的取舍正确**：`types.ts:1-7` 明确声明"用结构化类型而非运行时 import 宿主包"，使核心逻辑可在 `node:test` 下直跑。这让上面提出的所有测试（尤其是厂商矩阵与顺序矩阵）在成本上可行——这是本项目能被严格测试的前提条件。

---

### 给作者的三条最高优先级动作

1. **先补源码再复审**：`summarizer.ts` / `async-compactor.ts` / `index.ts` 三个文件恰好承载了 P0-1、P1-4、P1-7、P1-10 的全部落点，在它们缺席时给出终评是不负责任的。请把这三份文件单独提供，我可以给出逐行结论。
2. **先修 `firstKeptEntryId` 契约与 `windowNumber` 单调性**：这两处各自都能独立造成"每轮重复压缩 + 计费翻倍"，且修复成本极低（改类型、加 `Math.max`）。
3. **给裁剪器加不变式断言再做发布**：一个 20 行的 `assertLlmMessageInvariants` 能消掉 P0-3 与 P1-1 的绝大部分 400，成本收益比远高于继续调 prompt。
