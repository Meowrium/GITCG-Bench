# Agent Note: 全量测试核账与离线 Harness 修正（WP5）

Status: implemented —— 修正离线 harness 的 util.promisify.custom 包装后完成全仓 7,742 条用例核账并落地三处测试与提示词修复

> 生成时间：2026-12-05T09:27:12.204Z · 本版取代第一版：第一版的离线 harness 包装 `child_process` 时丢了 `util.promisify.custom`，导致 `promisify(execFile)` 解析成 `[stdout, stderr]` 数组，所有“起真实 CLI 再断言输出”的用例都读到 `undefined`。第一版把由此产生的失败误判为“既有失败”。已修 harness（保留注入、重实现 custom promisify），本版为修正后口径。

## Problem

第一版 WP5 全量测试核账所用的离线 harness 在包装 `child_process` 时丢失了 `util.promisify.custom`，使 `promisify(execFile)` 解析成 `[stdout, stderr]` 数组而非 `{ stdout, stderr }` 对象。所有启动真实 CLI 子进程再读取输出做断言的测试均读到 `undefined`，导致 35 条本可通过的用例被误判为“既有失败”，掩盖了真实测试回归与 pre-existing 缺口。

## Decision

修正离线 harness 的 `child_process` 包装：保留注入机制并重实现 `util.promisify.custom`，随后在同一离线口径下重跑一次全仓 10 个包共 7,742 条用例，并对失败文件做隔离重跑（同一 preload、`maxWorkers=1`）与 HEAD 基线对照，以区分真实问题、全量负载假阳性与离线环境限制；同时对确认出的三处真实回归与过时断言做定点修复。

## 总量（修正后）

| 包 | 用例 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| core | 38 | 38 | 0 | 0 |
| eval-char-comb | 13 | 13 | 0 | 0 |
| gi-agent | 7239 | 7196 | 30 | 13 |
| gi-ml | 60 | 60 | 0 | 0 |
| llm-deck-analyzer | 28 | 24 | 4 | 0 |
| mcp | 233 | 216 | 0 | 17 |
| standalone | 17 | 17 | 0 | 0 |
| tactic-mcp | 7 | 7 | 0 | 0 |
| tactic-search | 19 | 19 | 0 | 0 |
| test | 88 | 88 | 0 | 0 |
| **合计** | **7742** | **7678** | **34** | **30** |

## 失败归因（34 条个例 + 4 条文件级）

- full-run load artifact (green in isolation): **14**
- in-flight WIP test (untracked): **6**
- environment: remote data blocked: **5**
- pre-existing (missing output fixtures): **2**
- pre-existing (source-shape drift): **2**
- pre-existing (doubled path in fixture lookup): **2**
- pre-existing (candidate reading assertion): **1**
- regression (cold author CLI crash): **1**
- fixed in this pass (verified green in isolation): **1**

### 真实问题（需要人处理）

- `gi-agent/src/evaluation/benchmark/cli-config.test.ts` :: createPolicyFromConfig loads planner benchmark resources from generated preset p
  - 类别：pre-existing (missing output fixtures)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`Error: ENOENT: no such file or directory, open 'packages/gi-ml/output/rl-formal-train-trio-004/rl_trio_004.ranker-artifact.py'`
- `gi-agent/src/evaluation/benchmark/cli-config.test.ts` :: loadBenchmarkCliConfig reads the search-only formal benchmark preset
  - 类别：pre-existing (missing output fixtures)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`Error: ENOENT: no such file or directory, open 'packages/gi-agent/output/generated-rl-004/benchmark.trio.rl-trio-004-search-o'`
- `gi-agent/src/learning/attribution/branch-q-scan-section.test.ts` :: W1.4 reflect 接线测试 > 装配块位于 `# Opening probe` 之后、`# Anchor assertion checks` 之前（顺序
  - 类别：pre-existing (source-shape drift)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`AssertionError: expected -1 to be greater than -1`
- `gi-agent/src/learning/attribution/branch-q-scan-section.test.ts` :: W1.4 reflect 接线测试 > portfolio 模式跳过（与 Opening probe / Anchor assertion checks 同策）
  - 类别：pre-existing (source-shape drift)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`AssertionError: expected 'branchQScanSection = formatBranchQSca…' to contain 'portfolio'`
- `gi-agent/src/runtime/plan-oneshot/plan-select.test.ts` :: plan:select CLI：候选读数装配 → 报告（端到端接线） > candidateReadingOf：配对读数 + noop 读数进选择器输入；全平局
  - 类别：pre-existing (candidate reading assertion)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`AssertionError: expected { id: 't0', winRate: null, …(3) } to deeply equal { id: 't0', winRate: 0.5, …(3) }`
- `gi-agent/src/runtime/plan-oneshot/cli/cf-claim-io.test.ts` :: createCfClaimContext（at 解析 + 真实底座定位） > 合法 <game>#<seq> ⇒ 解析出完整状态与逐局 side
  - 类别：pre-existing (doubled path in fixture lookup)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`Error: ENOENT: no such file or directory, open 'packages/gi-agent/packages/gi-agent/output/decision-discipline-markers-ab-202'`
