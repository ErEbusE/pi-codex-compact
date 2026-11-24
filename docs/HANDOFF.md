# 主会话与执行者交接文档（HANDOFF）

## 1. 角色与模型分工

本项目由主会话（架构师 / 统筹 / 最终验收）通过 `scripts/dispatch-worker.mjs` 调度以下三个执行模型协作完成：

| 别名 | Pi 调用参数 | 模型特性 | 负责任务 |
|---|---|---|---|
| `neon` | `--provider magpie --model google/models/gemini-4-neon --thinking high`（可选 `medium`） | 最聪明、架构与并发边界推理最强，成本最高 | **任务 B**（`summarizer.ts`）、**任务 C**（`async-compactor.ts` + `index.ts` + 集成测试）、最终架构审阅与疑难修复 |
| `hydrogen` | `--provider magpie --model google/models/gemini-4-hydrogen --thinking high`（可选 `medium`） | 速度很快、代码质量高、性价比均衡 | **任务 A**（`token-window.ts` + `history-retention.ts` + 单元测试） |
| `flash` | `--provider magpie --model opencode-go/deepseek-v4.1-flash --thinking high` | 最便宜、生成快、适合结构清晰模块 | **任务 D**（`config.ts` + `ui-status.ts` + `config.test.ts` + `README.md`） |

## 2. 执行阶段与依赖顺序

### 并发与限流约束（重要）
- 主会话本身与 `neon` / `hydrogen` 均属于 Google Gemini 供应商配额池。**同一时间严禁并行启动多个 Google 模型 worker**（`neon` 与 `hydrogen` 必须严格串行）；仅允许最多 1 个 Google worker 与 1 个非 Google worker（如 `flash` = `opencode-go/deepseek-v4.1-flash`）并行。
- 对中等复杂度任务优先给 `hydrogen` 传 `--thinking medium` 以提升速度并节约配额。

### Phase 1：纯逻辑与外围模块
所有模块严格遵循主会话已定死的 `src/types.ts` 契约，互不写同一文件（Google worker 串行执行）：

1. **Worker 1 (`hydrogen`, thinking=`high`) → 任务 A**
   - 写入文件：`src/token-window.ts`, `src/history-retention.ts`, `test/token-window.test.ts`, `test/history-retention.test.ts`
   - 验收命令：`node --test test/token-window.test.ts test/history-retention.test.ts`
2. **Worker 2 (`neon`, thinking=`high`) → 任务 B**
   - 写入文件：`src/summarizer.ts`, `test/summarizer.test.ts`
   - 验收命令：`node --test test/summarizer.test.ts`
3. **Worker 3 (`flash`, thinking=`high`) → 任务 D**
   - 写入文件：`src/config.ts`, `src/ui-status.ts`, `test/config.test.ts`, `README.md`
   - 验收命令：`node --test test/config.test.ts`

### Phase 2（依赖 Phase 1）：异步预压缩与扩展入口集成
4. **Worker 4 (`neon`, thinking=`high`) → 任务 C**
   - 写入文件：`src/async-compactor.ts`, `src/index.ts`, `test/async-compactor.test.ts`, `test/extension-integration.test.ts`
   - 验收命令：`npm test && npm run smoke`

### Phase 3：主会话统一 Code Review、缺陷修复与终验
- 主会话检查全量测试、静态检查、真实 `pi -e ./src/index.ts` 冒烟验证、边界场景回归；
- 如发现局部 bug，按复杂度指派 `hydrogen` 或 `neon` 定点修复。

## 3. 执行者通用硬性规范（每次派发必带）

1. **禁止修改未授权文件**：不要改动 `upstream/`、`package.json`、`tsconfig.json`、`src/types.ts`（除非任务明确要求，否则严格遵守 `src/types.ts` 既有类型）。
2. **Node 26 Type-Stripping 兼容**：禁止 `enum` / `namespace` / 参数属性；相对导入必须带 `.ts`；类型导入必须 `import type`。
3. **纯函数优先、零宿主值依赖**：`src/` 中除 `src/index.ts` 外禁止对 `@earendil-works/*` 进行运行时导入。
4. **自测闭环**：交付前必须自己运行对应 `node --test` 命令并确认全部通过（0 failures）。
5. **简洁汇报**：完成后仅汇报创建/修改的文件清单、导出符号清单、测试运行结果和已知注意事项。

## 4. 调度脚本用法

```bash
# 使用预设角色别名派发任务（从任务 prompt 文件读取指令）
node scripts/dispatch-worker.mjs --worker hydrogen --thinking high --task-file .worker-logs/task-a.md --name task-a

# 也支持内联 prompt
node scripts/dispatch-worker.mjs --worker flash --thinking high --prompt "Implement src/config.ts ..." --name task-d
```

执行日志会自动保存在 `.worker-logs/<name>-<timestamp>.log`。
