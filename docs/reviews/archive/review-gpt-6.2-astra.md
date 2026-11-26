<!--
Project: pi-codex-compact (ORION)
Reviewed Commit: 405e114091ac18de2913112f3671cf7b131020a9 (405e114)
Reviewer Model: gpt-6.2-astra (thinking: high)
Reviewed Date: 2026-11-25
Status: Archived (baseline review; findings addressed in 6e339d8)
-->

> **Reviewed Repository State:** `405e114` (`405e114091ac18de2913112f3671cf7b131020a9`)  
> **Model:** `gpt-6.2-astra` (`high`)  
> **Status:** Archived (baseline findings addressed in `6e339d8`)

---

**1. 总体评价**

**评分：5/10，不建议按默认配置发布。** 最严重的问题是摘要覆盖范围与实际移出上下文的范围不一致：一次“成功”的压缩就可能让后续 agent 看不到关键工具结果，而不是显式失败。后台任务自身有代际保护，但这个保护没有覆盖等待候选的事件处理器，也没有覆盖同步摘要到提交之间的状态变化。本报告基于题附全部 8 个源码文件进行只读审计；当前没有文件读取或执行工具，未能独立读取 `test/`、`docs/DESIGN.md` 或 Pi 1.6.0 上游，也未运行所述 75 个测试，因此下文将源码可证的缺陷与必须通过宿主验证的风险分开。

**2. P0（严重缺陷）**

1. **超窗重试可以提交一份从未看过被压缩内容的摘要。** `src/summarizer.ts:711`、`:755`、`:777`、`:803`；`src/index.ts:265`、`:310`。设历史为 `[旧用户请求，大工具结果所在的调用组，近期对话]`。主路径超窗后从头删除消息组，直到模型可能只看到本来就要保留的近期对话；成功后仍按**原计划**的 `firstKeptEntryId` 提交。旧工具结果既不在新摘要输入中，也不在保留后缀中；文件名和用户目标不能恢复结果中的测试结论。这是活动上下文丢失，不是原始会话日志被删除。**修复：**用 entry ID 跟踪每次请求覆盖的区间；超窗时分段总结待移除区间，再合并摘要。任何既未覆盖又未保留的区间都应阻止提交。
2. **快照后的 `context_edit` 不会使旧摘要失效。** `src/async-compactor.ts:90`、`:104`；`src/index.ts:361`、`:619`。后台摘要生成后，对快照中的用户消息追加删除或替换记录，快照前缀 ID 完全不变，尾部也没有 `compaction`，候选仍判有效。若目标消息即将被压缩，保留 edit 记录不能修改已经生成的摘要；被纠正的结论乃至被移出上下文的敏感文本都可能重新出现。**修复：**至少拒绝尾部存在针对快照内容的 `context_edit` 的候选；同步摘要完成后也要复核投影版本。回归断言应检查最终模型输入不含旧文本，而不只是检查 edit 条目仍在。
3. **异步 retain-none 可能保留孤立的工具结果。** `src/async-compactor.ts:139`、`:142`、`:150`；`src/history-retention.ts:208`。例如快照末尾是 assistant 工具调用，新增后缀是 `[不产生消息的 custom entry, toolResult]`。算法只看第一条**原始 entry**是不是 `toolResult`，因此把 custom ID 作为保留起点；投影后的第一条实际消息却是没有对应调用的结果。下一次正常模型请求可能被严格 provider 拒绝；总结器自己的 sanitizer 不保护该请求。**修复：**对安装后的完整投影按 `toolCallId` 校验，必要时回退到发起调用的 assistant；找不到唯一匹配就拒绝候选。应覆盖并行调用以及插入 metadata 的情形。

**3. P1（重要缺陷）**

