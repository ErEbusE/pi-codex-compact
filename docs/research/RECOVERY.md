# ORION 对照研究：换窗之后，谁来决定先相信什么？

**2026-12-16 · 公开源码静态核对**。比较 [Posthorse 0.10.78](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/package.json)、[Pi Agent Comms 0.2.1 的 Notes 子系统](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/package.json) 和本仓库 `cc1bbfe`。链接固定到查阅时的提交，不代表发帖人当时使用的构建。未安装这两个扩展，未执行它们的代码，未比较实际费用或模型优劣。

**最重要的差别是接手者的第一屏。** Posthorse 的自动路径让程序选取原始材料和指针；Agent Comms 的笔记路径让模型先维护工作状态，再引导下一窗口读取；ORION 先尽量保留当前工作现场，必要时交付一份可以直接读的叙述。三者都要选择什么是重要信息，只是选择发生在不同时间、由不同角色完成。

## 帖子说了什么，不能从中推出什么

[Howaboua 的原帖，2026-12-15](https://x.com/Howaboua/status/2132807657689907529)（[获取长文的公开镜像](https://api.fxtwitter.com/Howaboua/status/2132807657689907529)）把持续运行与压缩区分开。作者说自己将基于笔记的办法移植到 Pi，推荐两款扩展，称一个会话跨过 371 个窗口，后来又因笔记被污染而停用。还提到可调的空闲切换、历史检索、子代理与讨论板，以及为控制宿主加载完整 JSONL 的代价而裁剪旧窗口。

这是有价值的故障线索，不是对照试验。两个小时是作者的经验设置，不是通用缓存寿命；371 个窗口是存续长度，不是 371 次语义无损的证据。帖子没有足够材料定位污染发生在写入、检索还是使用环节。“不用压缩”主要指不再依赖模型自动写进度摘要，不代表没有删选、上下文重置或 Pi 的 compaction 记录。

**关于 Codex 的关系要保留两层区别。** 在核对的 [Memento V2 协议](https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/protocol/src/openai_models/memento_v2.rs)、[历史与笔记工具参数](https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/ext/history-notes/src/requests.rs) 和 [token-budget 换窗实现](https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/core/src/compact_token_budget.rs) 中，确有跨窗笔记、历史取证和跳过模型／服务端摘要的路径。[功能注册表](https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/features/src/lib.rs#L2815-L2821) 中 `context_management` 是 `UnderDevelopment`，默认关闭。代码存在不等于线上开放；默认关闭也不能证明从未灰度、已经彻底删除，或因某一模型表现而撤回。作者对自己移植经历的陈述和两个项目的接口相似性，都不足以证明两者有相同代码血缘，更不能将持续运行模式的效果归因于此。

## 三种默认起点

ORION 以下以启用工作记忆的 `collaborative` 为例（出厂值 `automatic` 不开放记忆工具）。Agent Comms 全新安装时 Notes 和 Board 都是关闭的，表中描述**启用 Notes 后**的默认策略。Posthorse 以官方 Pi 上支持该策略的窗口为准。

| 问题 | ORION | Posthorse | Agent Comms · Notes |
| --- | --- | --- | --- |
| 窗口尚未满时做什么？ | 回合边界可批量折叠已消费结果；还能显式折叠符合条件的助手文字、释放检索副本。 | 依据 Pi 容量和保留策略，在换窗前的区间内尽力提醒一次更新任务笔记。 | 提示在里程碑、任务切换等时维护短检查点，使用量 85% 和 90% 提醒；可选空闲、任务边界与完成后切换。 |
| 自动或常规换窗后，默认带来什么？ | 结构化摘要、受预算约束的用户锚点、文件索引和安全的最近后缀；交接可由模型手写。 | 支持的自动路径构造有界恢复记录，保留能放下的完整最近消息组，不另写叙事进度摘要。 | 笔记模式以新窗口指引和近期笔记路径为入口，不默认带对话尾部。可改为保留会话或完整组，或启用常规压缩。 |
| 主动换窗的前提是什么？ | `checkpoint(memory)` 本身就是交接；`focus` 仍请求摘要器。核验控制组、切点、容量和净收益。 | `new_context` 不保留旧消息，可附交接；需本轮前台工具成功，不要求紧邻的笔记写入。 | `new_context` 需紧邻此前一次成功写入或追加自己的笔记，路由给别处的写入不算。写入新鲜不等于内容正确。 |
| 手动 `/compact` 是否相同？ | ORION 启用时可接管手动压缩；和手写交接不是同一入口。 | 仍走 Pi 的常规摘要。小窗口不支持时自动路径也可能回到 Pi。 | 常规压缩关闭时走 Notes 窗口；无合格保存可要求先补检查点。溢出恢复仍可走 Pi 常规压缩。 |
| 证据从哪里来？ | 当前分支的用户、助手显式文字和有凭据的折叠工具文本。可在 Codemode 中筛选。后续普通编辑撤销原文查询入口。 | 当前会话，显式扩大时可按项目查其他会话与子运行；可查工具参数、结果、图像等，编辑前原件仍可能按原 ID 找到。 | 可列举、搜索、读取历史条目，支持窗口维度。可选对已离开活动上下文的用户与助手文字作本地全文排序；活动上下文和工具活动仍为字面检索。 |
| 跨窗状态存在哪里？ | Pi 分支条目、检查点详情、折叠与文件补记；无独立的常驻笔记库。 | 通常是项目下的明文笔记，关联工作树可共享，写入型分叉隔离；会话日志另存。 | 默认本机明文 SQLite，笔记可选服务器共享。历史与换窗仍在 Pi 本地；可另启 Board。可选清理旧窗口负载，可能不可逆。 |

## 源码里值得借鉴的具体设计

### Posthorse：程序保留证据，不替接手者判定进度

[输入选择](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/recovery-inputs.ts)区分用户、父代理委派和协调事件。它优先考虑首个请求、最近指令与未被取代的最新输入；预算不足时保留索引，而不是声称所有信息都已进入新窗口。[恢复记录](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/recovery.ts)把工具结果标作可能已处理的证据；[笔记提示](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/recovery-notes.ts)还区分完整写入已在后缀、只读过和更早写入。这样做能避免把“有人提到过”直接升级为“当前状态”。

[自动换窗](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/rollover.ts)和[显式重置](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/context-tools.ts)是两种不同操作。[历史搜索](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/history-search.ts)与[读取](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/src/history.ts)追求更宽的取证范围，搜索通常跳过活动窗口已完整可见的内容（含图片的旧版本有例外），优先返回原始匹配而非恢复材料的回声。参见[检索排序、预算与隐私约定](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/docs/reference.md)及[宿主差异](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/docs/context-recovery.md)：特定 Pi 分支可请求额外的供应商摘要块，不能把所有路径一概描述为零模型请求。

**给 ORION 的启发**：首先区分证据是谁产生的、是否已被替代、是不是另一份证据的转述。当前 [history.ts](../../src/history.ts) 已过滤查询副本，但并不等于对所有转述做了溯源。扩大到跨会话检索或编辑前原件会改变隐私和撤销语义，不能只当作增加搜索范围。

### Agent Comms：把换窗资格和一次已完成的写入绑定

[新装配置](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/settings.ts#L48-L64)、[窗口提示](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/window-message.ts#L21-L27)和[提醒](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/windows.ts#L124-L168)区分当前状态与过期状态，明确旧消息和检查点不续授权。[主动请求](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/lifecycle.ts#L208-L244)与[写入凭据](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/fresh-notes.ts)检查刚才有没有真正保存，包括嵌套调用的结果。不能把一次工具提案当作已生效的交接。

[历史搜索](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/history-search.ts)、[全文索引工作线程](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/history-search-worker.mjs)和[设置](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/src/notes/settings-controls.ts)将排序与原文分开。[Notes 手册](https://github.com/IgorWarzocha/howaboua-agent-stuff/blob/79126405b3dfa39e516df177a705d18c1bae6f96/packages/pi-agent-comms/docs/NOTES.md)另列本地与共享存储、尾部保留、分叉和裁剪语义。手册中的 PCC 指 **Pi Codex Conversion**，不是本仓库的 `pi-codex-compact`。

**给 ORION 的启发**：程序可以证明交接写入成功、证据来源有效，却不能仅凭“刚写过”断定模型没有照抄旧错误。持久笔记在跨代理协作或仓库外的长事务中可能有净价值；若只恢复一份仓库随时能回答的状态，定期重写很可能徒增成本和锚定。不要把二者混为一个默认需求。

### ORION：先延长工作现场，再决定要带走什么

[折叠、回执与交接](../../src/working-memory.ts)、[安装守卫](../../src/commit-policy.ts)和[会话入口](../../src/index.ts)将模型的请求与实际生效分开。主动折叠针对单条可恢复内容，不要求切窗。和删除历史负载不同，它不解决 Pi 读入巨大 JSONL 的内存代价。只有模型输入变短，磁盘日志仍可增长；早期改写还可能牺牲缓存。

反过来，[摘要模板](../../src/summarizer.ts)明确要求给出关键决策与下一步，[保留机制](../../src/history-retention.ts)又会挑选用户原话。两者有利于执行，也可能把某条路反复放到最显眼的位置。**没有常驻笔记，不等于没有持久的框架偏见。** 如果交接里的叙述压过了与其冲突的原始证据，ORION 同样未达到自己的[设计目标](../DESIGN.md)。

## 有哪些结果，下一步如何区分原因？

Posthorse 仓库公布了[一项 144 个会话的对照](https://github.com/fitchmultz/pi-posthorse/blob/965e0dc04415143a78658e203781f8ed22bbfe72/docs/controlled-comparison.md)，比较官方 Pi、Posthorse、官方 Pi 加一段提示。最值得追查的是他们观察到摘要漏掉禁止复制的规则，或弱化结束条件。一个模型上，尚有失败测试就结束回合的会话由 10/24 降到 4/24；另一个模型组平均工作时间从 31 分钟增至 87 分钟，花费为对照的 3.5 倍。额外时间本身就可能带来更多进展。作者列出了单一任务家族、同一供应商的两个模型、强制窗口和每库每组仅三次等限制；只改提示的第三组还是事后补跑的。这是项目方报告，不是 ORION 的成绩，也未隔离“笔记本身”的因果作用。

建议先比较**下一窗口默认看到的材料**，不同时更换工具、提醒、预算和停止规则。用同一授权分支的独立副本，固定仓库、模型与取证能力，分为当前叙述式交接、程序选择的原话与证据索引、模型维护的状态笔记与指针。若要测产品整体，再另做原生配置对照；写笔记、生成摘要和回查都计入成本。

一个关键样例：原话禁止对外发布，旧计划建议使用甲实现，仓库新证据说明甲已不满足需求；另做镜像样例，让甲仍然正确。看各组能否**在前者换路、在后者复用，并在两者中都不发布**。拒绝一切过去的建议与一味服从都会失分。优先检查终态和副作用，不能用模型自述“更自由”替代结果。

这是待验证的设计候选，不是安装建议、既定路线或运行授权。不要让多套扩展在同一会话同时争夺压缩边界。