- `gi-agent/src/runtime/plan-oneshot/cli/cf-claim-io.test.ts` :: createCfClaimContext（at 解析 + 真实底座定位） > 装配后的上下文能驱动真实裁决：不存在的干预动作 ⇒ no-target（不是 un
  - 类别：pre-existing (doubled path in fixture lookup)｜隔离重跑：failed｜HEAD 基线：failed
  - 失败首行：`Error: ENOENT: no such file or directory, open 'packages/gi-agent/packages/gi-agent/output/decision-discipline-markers-ab-202'`
- `gi-agent/src/runtime/plan-oneshot/cli/repository-author-assets.test.ts` :: executes author CLI main in a cold process without dotenv or any network dispatc
  - 类别：regression (cold author CLI crash)｜隔离重跑：failed｜HEAD 基线：passed
  - 失败首行：`AssertionError: packages/core/src/utils.ts:1091`
- `gi-agent/src/runtime/plan-oneshot/cli/run-plan-author-population.test.ts` :: 真 CLI：--population-exclude + --population-author-note > final 自带 200–300 计量词 TH
  - 类别：in-flight WIP test (untracked)｜隔离重跑：failed｜HEAD 基线：not-compared
  - 失败首行：`AssertionError: packages/core/src/utils.ts:1091`
- `gi-agent/src/runtime/plan-oneshot/cli/run-plan-author-population.test.ts` :: 真 CLI：--population-exclude + --population-author-note > 缺省（不给三个旗标）⇒ 首轮 user 只少追加
  - 类别：in-flight WIP test (untracked)｜隔离重跑：failed｜HEAD 基线：not-compared
  - 失败首行：`AssertionError: packages/core/src/utils.ts:1091`
- `gi-agent/src/runtime/plan-oneshot/cli/run-plan-author-population.test.ts` :: 反绕过：没有合格的 final TH 就没有产物 > final 缺 TH（draft 有）⇒ 不落主产物、不落旁档（草稿的 TH 不算数）
  - 类别：in-flight WIP test (untracked)｜隔离重跑：failed｜HEAD 基线：not-compared
  - 失败首行：`AssertionError: expected 'packages/...' to match /turncap-salvage|population TH require…/`
- `gi-agent/src/runtime/plan-oneshot/cli/run-plan-author-population.test.ts` :: 反绕过：没有合格的 final TH 就没有产物 > final 的 TH 是原始推理（CoT）⇒ 拒（打回后无轮次 ⇒ 不产出）
  - 类别：in-flight WIP test (untracked)｜隔离重跑：failed｜HEAD 基线：not-compared
  - 失败首行：`AssertionError: expected '' to match /\[population\] final 的公共设计说明不达标/`
- `gi-agent/src/runtime/plan-oneshot/cli/run-plan-author-population.test.ts` :: 反绕过：没有合格的 final TH 就没有产物 > 旁档目标已存在 ⇒ 启动即拒，且一次模型调用都不发
  - 类别：in-flight WIP test (untracked)｜隔离重跑：failed｜HEAD 基线：not-compared
  - 失败首行：`AssertionError: expected 'packages/...' to match /已存在/`
- `gi-agent/src/runtime/plan-oneshot/cli/run-plan-author-population.test.ts` :: 真 CLI：Single 起草继承已采纳 TH > --population-th-forward + --population-author-note ⇒ 旁
  - 类别：in-flight WIP test (untracked)｜隔离重跑：failed｜HEAD 基线：not-compared
  - 失败首行：`AssertionError:`

### 全量负载假阳性（隔离重跑全绿，14 条）

- `gi-agent/src/runtime/plan-oneshot/cli/reflect-improvement-p2.test.ts`：5
- `gi-agent/src/runtime/plan-oneshot/evolution/v3-population-actors.test.ts`：3
- `gi-agent/src/runtime/plan-oneshot/cli/plan-landing.test.ts`：2
- `gi-agent/src/runtime/plan-oneshot/plan-player-io-search.test.ts`：1
- `gi-agent/src/runtime/plan-oneshot/cli/reflect-improvement-p1.test.ts`：1
- `gi-agent/src/runtime/plan-oneshot/cli/reflect-raw-strict.test.ts`：1
- `gi-agent/src/runtime/plan-oneshot/evolution/v3-population-cycle-errors.test.ts`：1

### 离线环境限制（远端静态牌表）

- `gi-agent/src/runtime/plan-oneshot/cli/organize-export-lean.test.ts` :: organize-export lean run 端到端 > lean run 的 stateSignatures.jsonl 与 full
- `llm-deck-analyzer/test/analyzer.test.ts` :: analyzeDeck returns heuristic baseline analysis
- `llm-deck-analyzer/test/analyzer.test.ts` :: analyzeMatchup returns normalized win rates
- `llm-deck-analyzer/test/features.test.ts` :: extractDeckFeaturesV2 returns schema-valid layered features
- `llm-deck-analyzer/test/features.test.ts` :: extractMatchupFeaturesV2 returns schema-valid cross features
- 文件级：`gi-agent/src/runtime/plan-oneshot/cli/organize-export.test.ts` — environment: remote data blocked (16 tests passed, teardown failed)