1. **`agent_before_settle` 可无限等待，取消后还可能用旧分支重新开始同步压缩。** `src/index.ts:844`、`:888`、`:891`、`:921`；`src/async-compactor.ts:279`。等待没有超时；若 provider 不响应 abort，settle 也不返回。即使任务响应取消并返回 `null`，后续仍沿用等待前的 `branchEntries`、`projection`、`currentModel`；校验候选时用的 `modelKey` 同样是旧值。**修复：**等待应有超时并响应宿主取消；每次 `await` 后重读 session、模型、分支和启用状态。代际变化时直接退出旧 handler，不应把取消当作“改用同步”的信号。
2. **`isCompactingLocally` 不是互斥锁，同步结果也没有提交前校验。** `src/index.ts:662`、`:698`、`:775`、`:802`、`:811`。`turn_end` 检查该标志，但 `session_before_compact` 无条件置位；两者重叠时，先结束的一方会把另一方仍占用的标志清零。`session_tree`、`model_select` 只取消后台任务，无法使正在生成的同步结果失效。实际重叠是否被 Pi 串行化尚未核实。**修复：**三个入口共用带 owner 的任务令牌，只有 owner 可以释放；返回草稿前比较 session、模型和分支版本。
3. **窗口编号先于提交推进；新基线则只存在内存。** `src/index.ts:327`、`:347`、`:703`、`:713`、`:735`；`src/token-window.ts:433`。构建 `BoundaryResult` 就修改 `windowState`，草稿若被拒绝或替换，内存窗口仍然前进；若宿主也为该草稿发出 `session_compact`，则会双增，这一点不能仅凭扩展代码断言。反过来，首次记录 server baseline 后不持久化，恢复分支时可能只读到 `null`；此时 `body_after_prefix` 每次以当前 active 值作基线，增长量恒为零，直到下一份 usage 到来。**修复：**以已提交 compaction ID 幂等推进窗口；持久化首次有效基线，或按该窗口首条有效 usage 重建。
4. **模型降档并不保证在小模型首次请求前压缩。** `src/index.ts:536`、`:547`、`:588`、`:649`；`src/token-window.ts:512`。非空闲切换只保存旧模型，`before_agent_start` 再次确认超限后也只通知，不执行或等待压缩。空闲路径设置 pending 后发出 `ctx.compact()`，未处理“请求未进入 hook”的情况；进入 hook 后又在摘要成功前丢弃旧模型。另外，body 模式下这里把总 token 与净增长上限直接比较，会误触发。**修复：**拆分“目标模型容不下”和“净增长已达阈值”，按宿主支持的完成/失败回调管理降档请求，确保首次小模型请求有明确可验证的前置条件。
5. **可重复压缩旧摘要而不移除任何新消息。** `src/history-retention.ts:382`、`:434`；`src/index.ts:338`、`:713`；`src/config.ts:131`；`src/token-window.ts:446`。防重仅检查末条是否为 compaction，但扩展自己会在其后写 custom 窗口记录。只要有 `previousSummary`，即使 `compactedEntries` 没有消息仍会生成计划；绝对阈值 `0` 又是合法配置，故后续边界可反复发起付费摘要。源码能证明重复触发条件，不能证明 Pi 在同一事件内死循环。**修复：**没有新增可压缩消息时直接返回；定义零阈值语义，并对同一有效投影去重。
6. **“同前缀”既不保证命中缓存，也不保证请求协议有效。** `src/index.ts:102`、`:104`、`:111`；`src/summarizer.ts:420`、`:444`、`:571`、`:738`、`:846`。工具按 `getAllTools()` 顺序重建而非按原请求顺序，缺 schema 时还会造出 `{}`；去头后可由 assistant 开场，追加指令可形成连续 user，纯 thinking 消息会保留，重复调用 ID 又被 `Set` 合并。fallback 即使没有 tools 也发送 `toolChoice: "none"`。这些形态是否变为 400 取决于最终适配器，不能笼统认定 Anthropic、OpenAI、Gemini、DeepSeek 行为相同。**修复：**复用宿主最终请求构建器；缺少有效 schema 时不要伪造工具，无工具 fallback 省略 tool choice；分别检查四类适配器的最终载荷，用真实 `cacheRead` 对照验证缓存效果。
7. **事前预算不是实际请求预算，fallback 也没有总大小上限。** `src/summarizer.ts:489`、`:515`、`:713`、`:738`、`:828`；`src/index.ts:230`。估算不含工具 schema 和即将追加的指令，旧摘要还可能同时出现在历史和指令中；`summaryOutputReserveTokens` 没有转换为调用的输出上限。单条超大 user 消息无法再去头，序列化后仍原样发送。小工具结果若比占位符短，替换甚至会增大输入。循环本身有界，主要失败模式是连续超窗后无法压缩。**修复：**按最终请求预算，约束实际输出，只做正收益替换；对单条大输入分块摘要。
8. **按模型降档后，生成模型的保留预算可能让产物仍塞不进目标模型。** `src/index.ts:254`、`:258`、`:647`。触发判断按新模型，构造保留计划却按旧模型解析 `keepRecentTokens`。例如旧模型保留 32k、新模型窗口 16k，即使摘要成功，后缀本身仍可能超窗。**修复：**生成能力使用旧模型，后缀、目标锚点和最终上下文预算使用新模型；提交前检查“系统提示＋工具＋摘要＋后缀”能否容纳。

