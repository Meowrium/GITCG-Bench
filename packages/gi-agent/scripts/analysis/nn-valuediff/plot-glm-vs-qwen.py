# GLM-5.3-Flash(r0-r5) 与 qwen3.8-flash(r0-r5) 决策树对战轨线作图。
# 输入：同目录 export-trajectories.py 生成的 trajectories.csv（schema 与 round22 相同）。
# 产物（output/plan-oneshot/glm-vs-qwen/nn-valuediff/）：
#   1 trajectories-pairs-grid.png      三组对局 × 双侧 逐局 NN 预估胜率轨线
#   2 valuediff-by-seq-r5-pairs.png    末代(glm-r5/qw38-r5 vs ctrl) valueDelta 按行动序号
#   3 valuediff-by-seq-generations.png 两模型各六代 valueDelta 按行动序号
#   4 valuediff-by-round-r5.png        末代按回合聚合（valueDelta / 均值胜率 双面板）
# 用法（仓库根目录）: .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/plot-glm-vs-qwen.py
import csv
import json
import os
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
# Windows 自带微软雅黑；图内中文标签（局/对）需要 CJK 字形
matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
matplotlib.rcParams["axes.unicode_minus"] = False
import matplotlib.pyplot as plt

ROOT = "output/plan-oneshot/glm-vs-qwen/nn-valuediff"
CSV = os.path.join(ROOT, "trajectories.csv")
MIN_N = 5  # 每代仅 10 局：每个 seq 格子样本 ≤10，门槛须低于局数（round22 参考 1280 局才用 30）

COLOR = {"glm-r5": "#1f77b4", "qw38-r5": "#d62728", "ctrl": "#7f7f7f"}
PAIR_SIDES = [  # (组名, [(model, arm)], summary 目录)
    ("hongniu.glm-r5-vs-ctrl", [("glm-r5", "plan"), ("ctrl", "opp")],
     "output/plan-oneshot/round23-fixA/games/hongniu.agenticfix.r5-vs-g53fctrl"),
    ("hongniu.qw38-r5-vs-ctrl", [("qw38-r5", "plan"), ("ctrl", "opp")],
     "output/plan-oneshot/round25-qw38/games/hongniu.qw38.r5-vs-g53fctrl"),
    ("hongniu.qw38-r5-vs-glm-r5", [("qw38-r5", "plan"), ("glm-r5", "opp")],
     "output/plan-oneshot/round25-qw38/games/hongniu.qw38.r5-vs-agenticfix.r5"),
]

traj = defaultdict(list)   # (group, game, model, arm) -> [(seq, wr01)]
dtraj = defaultdict(list)  # 同 key -> [(seq, delta_pp)]（排除跨界点）
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        key = (row["group"], row["game"], row["model"], row["arm"])
        traj[key].append((int(row["seq"]), float(row["winrateBefore"])))
        if row["valueDelta"] != "" and row["crossedBoundary"] == "0":
            dtraj[key].append((int(row["seq"]), float(row["valueDelta"]) * 50))
for v in list(traj.values()) + list(dtraj.values()):
    v.sort()


def mean_line(series, min_n=1):
    by_seq = defaultdict(list)
    for t in series:
        for s, v in t:
            by_seq[s].append(v)
    seqs = [s for s in sorted(by_seq) if len(by_seq[s]) >= min_n]
    return seqs, [sum(by_seq[s]) / len(by_seq[s]) for s in seqs]


def score_of(gdir):
    sp = os.path.join(gdir, "summary.json")
    if os.path.exists(sp):
        s = json.load(open(sp, encoding="utf-8"))
        return f"  side0 {s['wins']}:{s['losses']}:{s.get('draws', 0)}"
    return ""

# ---------- 图 1：三组对局 × 双侧 逐局胜率轨线 ----------
fig, axes = plt.subplots(2, 3, figsize=(17, 8), sharex=True, sharey=True)
for j, (group, sides, gdir) in enumerate(PAIR_SIDES):
    score = score_of(gdir)
    for i, (model, arm) in enumerate(sides):
        ax = axes[i][j]
        ts = [t for (g, _gm, m, a), t in traj.items() if g == group and m == model and a == arm]
        for t in ts:
            ax.plot([s for s, _ in t], [w * 100 for _, w in t], color=COLOR[model], alpha=0.25, lw=0.7)
        if ts:
            xs, ys = mean_line(ts)
            ax.plot(xs, [y * 100 for y in ys], color=COLOR[model], lw=1.8, label=f"{model} ({len(ts)}局)")
            ax.legend(fontsize=8)
        ax.set_title(f"{group}{score}", fontsize=9)
        ax.axhline(50, color="black", lw=0.8, ls=":", alpha=0.7)
        ax.set_ylim(0, 100)
        ax.grid(alpha=0.3)
fig.suptitle("per-game NN-estimated winrate trajectories — glm-r5 / qw38-r5 final plans (hongniu mirror, seeds 20275101-10)")
fig.supxlabel("action index (decision seq within game)")
fig.supylabel("NN-estimated winrate (%)")
fig.tight_layout()
out1 = os.path.join(ROOT, "trajectories-pairs-grid.png")
fig.savefig(out1, dpi=120)
print("saved", out1)

