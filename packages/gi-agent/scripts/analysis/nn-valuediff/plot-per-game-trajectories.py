# 逐对局原始轨线图（不用均值）：每局一个面板。
# 图 1-3：三组对局，每局面板画双侧 winrate 轨线（side0 实线 / side1 虚线灰），看单局交锋形状。
# 图 4：两模型各 10 局面板，每面板叠加 r0-r5 六代 plan 侧 valueDelta 轨线（同种子跨代对比）。
# 用法（仓库根目录）: .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/plot-per-game-trajectories.py
import csv
import os
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
matplotlib.rcParams["axes.unicode_minus"] = False
import matplotlib.pyplot as plt

ROOT = "output/plan-oneshot/glm-vs-qwen/nn-valuediff"
CSV = os.path.join(ROOT, "trajectories.csv")

PAIRS = [  # (组名, side0 显示名, side0 颜色, side1 显示名)
    ("hongniu.glm-r5-vs-ctrl", "glm-r5", "#1f77b4", "ctrl"),
    ("hongniu.qw38-r5-vs-ctrl", "qw38-r5", "#d62728", "ctrl"),
    ("hongniu.qw38-r5-vs-glm-r5", "qw38-r5", "#d62728", "glm-r5"),
]

# wr[(group, game, model, arm)] = [(seq, wr01)]；vd 同 key -> [(seq, delta_pp)]
wr = defaultdict(list)
vd = defaultdict(list)
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        key = (row["group"], row["game"], row["model"], row["arm"])
        wr[key].append((int(row["seq"]), float(row["winrateBefore"])))
        if row["valueDelta"] != "" and row["crossedBoundary"] == "0":
            vd[key].append((int(row["seq"]), float(row["valueDelta"]) * 50))
for d in (wr, vd):
    for v in d.values():
        v.sort()

def games_of(group):
    return sorted({g for (g0, g, _m, _a) in wr if g0 == group})

# ---------- 图 1-3：每组对局逐局双侧 winrate 轨线 ----------
for group, s0name, s0color, s1name in PAIRS:
    games = games_of(group)
    fig, axes = plt.subplots(2, 5, figsize=(20, 7), sharex=True, sharey=True)
    for ax, game in zip(axes.flat, games):
        t0 = wr.get((group, game, s0name, "plan"), [])
        m1 = s1name if (group, game, s1name, "opp") in wr else s1name
        t1 = wr.get((group, game, m1, "opp"), [])
        if t0:
            ax.plot([s for s, _ in t0], [w * 100 for _, w in t0], color=s0color, lw=1.4, label=s0name)
        if t1:
            ax.plot([s for s, _ in t1], [w * 100 for _, w in t1], color="#7f7f7f", lw=1.1, ls="--", label=m1)
        end = ""
        if t0:
            end = f"  {s0name} 终局~{t0[-1][1]*100:.0f}%"
        ax.set_title(f"{game}{end}", fontsize=9)
        ax.axhline(50, color="black", lw=0.8, ls=":", alpha=0.7)
        ax.set_ylim(0, 100)
        ax.grid(alpha=0.3)
        ax.legend(fontsize=7, loc="lower left")
    fig.suptitle(f"per-game NN winrate trajectories — {group} (实线=side0 plan, 虚线=side1 opp)")
    fig.supxlabel("action index (decision seq within game)")
    fig.supylabel("NN-estimated winrate (%)")
    fig.tight_layout()
    out = os.path.join(ROOT, f"per-game-{group}.png")
    fig.savefig(out, dpi=110)
    plt.close(fig)
    print("saved", out)

# ---------- 图 4：分代逐局 valueDelta 叠加（同种子跨代对比） ----------
cmap = plt.get_cmap("viridis")
fig, axes = plt.subplots(4, 5, figsize=(20, 13), sharey=True)
for fi, (fam, label) in enumerate([("glm", "GLM-5.3-Flash"), ("qw38", "qwen3.8-flash")]):
    games = games_of(f"hongniu.{fam}-r0-vs-ctrl")
    for gi, game in enumerate(games):
        ax = axes[fi * 2 + gi // 5][gi % 5]
        for n in range(6):
            t = vd.get((f"hongniu.{fam}-r{n}-vs-ctrl", game, f"{fam}-r{n}", "plan"), [])
            if t:
                ax.plot([s for s, _ in t], [d for _, d in t], "-o", color=cmap(n / 5), lw=1.0, ms=2.5,
                        label=f"r{n}")
        ax.set_title(f"{game}", fontsize=9)
        ax.axhline(0, color="black", lw=0.8, ls=":", alpha=0.7)
        ax.set_ylim(-35, 15)
        ax.grid(alpha=0.3)
        if row == 0 and col == 0:
            ax.legend(fontsize=7, ncol=2, loc="lower left")
axes[0][0].set_ylabel("GLM-5.3-Flash\nvalueDelta/action (pp)")
axes[2][0].set_ylabel("qwen3.8-flash\nvalueDelta/action (pp)")
for ax in axes[3]:
    ax.set_xlabel("action index")
fig.suptitle("per-game valueDelta trajectories, generations r0-r5 overlaid (plan side vs ctrl, same seeds)")
fig.tight_layout()
out = os.path.join(ROOT, "per-game-valuediff-generations.png")
fig.savefig(out, dpi=110)
plt.close(fig)
print("saved", out)
