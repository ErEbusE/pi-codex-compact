# ORION 对照研究：谁看到了什么，谁决定下一步？

**2026-12-17。** 公开材料与固定版本源码的静态研究。下文的实验成绩均为作者报告，未在 ORION 复现。ORION 没有上线第二个模型、常驻笔记或战略调度器。

[问题认识](COGNITION.md)讨论同一观测为何会引出不同的问题；[换窗对照](RECOVERY.md)讨论哪些材料先进入下一窗口。引入另一个模型仍有这两个问题：**它能看到哪些证据，又在看到证据之前接受了谁的解释？**

## MiniMax Advisor：把执行和阶段性复核分开

[设计者的文章](https://x.com/yujiachen_y/status/2129119869828579500)记录了一个具体失败：主模型拿三年人口增幅排除了一个州，继而放弃了整个搜索方向。另一条轨迹中的顾问建议比较邻州数据和建筑年份，改查年度公报。原有的检索材料不一定少，推断却跳过了“题目与统计量的时间范围是否一致”。

对照公开实现 `787f87a`：

- [按需工具](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-tool.ts#L44)无参数，不另授文件或命令权限；[材料构建](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-capture.ts#L62-L80)复用主请求的系统提示和模型投影，并非直接读取整个会话文件。长历史可能被裁剪。
- [周期检查](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-review.ts#L183-L215)在合适的主调用前运行，[默认间隔](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/shared/src/advisor-call.ts#L65)为 10 个助手步骤；[中途提示](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-review.ts#L97-L130)要求只提出当前值得处理的实质问题，否则返回 `NO_CONCERNS`。即使界面安静，[中途无意见也可能形成一条确认消息](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-review.ts#L517-L525)，通过[非用户身份的标记](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-review.ts#L549-L560)进入历史。[收尾检查](https://github.com/MiniMax-AI/minimax-code/blob/787f87af8420e55fb7f3c51e254db696e6eb3ab2/packages/local-runtime-v2/src/application/session/advisor-review.ts#L225-L258)则在无意见或评审失败时不追加追问。
- 注入文案明确说意见不是用户指令，也反复称对方是 “a stronger reviewer model”。**不授予操作权限，并不等于不暗示判断权威。** 这段措辞是否使接收者更常接受错误意见，源码回答不了。

文章报告：27 项修复中，基础执行、加周期复核、旗舰独立分别通过 12、16、19 项。早期检索快照的 95.6% 降幅只指旗舰**输出量**，不是全部输入、总成本或修复任务成绩。中途复用最终验收提示时，1,651 次只有 3 次没有意见；专用提示上线后，检索与代码任务的无意见率分别为 23%、59%，同组 96 个检索任务的通过数从 30 变成 43。不同快照、任务及比较组不能拼成一次消融。

对 ORION 最有价值的是最后一组比较：**工作中尚未完成和工作结束时遗漏同一项要求，意义相反。** 如果接手者看不到工作处于哪个阶段，再强的复核也可能催促错误的动作。顾问收益也不能证明跨实验室讨论有效：这里没有隔离异构性、额外算力与交流本身。

## COMPASS：把改变策略和重新组织材料联系起来

[ACL 2026 原文](https://aclanthology.org/2026.acl-long.152/) · [PDF，算法 1–2、表 1–3、附录 B、D、E](https://aclanthology.org/2026.acl-long.152.pdf)

内循环执行任务、取回观测；外循环判断是继续、换路、核实还是结束，并在阶段边界重组上下文。执行者、监测者和上下文整理者分工。触发条件包含认识或策略改变，不仅是空间用尽。附录 D 还解释了为何同一阶段应尽量保持稳定前缀：与频繁改写计划的迭代基线相比，作者测得约 41% 对 9% 的输入缓存命中率。不是对所有服务或 ORION 的预测。

**下一步需要的东西，未必下一窗口还需要。** 附录 B.2 的示例简报含任务、近期证据、约束与纠正、未决项、下一步和工具建议；`AppendNote` 只抽取中间三项并记录轮次。示例提示不是所有评测的精确部署配置，也不是跨会话常驻数据库的必要性证明。§5.2 还分别并行采样完整轨迹、战略判断或上下文选材：即使不改变执行模型，选择证据本身也有探索空间。

表 3 的 BrowseComp 消融：

| 条件 | Pass@1 | 总 tokens |
| --- | ---: | ---: |
| 完整系统 | 35.4% | 185K |
| 移除战略监测者 | 15.2% | 85K |
| 移除上下文整理者 | 26.4% | 156K |
| 换用较小的上下文整理者（非专门微调版） | 31.8% | 212K |

预算不等，不能把差值全归因于某组件。研究以检索、问答为主，战略指标由模型裁判估计。论文示例甚至要求执行者不自行评价全局进度。对于另一代模型、真实代码仓库和有人随时介入的会话，**战略判断是否应外置必须重测**。不能用旧模型的局限强制新模型分工，也不能凭模型更新断言旧风险消失。

一个证据边界：附录 E.3 的核查示例正确指认了裁判，却在 “Confirmed” 后给出爱尔兰 1–0 罗马尼亚。[比赛记录](https://www.rsssf.org/tables/90full.html)载明加时后 0–0，点球 5–4。原题问哪两队，答对不代表每条支持性事实都对。这只说明示例的局限，不推翻整体成绩。类似地，工具名是 verify、用途写“核查”、执行退出码为零，都不足以证明某一命题。

## ORION 的不同问题：讨论什么时候比再试一次更好？

[多模型讨论](https://arxiv.org/abs/2305.14325)在部分任务有益；[策略对照](https://arxiv.org/abs/2311.17371)没有发现其稳定超过自一致性与独立集成；[错误相关性研究](https://arxiv.org/abs/2506.07962)提示不同来源并不保证独立犯错。跨实验室是候选采样方式，不是互补性的定义。

**资源安排可以不对等，评价观点的证据标准应一致。** 保留执行归属与授权边界；可先让双方看到原始委托、约束、操作事实和相同可取证范围，不先展示解题结论。随后交换公开观点、出处和不确定性，允许无补充、保留分歧、回查遗漏的原文。没有必要指定谁教谁、要求反对或传递内部推理。若要介入，优先选择能区分两种解释的现实检验。

这也可能失败：独立视图可能漏掉执行历史中最关键的线索，或者让两方重复昂贵调查。与完整历史评审、独立采样做对照，见[待检验假设](HYPOTHESES.md)。不要把候选协议写成每个任务都必须经历的步骤。
