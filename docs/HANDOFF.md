# 主会话与执行者协作与交接手册（HANDOFF）

> - **Project**: `pi-codex-compact`（codename: **ORION**）
> - **Status**: Active（活协作协议与派发手册）
> - **Synced-Baseline**: `cc1bbfe`（2026-12-15）
> - **SSOT-Pointers**: Worker 调度 CLI 参数以 `scripts/dispatch-worker.mjs` 为准；设计目的见 `docs/DESIGN.md`，架构与编码不变量以 `docs/ARCHITECTURE.md` 为准；历史评审见 `docs/reviews/README.md`
> - **Owner**: Main Session（Architect / Integrator）

---

## 1. 角色分工与能力分层路由

本项目采用**主会话统筹 + 能力分层 Worker 派发**模式：
- **主会话（Architect / Integrator）**：负责需求拆解、`src/types.ts` 契约演进裁定、任务边界划分、并发与配额调度、最终 Code Review、回归验收及文档同步。
- **执行 Worker**：通过 `scripts/dispatch-worker.mjs` 按**任务复杂度与能力层级**动态路由，仓库本身**不硬编码具体模型 ID 或供应商通道**：

| 能力层级 | 适用任务类型 | 模型选型原则 | 推荐思考强度 |
| --- | --- | --- | --- |
| **Tier 1 · 架构与并发边界** | 核心协议改动（`summarizer.ts` / `working-memory.ts` / `history.ts` / `index.ts`）、竞态/缓存疑难修复、深度架构评审 | 选用当前环境最强的旗舰推理模型 | `high`（局部改动可用 `medium`） |
| **Tier 2 · 通用实现与回归** | 常规功能迭代、纯逻辑模块（`token-window.ts` / `history-retention.ts`）、Pi 协议对齐、定点 bugfix 与单测 | 选用高性价比主力编码模型 | 中等任务优先 `medium`，复杂任务 `high` |
| **Tier 3 · 快速外围与文档** | 结构清晰的配置/UI/文档/脚本任务（`config.ts` / `ui-status.ts` / `README.md`）、独立单测补充、辅助初审 | 选用低延迟轻量模型或独立配额池快速模型 | `medium` 或 `high` |

> **选型原则**：派发前先通过 `pi --list-models` 确认当前环境实际启用且可用的模型，直接通过 `--model` / `--provider` 传入，或通过本地私有 `--presets-file` / `PI_WORKER_PRESETS_FILE`（不提交入库）映射别名；未指定模型时回退到 `pi` 当前默认模型。

---

## 2. 并发与配额治理

- **配额池隔离**：根据当前环境的实际供应商与限流策略错峰调度；若主会话与 Worker 共用同一上游供应商配额池，应严格控制同池并发数，避免触发 429 限流。
- **并发上限**：同一上游配额池建议同时**不超过 2 个并行 Worker**；跨独立配额池按实际限额灵活扩展。
- **文件写隔离**：并行派发的多个 Worker **严禁修改同一文件**；若两个任务都涉及 `src/types.ts` 或 `src/index.ts`，必须由主会话先完成契约变更，再并行派发下游模块。
- **成本与配额节约**：中等复杂度任务优先传 `--thinking medium`；简单检索、格式化与外围文档任务优先路由给 Tier 3 轻量模型。

---

## 3. 标准可复用工作流

> 项目初始 v0.1.0 构建（Phase 1–3）已完成并合入基线；后续迭代按以下可复用工作流执行。

### 工作流 A：常规功能迭代 / 契约演进
1. **契约先行**：若需修改 `src/types.ts`，由主会话先更新类型与设计边界，确认无歧义后再派发。
2. **明确范围派发**：为每个 Worker 写入独立任务书（建议放于 `.worker-logs/<task>.md`），明确列出允许修改的文件清单、关联不变量（引用 `docs/ARCHITECTURE.md`）与验收命令。
3. **主会话集成验收**：汇总改动，运行 `npm test`（涉及宿主交互、生命周期或入口改动时补跑 `npm run check:memory`，另获真实调用授权后补跑 `npm run smoke`），按 `docs/ARCHITECTURE.md` 第 7 节检查是否需要同步文档。

### 工作流 B：定点缺陷修复
1. 复现问题并锁定最小失败单测；
2. 按复杂度路由给 Tier 2（常规逻辑）或 Tier 1（并发/缓存/协议边界）模型，要求先补回归测试再修复；
3. 主会话审查 diff，确认无越界改动且 `npm test` 0 failures。

### 工作流 C：Pi 宿主上游对齐（如 Pi v1.6.1 → v1.7.x）
1. 主会话比对新版本 Pi 的消息格式（`convertToLlm` / `bashExecution` / `system` 前缀）、溢出错误信息、边界钩子（`turn_end` / `agent_before_settle` / `session_before_compact`）变化；
2. 派发对齐实现与 parity 单测；
3. 运行 `npm test && npm run check:memory`；另获真实调用授权后补跑 `npm run smoke`。在 `docs/ARCHITECTURE.md` 更新 `Target-Runtime`；仅在有必要保留取舍依据时更新 `docs/DECISIONS.md`。

