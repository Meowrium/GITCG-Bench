# -*- coding: utf-8 -*-
"""oracle-free 自进化系列（roundS1~S8，r0..r8 九代）代际汇总作图：NN 环路外指标 / 胜率 / 决策树规模。

数据来自各代 plan_eval_summary.nn.json 与批跑 summary（同梯口径，详见
output/plan-oneshot/roundS8-selfevo/report-r4r8.md 与 roundS{1,2,3} 报告）；
数值为汇总后的硬编码快照，代际实验重跑后需同步更新本文件中的常量。

用法（仓库根）：
  .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/plot-selfevo-summary.py
产物：output/plan-oneshot/roundS8-selfevo/nn-valuediff/gen-metric-nn.png
      output/plan-oneshot/roundS8-selfevo/nn-valuediff/gen-winrate.png
      output/plan-oneshot/roundS8-selfevo/nn-valuediff/gen-tree-size.png
"""
import pathlib

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

DIR = pathlib.Path("output/plan-oneshot/roundS8-selfevo/nn-valuediff")

GENS = list(range(9))
GEN_LABELS = ["r0", "gen1", "gen2", "gen3", "gen4", "gen5", "gen6", "gen7", "gen8"]

# ---- 主梯（metric vs hongniu.ctrl.r0，S 系 20 局/代，同 seed 梯 30260901；NN 环路外）----
B_MAIN = {  # ③b 主线（3 对手合并证据）
    "blunder": [0.6070, 0.6164, 0.6030, 0.5814, 0.5865, 0.5818, 0.5800, 0.5730, 0.5691],
    "valueDelta": [-0.0369, -0.0477, -0.0284, -0.0066, -0.0072, -0.0019, -0.0016, -0.0035, -0.0062],
    "crash": [0.2435, 0.2770, 0.2222, 0.1734, 0.1721, 0.1613, 0.1611, 0.1650, 0.1691],
    "win": [20, 10, 15, 60, 60, 60, 60, 60, 60],
}
A_MAIN = {  # ③a 亚臂（仅镜像证据）
    "blunder": [0.6070, 0.5729, 0.5609, 0.5469, 0.5749, 0.5566, 0.5616, 0.5468, 0.5281],
    "valueDelta": [-0.0369, -0.0217, -0.0062, -0.0069, -0.0072, 0.0007, 0.0070, 0.0074, 0.0065],
    "crash": [0.2435, 0.2017, 0.2048, 0.2007, 0.2135, 0.2130, 0.1917, 0.1858, 0.1820],
    "win": [20, 55, 60, 55, 55, 55, 60, 60, 60],
}
R0_STATIC = 0.6070  # 静置对照：metric-r0-static 与 r0 逐字节一致

# ---- held-out（各 10 局/代，同梯 30260931/30260941）----
B_MOYOU = [50, 60, 70, 80, 80, 80, 80, 80, 90]
B_SHENXIAO = [90, 70, 100, 100, 100, 100, 100, 100, 100]
A_MOYOU = [50, 100, 100, 80, 70, 70, 70, 70, 70]
A_SHENXIAO = [90, 100, 100, 100, 100, 100, 100, 100, 100]

# ---- held-out blunder ----
B_MOYOU_BL = [0.7365, 0.7206, 0.7128, 0.6176, 0.6204, 0.6052, 0.6052, 0.5948, 0.5805]
B_SHENXIAO_BL = [0.7804, 0.7275, 0.7708, 0.6867, 0.6867, 0.6891, 0.6891, 0.6891, 0.6783]
A_MOYOU_BL = [0.7365, 0.5925, 0.5765, 0.5887, 0.5856, 0.5811, 0.6015, 0.6030, 0.6045]
A_SHENXIAO_BL = [0.7804, 0.6608, 0.6510, 0.6457, 0.5804, 0.5959, 0.5632, 0.5567, 0.5567]

# ---- 决策树规模（global 规则数 + phase 规则数；条件总数 = 全部规则 when 子句数合计）----
SIZE_B = {"rules": [43, 46, 49, 49, 47, 47, 48, 43, 41], "conds": [138, 163, 206, 206, 199, 199, 204, 175, 159]}
SIZE_A = {"rules": [43, 45, 43, 42, 41, 38, 39, 40, 39], "conds": [138, 160, 151, 148, 149, 132, 139, 141, 135]}

# ---- 反思收敛信号（verdict 数/代）----
VERDICTS_B = [None, 12, 22, 8, 3, 2, 1, 5, 4]
VERDICTS_A = [None, 21, 6, 2, 15, 4, 6, 3, 3]

C_B, C_A, C_S = "#1f6fd6", "#2c9e4b", "#888888"


def style(ax, title, ylabel):
    ax.set_title(title, fontsize=12)
    ax.set_ylabel(ylabel)
    ax.set_xticks(GENS)
    ax.set_xticklabels(GEN_LABELS)
    ax.grid(alpha=0.3, linewidth=0.6)
    ax.spines[["top", "right"]].set_visible(False)


def annotate(ax, xs, ys, color, fmt="{:.4f}", off=8, skip=None):
    for x, y in zip(xs, ys):
        if y is None or (skip and x in skip):
            continue
        ax.annotate(fmt.format(y), (x, y), textcoords="offset points", xytext=(0, off),
                    ha="center", fontsize=7, color=color)


# ---------- 图 A：主梯 NN 环路外指标 ----------
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.4), dpi=140)
style(ax1, "blunderRate（越低越好）· metric vs hongniu", "blunderRate")
ax1.plot(GENS, B_MAIN["blunder"], "-o", color=C_B, lw=2, label="③b 主线（合并证据）")
ax1.plot(GENS, A_MAIN["blunder"], "-s", color=C_A, lw=2, label="③a 亚臂（仅镜像证据）")
ax1.axhline(R0_STATIC, color=C_S, ls=":", lw=1.2, label="r0 静置对照")
annotate(ax1, GENS, B_MAIN["blunder"], C_B)
annotate(ax1, GENS, A_MAIN["blunder"], C_A, off=-13)
ax1.legend(fontsize=8, loc="upper right")