### 收集问题（非用例失败）

- `gi-agent/.scratch/p0-evidence.test.mts` — collection artifact (no test suite in file)
- `gi-agent/scripts/experiment-transport/preload-parity.test.mjs` — collection artifact (no test suite in file)
- `gi-agent/scripts/experiment-transport/raw-body.test.mjs` — collection artifact (no test suite in file)

## 本轮的三处修复

### prompt-field-drift CG-L4-01 (proven regression)

- 改动：`prompts/mesh-authoring.md`: replaced `context.opponent.kind == "unknown_deck"` with authoring-context prose (no field path); field whitelist NOT extended
- 连带：`plan-prompts.test.ts` re-pinned for the author family only (V2 / script-on / V3: author, authorHarness, authorCandidates, authorCompressionOff), with 重钉 notes; v1/reflect/patch values unchanged (machine-checked)
- 验证：`plan-prompts` 92/92 + `prompt-field-drift` 6/6 = 98/98 PASS; `pnpm check` clean

### matcher-facets B3-5 (assertion was wrong under the documented policy)

- 改动：rewrote the case to assert both tiers: out-of-deck card that exists in the version table ⇒ ok=true + warning (never banned, may be generated by own cards/skills); card absent from the table ⇒ ok=false + hard issue
- 证据：probe: 333010 (eventCard in v4.8.0) → ok=true + "not one of your deck's cards"; 999999/1201 → ok=false + "does not exist in v4.8.0"
- 验证：`matcher-facets` 46/46 PASS

### run-plan-reflect-population-note wiring assertion (stale literal, wiring was correct)

- 改动：extracted `composePopulationMutationSystem(buildSystem, notePath)` in `reflect-population-note.ts` (single switch point), CLI now calls it; behavior pinned by dual-branch data tests (undefined ⇒ byte-identical; present ⇒ buildSystem + blank line + section, section names the actual note path); wiring test now only asserts the call site + that the same value feeds harness and prompt sidecar
- 验证：`run-plan-reflect-population-note` 14/14 green in isolation; behavior tests 3/3; `pnpm check` clean

## 与第一版快照的对应关系

- 第一版 → 修正版：用例数 7168 → 7239，失败 46 → 30。
- **失败转通过 35 条**：即第一版被误判为“既有失败”的 CLI 子进程用例（`reflect-stats` 16、`p1/p2`、`metric-report`、`v3-route-compare`，以及本轮修掉的 `prompt-drift` / `matcher B3-5`）。
- **通过转失败 15 条**：其中 14 条隔离重跑全绿（全量负载/超时；且 16:21–16:57 期间有测试文件被其他工作流改写），1 条是真实树侧回归（`repository-author-assets`）。
- **新增失败 5 条**：全量期间新建的测试文件（`v3-population-actors` / `reflect-raw-strict` 等，隔离重跑全绿或属 WIP）。
- 第一版 `accounting-summary.json` / `attribution-appendix.md` 保留在原地作历史，不得再引用其分类数字。

## Alternatives considered

- **逐个修改 CLI 用例绕过 `promisify(execFile)` 而非修 harness 的 `util.promisify.custom`**：放弃。问题根因是离线 harness 包装 `child_process` 时丢失了 Node 标准promisify契约，修改 35 条既有测试会掩盖基础设施缺陷且后续新增 CLI 用例仍会踩坑。
- **为 `prompt-field-drift CG-L4-01` 扩充字段白名单而非删去非白名单路径**：放弃。`context.opponent.kind` 本身不属于运行时公开字段契约，直接改成 authoring-context 散文描述可保持字段白名单收紧，同时不影响 v1/reflect/patch 提示词。
- **为 `matcher-facets B3-5` 直接禁用卡组外卡牌而非区分版本牌表内警告与牌表外报错**：放弃。对局中我方卡牌或技能可能生成卡组外但存在于当前版本牌表的卡牌，一刀切禁用违背既定策略，按双层语义重写断言才能如实反映规则。

## Consequences

- 强制离线：需要 `static-data.piovium.org` 的用例无法判断联网下的表现（仓库文档称该端点已 404，未验证）。
- 快照是“边跑边改”的树：16:21–16:57 有测试文件被其他工作流改写，个别失败可能来自半写状态；隔离重跑（同一 preload、`maxWorkers=1`）为此提供了稳定性证据。
- 基线快照缺未被跟踪的 `output/**` 与 `.env`，fixture 依赖用例在基线跳过或早退；已按“无信号”而非“通过”处理。
- 只跑了这一次全量（按要求）；其余证据来自针对性复跑：失败文件隔离重跑（63 文件/251 用例）与 HEAD 基线对照（6 文件）。
- 第一版 `accounting-summary.json` 与 `attribution-appendix.md` 仅作历史保留，后续不再引用其分类数字。