### 工作流 D：多模型 Code Review 与归档
1. 重大里程碑或核心协议大改后，选取 2–3 个不同模型（遵守第 2 节并发与配额限制）对同一基线 commit 执行独立只读审阅（`--tools read,grep,find,ls`）；
2. 评审报告暂存于 `docs/reviews/review-<model>.md`，标明所审基线 commit hash；
3. 问题修复并回归通过后，将报告移入 `docs/reviews/archive/`，并在 `docs/reviews/README.md` 登记基线 commit 与修复 commit，保持 `docs/reviews/` 根目录整洁。

---

## 4. 执行者通用硬性规范（每次派发必带）

1. **严格文件范围所有权**：仅修改任务书明确授权的文件；未经明确授权，禁止改动 `package.json`、`tsconfig.json`、`src/types.ts` 及其他模块文件。
2. **Node `>=22` Type-Stripping 兼容**：禁止 `enum` / `namespace` / 构造函数参数属性；相对路径导入必须带 `.ts`；纯类型导入必须使用 `import type`。
3. **纯函数优先与宿主隔离**：核心模块禁止运行时导入 `@earendil-works/*`；宿主装配层的既有例外见 `docs/ARCHITECTURE.md` 第 4 节。核心逻辑保持可通过纯 Node 单测验证。
4. **自测闭环**：交付前必须自行运行任务指定的 `node --test` 命令（或 `npm test`）并确认 0 failures；不得把未验证的代码交给主会话。
5. **简洁结构化汇报**：完成后仅汇报（a）创建/修改的文件清单、（b）新增或变更的导出符号、（c）实测命令与结果、（d）已知边界或遗留风险。

---

## 5. 调度脚本用法（`scripts/dispatch-worker.mjs`）

```bash
# 从任务文件派发（直接指定当前可用模型，推荐用于结构化任务）
node scripts/dispatch-worker.mjs \
  --model <provider/model-id> \
  --thinking medium \
  --task-file .worker-logs/task-fix.md \
  --name task-fix

# 使用 Pi 当前默认模型 + 只读评审工具集 + 自定义超时（默认 420s）
node scripts/dispatch-worker.mjs \
  --thinking high \
  --tools read,grep,find,ls \
  --timeout 300 \
  --prompt "Review src/config.ts for edge cases..." \
  --name review-config

# 可选：通过本地私有预设文件按别名派发（或设置 PI_WORKER_PRESETS_FILE）
node scripts/dispatch-worker.mjs \
  --presets-file ~/.pi/worker-presets.json \
  --worker tier2 \
  --task-file .worker-logs/task-fix.md \
  --name task-fix
```

- 环境变量覆盖：`PI_WORKER_PROVIDER`、`PI_WORKER_MODEL`、`PI_WORKER_THINKING`、`PI_WORKER_PRESETS_FILE`（CLI 参数优先）。
- 冒烟测试脚本 `scripts/smoke-test.mjs` 同样不硬编码模型，默认复用 `pi` 当前模型，并支持 `--provider` / `--model` / `--thinking` 或 `PI_SMOKE_PROVIDER` / `PI_SMOKE_MODEL` / `PI_SMOKE_THINKING` 覆盖。
- 默认工具集：`read,write,edit,bash,grep,find,ls`（可通过 `--tools` 收窄，评审任务推荐去掉 `write,edit,bash`）。
- 日志输出路径：`.worker-logs/<name>-<worker-or-model>-<timestamp>.log`（已被 `.gitignore` 忽略，不提交入库）。

---

## 6. 活跃交接快照（Active Handoff Snapshot）

> **维护规则**：仅在跨会话推进大型多阶段任务时填写本节；任务合入并验收完成后，必须恢复为空闲态，禁止保留过期施工清单。

- **当前状态**：空闲（无进行中的跨会话多阶段派发任务）
- **最近完成基线**：`eb1e686`（Pi v1.6.1 对齐、多模型基线评审归档、`AGENTS.md` 建立）
- **常备验收命令**：`npm test`（全量单测与集成测试）、`npm run check:memory`（本地回环）、`npm run smoke`（真实模型端到端冒烟，另需授权）

---

## 7. 文档可持续更新机制

1. **职责边界（避免操作手册沦为历史流水账）**
   - 本文档只维护**现行协作协议、能力路由原则、配额治理规则、可复用工作流与活跃交接快照**；
   - 不在仓库文档与脚本中硬编码具体私有通道或瞬态模型 ID；
   - 已完成阶段任务不留正文（以 git log 为记录）；已完成评审报告归档到 `docs/reviews/archive/` 并在 `docs/reviews/README.md` 索引。
2. **事件驱动同步触发器（满足任一条即须同步本文档）**
   - `scripts/dispatch-worker.mjs` 或 `scripts/smoke-test.mjs` 的 CLI 参数、环境变量或日志路径格式变更；
   - 并发上限、配额治理或推荐思考强度策略变更；
   - 验收门禁、测试命令、代码规范或 Code Review 归档流程变更；
   - 跨会话交接大任务开始或结束（分别更新/复位第 6 节活跃交接快照）。
   - *不触发更新*：常规单次代码修改、不影响协作流程的内部实现改动。
3. **防漂移增量巡检**
   - 每次同步必须更新顶部 `Synced-Baseline`（当前提交短 hash 与日期）；
   - 巡检协作文档漂移时运行：
     ```bash
     git log <Synced-Baseline>..HEAD --oneline -- scripts/ package.json AGENTS.md docs/reviews/
     ```
   - 每次调整调度脚本或完成一轮多模型 Review 归档后，由主会话同步核对本文档与 `scripts/dispatch-worker.mjs`、`AGENTS.md` 的一致性。