**4. P2（改进建议、性能与测试盲区）**

1. **把 Pi 1.6.0 契约做成发布门禁。** `src/types.ts:156`、`:336`；`src/index.ts:223`、`:239`、`:331`、`:628`、`:680`、`:728`。`null as unknown as string` 在运行时仍是 `null`，不能证明 hook 接受 retain-none；同样，`await stream` 不等价于从 Promise 解出的 stream 再取 `.result()`。建议用 `import type` 对真实 `CompactionEntryDraft`、`BoundaryResult` 和各事件做编译期检查，并用真实宿主验证两种压缩入口的 retain-none 持久化与 reload、已有 drafts 的合并语义、`session_compact` 发出次数、`streamSimple` 返回形态及工具 schema。仅捕获 handler 返回对象的 mock 无法验证这些行为。
2. **为投影做差分测试，而不是只验证自建投影自洽。** `src/history-retention.ts:98`、`:112`、`:129`、`:153`、`:386`、`:440`。实现把最新 compaction 放到首位、跳过保留区 system，只在选出的 entries 上收集 edit；`isSplitTurn` 算出后也未用于总结指令。建议将含连续两次压缩、跨边界 edit、system 更新、split turn 的同一分支分别交给 Pi 原生投影和扩展，逐条比较消息、顺序和来源 ID。未对照上游前，这些分支不能宣称语义等价。
3. **目标锚点和文件清单可能静默失真。** `src/history-retention.ts:215`、`:269`、`:309`、`:355`、`:478`、`:490`。正文仅提到 `<read-files>` 就会阻止写入完整新清单；合法 `<summary>` 开头的用户请求会被跳过；长目标只保留头部，末尾约束丢失。文件追踪把失败的写调用也算作已修改，未知带 path 的工具一律算读取，原样拼接的换行路径还会破坏清单边界。**修复：**按来源而非正文标签识别元数据，结构化保存并统一转义渲染；长目标保留首尾，文件操作区分尝试与成功。
4. **配置分层与最终校验不一致。** `src/config.ts:419`、`:437`、`:654`。项目层覆盖同一模型的一个字段会替换全局该模型的整组设置；百分比约束只在应用模型 override 前校验，最终有效配置可违反刚检查过的约束。**修复：**按模型、按字段合并，在最终有效配置上统一校验；测试应断言最终值而非只检查解析结果。
5. **长会话反复全量投影，取消后还保留旧 ctx。** `src/index.ts:185`、`:423`、`:739`、`:845`；`src/async-compactor.ts:226`、`:301`；`src/ui-status.ts:46`。同一轮的策略判断和多个状态刷新会反复遍历分支，关闭状态栏也只是在计算后不显示；`cancel()` 未清空闭包 `lastOnStateChange`，后续生命周期事件仍可刷新旧 ctx。**修复：**同一分支版本复用投影和计数，纯 UI 刷新复用已有状态，取消后释放回调。上述测试建议是需要核实的验收项，不是对未见的 75 个用例作覆盖率断言。

**5. 亮点肯定**

- `src/async-compactor.ts:231` 同时检查 abort 和 generation；即使旧 provider 忽略中止后迟到返回，也不会由后台生产者覆盖新候选。
- `src/token-window.ts:343` 会使早于 compaction 或 `context_edit` 的 assistant usage 失效，避免用旧窗口计量直接触发新窗口压缩。
- `src/summarizer.ts:770`、`:867` 在两条总结路径上都拒绝 `stopReason: "length"`，没有把明确截断的输出当作完整交接摘要。
