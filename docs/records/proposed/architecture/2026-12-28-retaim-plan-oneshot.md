# Agent Note: Retaim 预编译组件与 plan-oneshot 对战后端兼容性调查

Status: proposed — 建议保留现有 TypeScript 对照实现，另行验证 Rust 后端；尚未决定迁移。

## Problem

本次调查要回答：复用 Retaim 的哪部分，才能让已有计划更快地完成对战，同时不改变计划能看到的信息、可选动作和实验统计？本文供维护者和独立复核者使用。调查快照为 2026-12-28 23:55（UTC+8），线上版本指 GitHub 默认分支，不代表已部署服务或发行包。

**主要判断：** Retaim 与本仓不是同一套实现，也不以同一游戏版本为默认参照。Retaim 引用的上游源码与调查时上游最新规则目录相同，但这既不证明 Rust 执行结果完全相同，也不证明它能直接替代本仓的对战接口。最值得先验证的是同一决策点的完整候选、预览和双方可见信息，而不是能否返回胜负。

证据分三类：版本和函数行为来自 Git 对象、源码及本仓模块加载；测试与吞吐数字来自作者报告；后端选择、风险与复核方法是本次分析。未构建 Rust 后端、未重跑作者测试、未测本机加速比。本文不定义新的配置项。

### 版本与比较范围

本仓和自己的远端主分支共用同一套规则源码。Retaim 的两个版本虽然都标为 v7.3.0，但引用的上游提交不同。