style(ax2, "meanValueDelta（越高越好）· metric vs hongniu", "meanValueDelta")
ax2.plot(GENS, B_MAIN["valueDelta"], "-o", color=C_B, lw=2, label="③b 主线")
ax2.plot(GENS, A_MAIN["valueDelta"], "-s", color=C_A, lw=2, label="③a 亚臂")
ax2.axhline(0, color="#333333", ls="-", lw=0.8)
annotate(ax2, GENS, B_MAIN["valueDelta"], C_B, fmt="{:+.3f}")
annotate(ax2, GENS, A_MAIN["valueDelta"], C_A, fmt="{:+.3f}", off=-13)
ax2.legend(fontsize=8, loc="lower right")
fig.tight_layout()
fig.savefig(DIR / "gen-metric-nn.png")
plt.close(fig)

# ---------- 图 B：胜率（主梯 + held-out）----------
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.4), dpi=140, sharey=True)
for ax, title, m, mo, sx, c in [
    (ax1, "③b 主线（合并证据）胜率", B_MAIN["win"], B_MOYOU, B_SHENXIAO, C_B),
    (ax2, "③a 亚臂（仅镜像证据）胜率", A_MAIN["win"], A_MOYOU, A_SHENXIAO, C_A),
]:
    style(ax, title, "winRate %")
    ax.plot(GENS, m, "-o", color=c, lw=2, label="metric vs hongniu（20局/代）")
    ax.plot(GENS, mo, "-D", color="#7a4fc9", lw=1.6, label="held-out moyou（10局/代）")
    ax.plot(GENS, sx, "-v", color="#c94f6d", lw=1.6, label="held-out shenxiao（10局/代）")
    ax.set_ylim(-3, 112)
    for ys in (m, mo, sx):
        annotate(ax, GENS, ys, "#444444", fmt="{:.0f}", off=7)
    ax.legend(fontsize=8, loc="lower right")
fig.tight_layout()
fig.savefig(DIR / "gen-winrate.png")
plt.close(fig)

# ---------- 图 B2：held-out blunder（泛化质量轨线）----------
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.4), dpi=140, sharey=True)
for ax, title, mo, sx in [
    (ax1, "③b 主线 held-out blunderRate", B_MOYOU_BL, B_SHENXIAO_BL),
    (ax2, "③a 亚臂 held-out blunderRate", A_MOYOU_BL, A_SHENXIAO_BL),
]:
    style(ax, title + "（越低越好）", "blunderRate")
    ax.plot(GENS, mo, "-D", color="#7a4fc9", lw=1.8, label="moyou")
    ax.plot(GENS, sx, "-v", color="#c94f6d", lw=1.8, label="shenxiao")
    annotate(ax, GENS, mo, "#7a4fc9")
    annotate(ax, GENS, sx, "#c94f6d", off=-13)
    ax.legend(fontsize=8)
fig.tight_layout()
fig.savefig(DIR / "gen-heldout-blunder.png")
plt.close(fig)

# ---------- 图 C：决策树规模 ----------
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.4), dpi=140)
style(ax1, "决策树规则数（global + phase）", "规则数")
ax1.plot(GENS, SIZE_B["rules"], "-o", color=C_B, lw=2, label="③b 主线")
ax1.plot(GENS, SIZE_A["rules"], "-s", color=C_A, lw=2, label="③a 亚臂")
annotate(ax1, GENS, SIZE_B["rules"], C_B, fmt="{:.0f}")
annotate(ax1, GENS, SIZE_A["rules"], C_A, fmt="{:.0f}", off=-13)
ax1.legend(fontsize=8)

style(ax2, "决策树条件总数（全部规则 when 子句合计）", "条件数")
ax2.plot(GENS, SIZE_B["conds"], "-o", color=C_B, lw=2, label="③b 主线")
ax2.plot(GENS, SIZE_A["conds"], "-s", color=C_A, lw=2, label="③a 亚臂")
annotate(ax2, GENS, SIZE_B["conds"], C_B, fmt="{:.0f}")
annotate(ax2, GENS, SIZE_A["conds"], C_A, fmt="{:.0f}", off=-13)
ax2.legend(fontsize=8, loc="center right")
fig.tight_layout()
fig.savefig(DIR / "gen-tree-size.png")
plt.close(fig)

# ---------- 图 D：反思收敛信号（verdict 数/代）----------
fig, ax = plt.subplots(figsize=(8, 4), dpi=140)
style(ax, "每代反思 verdict 数（收敛信号）", "verdicts")
xs = GENS[1:]
ax.plot(xs, [v for v in VERDICTS_B if v is not None], "-o", color=C_B, lw=2, label="③b 主线")
ax.plot(xs, [v for v in VERDICTS_A if v is not None], "-s", color=C_A, lw=2, label="③a 亚臂")
annotate(ax, xs, [v for v in VERDICTS_B if v is not None], C_B, fmt="{:.0f}")
annotate(ax, xs, [v for v in VERDICTS_A if v is not None], C_A, fmt="{:.0f}", off=-13)
ax.legend(fontsize=8)
fig.tight_layout()
fig.savefig(DIR / "gen-verdicts.png")
plt.close(fig)

print("OK: gen-metric-nn.png / gen-winrate.png / gen-heldout-blunder.png / gen-tree-size.png / gen-verdicts.png ->", DIR)