# ---------- 图 2：末代 valueDelta 按行动序号 ----------
fig, ax = plt.subplots(figsize=(10, 5.5))
series_spec = [
    ("glm-r5", "hongniu.glm-r5-vs-ctrl", "glm-r5", "plan", "-", "#1f77b4"),
    ("qw38-r5", "hongniu.qw38-r5-vs-ctrl", "qw38-r5", "plan", "-", "#d62728"),
    ("ctrl(对glm-r5)", "hongniu.glm-r5-vs-ctrl", "ctrl", "opp", "--", "#7f7f7f"),
    ("ctrl(对qw38-r5)", "hongniu.qw38-r5-vs-ctrl", "ctrl", "opp", ":", "#7f7f7f"),
]
for label, group, model, arm, ls, color in series_spec:
    ts = [t for (g, _gm, m, a), t in dtraj.items() if g == group and m == model and a == arm]
    if not ts:
        continue
    xs, ys = mean_line(ts, min_n=MIN_N)
    ax.plot(xs, ys, ls=ls, color=color, lw=1.6, label=f"{label} (n={len(ts)}局)")
ax.axhline(0, color="gray", lw=0.6)
ax.set_xlabel("action index (decision seq within game)")
ax.set_ylabel("mean valueDelta per action (winrate pp)")
ax.set_title("final plans: NN value-diff by action index (hongniu mirror)")
ax.legend()
ax.grid(alpha=0.3)
fig.tight_layout()
out2 = os.path.join(ROOT, "valuediff-by-seq-r5-pairs.png")
fig.savefig(out2, dpi=140)
print("saved", out2)

# ---------- 图 3：两模型各六代 valueDelta 按行动序号 ----------
fig, axes = plt.subplots(1, 2, figsize=(14, 5.5), sharey=True)
cmap = plt.get_cmap("viridis")
for ax, fam, prefix in [(axes[0], "GLM-5.3-Flash", "glm"), (axes[1], "qwen3.8-flash", "qw38")]:
    for n in range(6):
        group = f"hongniu.{prefix}-r{n}-vs-ctrl"
        ts = [t for (g, _gm, m, a), t in dtraj.items() if g == group and a == "plan"]
        if not ts:
            continue
        xs, ys = mean_line(ts, min_n=MIN_N)
        ax.plot(xs, ys, color=cmap(n / 5), lw=1.5, label=f"r{n} (n={len(ts)}局)")
    ax.set_title(f"{prefix} r0-r5 (vs ctrl, plan side)")
    ax.axhline(0, color="gray", lw=0.6)
    ax.set_xlabel("action index (decision seq within game)")
    ax.legend(fontsize=8)
    ax.grid(alpha=0.3)
axes[0].set_ylabel("mean valueDelta per action (winrate pp)")
fig.suptitle(f"value-diff trajectories across reflect generations (per-seq n>={MIN_N})")
fig.tight_layout()
out3 = os.path.join(ROOT, "valuediff-by-seq-generations.png")
fig.savefig(out3, dpi=140)
print("saved", out3)

# ---------- 图 4：末代按回合聚合 ----------
fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(9, 7), sharex=True)
round_acc = defaultdict(lambda: [0, 0.0, 0, 0.0])  # (group, model, arm, round) -> [n, sumWr, nD, sumDpp]
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        key = (row["group"], row["model"], row["arm"], int(row["round"]))
        a = round_acc[key]
        a[0] += 1
        a[1] += float(row["winrateBefore"])
        if row["valueDelta"] != "" and row["crossedBoundary"] == "0":
            a[2] += 1
            a[3] += float(row["valueDelta"]) * 50
for label, group, model, arm, ls, color in series_spec:
    xs_d, ys_d, xs_w, ys_w = [], [], [], []
    for rnd in range(1, 17):
        a = round_acc.get((group, model, arm, rnd))
        if not a:
            continue
        if a[0] >= MIN_N:
            xs_w.append(rnd)
            ys_w.append(a[1] / a[0] * 100)
        if a[2] >= MIN_N:
            xs_d.append(rnd)
            ys_d.append(a[3] / a[2])
    ax1.plot(xs_d, ys_d, ls=ls, color=color, lw=1.6, marker="o", ms=3, label=label)
    ax2.plot(xs_w, ys_w, ls=ls, color=color, lw=1.6, marker="o", ms=3, label=label)
ax1.axhline(0, color="gray", lw=0.6)
ax1.set_ylabel("mean valueDelta per action (winrate pp)")
ax1.legend(fontsize=8)
ax1.grid(alpha=0.3)
ax2.set_xlabel("round (game round)")
ax2.set_ylabel("mean NN-estimated winrate (%)")
ax2.set_ylim(0, 100)
ax2.axhline(50, color="gray", lw=0.6, ls=":")
ax2.legend(fontsize=8)
ax2.grid(alpha=0.3)
fig.suptitle("final plans: value-diff / winrate by game round (hongniu mirror, n>=30)")
fig.tight_layout()
out4 = os.path.join(ROOT, "valuediff-by-round-r5.png")
fig.savefig(out4, dpi=140)
print("saved", out4)