| 对象 | 固定提交 | 证据与范围 |
|---|---|---|
| 本仓 `freeze/nesy-fm-v2-20261126` | `d98feed8f17420cd49fd3648f04726cb859902bd` | [版本表](../../../../packages/core/src/base/version.ts#L48-L67)和在 `packages/gi-agent` 加载 `@gi-tcg/core` 得到的 `CURRENT_VERSION` 均为 v6.6.0 |
| [GITCG-Bench main](https://github.com/Meowrium/GITCG-Bench/commit/a226ff90f1a3016e5aa3473d45ec7d7c64cef41d) | `a226ff90f` | 与本仓的 `packages/core/src`、`packages/data/src`、`proto` 目录对象相同；不包含计划执行器 |
| 本地 `../retaim-invokation` | [b4c3737](https://github.com/piovium/retaim-invokation/blob/b4c373716fd6fd67f80f6e183364d40bc243846e/UPSTREAM.toml) | 子模块为 `4f9cf0ba124eccfa03829e774c9eba7ceefd9d3e` |
| Retaim main | [f0913ee](https://github.com/piovium/retaim-invokation/blob/f0913eea8f001c48cc4c19133673947e3ab98f21/UPSTREAM.toml) | 比本地多 166 个提交；子模块为 `5ae707932189144b923144b3d94e1f7890c1e881` |
| [genius-invokation 上游 main](https://github.com/piovium/genius-invokation/commit/121aa0708abf84bfb66f73a0148d1b9ac5d148eb) | `121aa0708` | 与 `5ae707932` 的上述三个目录对象相同；Retaim 自带的七份 `.proto` 与上游逐文件一致，不含目录说明文件 |

复核时，在各自仓库比较两个提交下同一路径的 Git tree ID。按 `core/src`、`data/src`、`proto` 顺序，本仓与自己远端的前缀为 `dafcf26d`、`ac5f4c23`、`b494f06e`；上游两提交为 `a279ddef`、`1cb97167`、`5d83805b`。跨仓协议比较看文件 blob ID，不能把子模块指针当作 Rust 代码的校验结果。

本地 Retaim 不能代替线上版本做最终判断。两者之间有[换牌与技能修复](https://github.com/piovium/retaim-invokation/commit/a541d6d)、[结束阶段与选项回放修复](https://github.com/piovium/retaim-invokation/commit/3eb03ae)和[多目标动作调整](https://github.com/piovium/retaim-invokation/commit/a276fc3)。复核报告需注明实际使用哪个提交。

### AOT 编译器和运行时各负责什么

提前编译（Ahead-of-Time Compilation，AOT）在这里指构建时将上游 GamingTS 卡牌定义转换为 Rust 代码。它不是通用 TypeScript 加速器，也不是能独立完成对局的库。以下编译器证据取自本地 Retaim 固定版本。

1. [export_gts_ir.ts](https://github.com/piovium/retaim-invokation/blob/b4c373716fd6fd67f80f6e183364d40bc243846e/ts/src/compiler/export_gts_ir.ts#L2700-L2810) 解析 `.gts` 源码的抽象语法树，结合游戏数据导出中间表示（IR）。它接受版本参数，也会查找历史定义。
2. [emit_registry.ts](https://github.com/piovium/retaim-invokation/blob/b4c373716fd6fd67f80f6e183364d40bc243846e/ts/src/compiler/emit_registry.ts) 和 [emit_hooks.ts](https://github.com/piovium/retaim-invokation/blob/b4c373716fd6fd67f80f6e183364d40bc243846e/ts/src/compiler/emit_hooks.ts) 生成静态注册表、查询及技能执行代码。产物位于 `crates/retaim-core/src/v2/generated/`。
3. [retaim-core 的模块定义](https://github.com/piovium/retaim-invokation/blob/b4c373716fd6fd67f80f6e183364d40bc243846e/crates/retaim-core/src/v2/mod.rs) 将生成代码与游戏状态、事件结算和技能运行时一起编译。对局使用编译产物，不必每局重新分析卡牌源码。

因此，“用他的 AOT”可能指复用编译工具，也可能指直接使用带生成代码的 `retaim-core`。对现有计划对战，后者更直接，不要求采用其神经网络、训练器或搜索策略。未取得开发者原话，不能认定其建议是哪一种。把 GamePlan 另行编译成字节码是独立设想，不是这里已核实的 AOT 功能。

本仓的[角色定义示例](../../../../packages/data/src/characters/electro/ororon.ts)使用 TypeScript Builder，本次未找到受 Git 跟踪的 `.gts` 卡牌源。编译器支持选版本，不等于能读取本仓源码，也不等于用新版运行时生成 v6.6 卡表后就能复现旧规则。须分别核实旧卡牌定义、版本相关机制和本仓定制行为。

## Decision

建议把 [SandboxRunner.runOne 的调用处](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts#L1648-L1680)作为比较两个后端的位置，而不是先更换 `SimAdapter`。这个建议尚未实现。保留 TypeScript（TS）侧的计划解析、规则选择、双方 `PlayerIO` 和汇总逻辑，才便于判断更换引擎本身的影响。

当前 [SandboxRunner](../../../../packages/gi-agent/src/sandbox/runner.ts#L241-L353) 创建游戏、给双方注入内部状态读取函数、注册暂停回调、执行对局并序列化回放。候选 Rust 后端需要把 `GameV2` 推进到下一次需要玩家选择的位置，按顺序分发双方各自可见的通知，再把玩家返回的动作与支付交回 Rust。只返回胜负无法保留现有计划行为。

现有 [Retaim 协议桥](https://github.com/piovium/retaim-invokation/blob/b4c373716fd6fd67f80f6e183364d40bc243846e/crates/retaim-proto/src/bridge.rs#L65-L176) 能消费上游服务端通知并重建状态。这里需要相反方向：Rust 作为对局主持方，向 TS 玩家发出通知和远程过程调用（RPC）请求。调查未确认有现成接口完整提供这一方向。若发现可复用实现，需指出入口和实际返回字段。

### 哪些差异会改变计划选择

最危险的差异是程序继续运行，但玩家收到的信息少了，或某项计算被跳过。

| 对照点 | 证据 | 可能改变的结果 |
|---|---|---|
| 合法动作与全部候选 | [Rust 枚举](https://github.com/piovium/retaim-invokation/blob/f0913eea8f001c48cc4c19133673947e3ab98f21/crates/retaim-core/src/v2/game.rs#L859-L932)跳过被禁用的技能；[计划选择](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L2306)还会查看 `NO_DICE`，[规则诊断](../../../../packages/gi-agent/src/runtime/plan-oneshot/action-match.ts#L596)使用 `DISABLED` | 只传合法动作会改变调和选择以及规则未匹配的原因统计 |
| 动作预览与支付 | [预览读取](../../../../packages/gi-agent/src/runtime/plan-oneshot/action-match.ts#L173-L259)、[伤害与击杀条件](../../../../packages/gi-agent/src/runtime/plan-oneshot/action-match.ts#L488-L490)、[实际支付](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L2586-L2600) | Rust 有费用计算和指定支付能力，但合法动作对象本身不是完整预览。需比较目标、快速行动、无效效果、伤害、反应、附着、自动选骰和实际扣骰。完整执行后公开结果还可能泄露随机或隐藏信息 |
| 换牌和额外选项 | [本仓协议](../../../../proto/rpc.proto)、[上游协议](https://github.com/piovium/genius-invokation/blob/121aa0708abf84bfb66f73a0148d1b9ac5d148eb/proto/rpc.proto)、[玩家分派](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L1845-L1874) | 上游换牌请求为空，本仓读取两组手牌 ID。上游新增 `selectOption`，本仓只处理五类请求。需明确从己方视图补手牌及如何处理新选项 |
| 护盾 | [本仓实体协议](../../../../proto/state.proto)的 `shield = 57` 在[上游协议](https://github.com/piovium/genius-invokation/blob/121aa0708abf84bfb66f73a0148d1b9ac5d148eb/proto/state.proto)中不存在；[字段求值](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields.ts#L1055)对缺失值取零 | 直接传上游格式可能把有护盾的角色判成无护盾；不代表 Rust 没有结算护盾 |
| 通知顺序与可见性 | [notify](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L1283-L1325)根据变化事件、回合号和行动方维护手牌轨迹、对手估计及计数 | 只发送决策点快照会丢失期间创建又移除的实体，也可能错过回合边界。向双方发送同一内部状态则会泄露暗牌 |
| 内部状态与回放 | [上下文注入](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L1959-L1965)、[搜索跳过条件](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L4011-L4015)、[回放与可选动作快照](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts#L1655-L1680) | 缺内部状态可能使搜索被跳过。普通 trace 不能替代可恢复的引擎状态。建议在运行前拒绝未支持的组合，并区分“明确关闭”和“执行失败” |

### 随机性与版本控制

相同的原始种子不能证明是同一局。[本仓派生函数](../../../../packages/core/src/random.ts#L337-L372)分别生成骰子、双方洗牌、搜索和双方策略用的种子。[Rust 初始化](https://github.com/piovium/retaim-invokation/blob/f0913eea8f001c48cc4c19133673947e3ab98f21/crates/retaim-core/src/v2/game.rs#L187-L236)接收一个种子，开启洗牌时依次使用状态中的随机数生成器。可研究预先指定牌序并关闭内部洗牌，但这不能保证后续随机数消耗顺序相同。

同一后端重复运行与跨后端逐局配对是两种主张。后者还要比较初始牌序、起手特殊处理、骰子与重投、随机效果、候选顺序和同分选择。未证明前，不把相同种子当作新旧后端的配对样本。记录引擎提交、数据版本、机制版本、种子派生版本和实际启用的搜索能力。

更换主对战也不会自动替换[公开状态战术推演](../../../../packages/gi-agent/src/runtime/plan-oneshot/tactical-public-engine.ts#L886)、[结束阶段结算](../../../../packages/gi-agent/src/runtime/plan-oneshot/end-phase-settlement.ts#L407)或[反事实模拟](../../../../packages/gi-agent/src/runtime/plan-oneshot/cf-simulate.ts#L419)。如果真实对战用 v7.3、内部推演用 v6.6，计划可能根据不适用的效果作选择。[神经网络对手的版本解析](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts#L388-L415)另有限制：其词表固定为 v6.3.0。

## Alternatives considered

各方案解决的问题不同，不能把升级规则与更换实现合并成一次等价性验证。

| 方案 | 能回答的问题 | 限制 |
|---|---|---|
| 上游 TS v7.3 对照 Retaim v7.3 | 同一规则来源下 Rust 执行是否一致 | 不回答本仓旧实验能否复现；本仓计划的数据读取也要适配 |
| 从新版 `.gts` 导出 v6.6 数据，对照本仓 | 旧卡池能否继续使用 | 尚未验证生成过程、历史机制和本仓扩展字段 |
| 只用编译器或 IR，保留本仓 TS 内核 | 能否复用规则分析结果 | 现有生成代码依赖 Rust 运行时，需要另写生成器或运行时，不是直接加速 TS |
| 保留 TS 主对战，仅将大量分支计算移至 Rust | 时间主要花在搜索时是否更划算 | 仍需可靠地转换状态、隐藏信息和动作，并证明两边规则相容 |

跨语言通信可比较常驻子进程和 Node 原生扩展。前者便于记录和重放消息，后者可能降低频繁传输成本。两者都需要正确构造玩家视图。没有测量前不指定哪一种更快，也不把重写计划执行器列为前提。

## Consequences

现有证据支持做对照实验，不支持给出本机加速倍数、确定工期或历史实验等价结论。

### 作者报告与本机测速的区别

[作者公布的测试与性能数据](https://github.com/piovium/retaim-invokation/blob/f0913eea8f001c48cc4c19133673947e3ab98f21/README.md#L58-L86)包括 190/190 条上游测试轨迹、真实骰子 50/50 局和全万能骰 30/30 局。该段引用 `4f9cf0ba`，而同提交同步清单指向 `5ae70793`。这些数字不能作为最新提交已重测的证明，更没有覆盖本仓定制接口。

作者在双虚拟核 Linux、旧版 64-token 基准上报告单线程原生模拟中位数 663 局/秒、103,309 步/秒。它不含本仓计划、跨语言调用和完整回放写入。若原耗时中可替换部分占 90%，该部分加速 100 倍且无额外开销，整体也只有 `1 / (0.1 + 0.9 / 100) ≈ 9.17` 倍。这是算例，不是预测。

有解释力的测速需要在同机、同线程数、同卡组和规则下，分别比较随机对战、计划对战、带搜索的计划对战。对每组单列候选预览、通知传输、计划选择、分支模拟、序列化和写文件时间。固定预热方式、重复次数和每组局数，报告局/秒、每局决策次数与耗时分布。当前批跑显式开启回放，关闭回放的测试需要单独测量入口，不能把少写文件的收益算成引擎收益。

### 独立复核问题

复核者可按下列编号分别给出“支持、反驳或证据不足”，附提交、函数或最小对局、观测值以及对建议的影响。涉及轨迹分歧时，优先报告第一个差异，而不是只给最终胜率。

| 编号 | 需要独立判断的问题 | 最有用的证据 |
|---|---|---|
| R1 | 版本与 AOT 边界是否准确？ | 对照 Git 目录对象、子模块与生成器；区分可选择历史版本、可成功生成和旧规则执行一致 |
| R2 | 新版是否已有 Rust 主持对局、向外提供完整玩家请求的接口？ | 从 `GameV2` 到请求与通知的调用链，特别是禁用动作、预览中止、选项和支付；仅接收服务端请求不算 |
| R3 | 同规则下哪一步最早出现分歧？ | 两次运行从相同初始状态开始，先固定动作隔离结算差异，再分别让计划决策。对照双方视图、候选顺序、目标、费用、预览、匹配规则、选中动作、扣骰和下一状态。按实体对应关系比较，保留原始下标用于检查同分选择 |
| R4 | 可否继续使用旧实验的配对和回放？ | 比较换座前后的牌序、骰流、随机事件、状态签名、搜索是否执行及回放能否恢复。区分未测、明确不支持和实际不一致 |
| R5 | 主对战是否真是耗时最多的部分？ | 同机分项耗时和原始样本。若搜索或写文件占主导，重新比较仅迁移分支模拟或减少回放写入的收益 |

若只有本仓和本地 Retaim 两个检出，能复核接口差异，但不能把 v6.6 与 v7.3 的分歧直接归因于 Rust 缺陷。先注明缺少哪个参照版本，比报告一个无法解释的胜率差更有用。
