# 逐局轨线图：每局每侧一条 NN 预估胜率轨线（valueBefore→winrate vs 决策序号）。
# 图A：镜像 16 组 4×4 网格（每组 10 局×2 侧，细线=单局轨线，粗线=组内均值）
# 图B：模型×臂 2×2  spaghetti（全部 1280 局）
# 用法：.tmp/plot-venv/Scripts/python.exe .tmp/plot-round22-trajectories.py
import csv
import json
import os
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = "output/plan-oneshot/round22-g53f"
CSV = os.path.join(ROOT, "nn-valuediff", "trajectories.csv")
OUT_A = os.path.join(ROOT, "nn-valuediff", "trajectories-mirror-grid.png")
OUT_B = os.path.join(ROOT, "nn-valuediff", "trajectories-by-model-arm.png")
OUT_C = os.path.join(ROOT, "nn-valuediff", "valuediff-mirror-grid.png")
OUT_D = os.path.join(ROOT, "nn-valuediff", "valuediff-by-model-arm.png")

DECKS = ["hongniu", "leihe", "leilang", "moyou", "shenxiao", "shuiba", "shuining", "shuizhai"]
ARMS = ["ctrl", "anchor"]
COLOR = {"g53f": "#1f77b4", "glm52": "#d62728"}

# traj[(group, game, model)] = list[(seq, wr)]
traj: dict[tuple[str, str, str], list[tuple[int, float]]] = defaultdict(list)
# dtraj[(group, game, model)] = list[(seq, delta_pp)]（排除跨界点，与聚合口径一致）
dtraj: dict[tuple[str, str, str], list[tuple[int, float]]] = defaultdict(list)
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        key = (row["group"], row["game"], row["model"])
        traj[key].append((int(row["seq"]), float(row["winrateBefore"])))
        if row["valueDelta"] != "" and row["crossedBoundary"] == "0":
            dtraj[key].append((int(row["seq"]), float(row["valueDelta"]) * 50))
for v in traj.values():
    v.sort()
for v in dtraj.values():
    v.sort()

def mean_line(trajs, min_n: int = 1):
    by_seq: dict[int, list[float]] = defaultdict(list)
    for t in trajs:
        for s, w in t:
            by_seq[s].append(w)
    seqs = [s for s in sorted(by_seq) if len(by_seq[s]) >= min_n]
    return seqs, [sum(by_seq[s]) / len(by_seq[s]) * 100 for s in seqs]

def mean_line_delta(trajs, min_n: int = 30):
    """deltas 已是 pp 尺度；返回 (seqs, ys_pp)"""
    by_seq: dict[int, list[float]] = defaultdict(list)
    for t in trajs:
        for s, d in t:
            by_seq[s].append(d)
    seqs = [s for s in sorted(by_seq) if len(by_seq[s]) >= min_n]
    return seqs, [sum(by_seq[s]) / len(by_seq[s]) for s in seqs]

# ---------- 图 A：镜像 4×4 ----------
fig, axes = plt.subplots(4, 4, figsize=(18, 14), sharex=True, sharey=True)
for i, deck in enumerate(DECKS):
    for j, arm in enumerate(ARMS):
        ax = axes[i // 2][(i % 2) * 2 + j]  # 每行两个卡组、每卡组 ctrl|anchor 两列
        group = f"{deck}.{arm}.g53f-vs-glm"
        sdir = os.path.join(ROOT, "games", group)
        score = ""
        sp = os.path.join(sdir, "summary.json")
        if os.path.exists(sp):
            s = json.load(open(sp, encoding="utf-8"))
            score = f"  g53f {s['wins']}:{s['losses']}:{s.get('draws', 0)}"
        for model in ["g53f", "glm52"]:
            ts = [t for (gname, _game, m), t in traj.items() if gname == group and m == model]
            for t in ts:
                ax.plot([s for s, _ in t], [w * 100 for _, w in t], color=COLOR[model], alpha=0.25, lw=0.7)
            if ts:
                xs, ys = mean_line(ts)
                ax.plot(xs, ys, color=COLOR[model], lw=1.8, label=model)
        ax.set_title(f"{deck} {arm}{score}", fontsize=9)
        ax.axhline(50, color="black", lw=0.8, ls=":", alpha=0.7)
        ax.set_ylim(0, 100)
        ax.grid(alpha=0.3)
        if i == 0 and j == 0:
            ax.legend(fontsize=8)
fig.suptitle("per-game NN-estimated winrate trajectories — mirror groups (g53f side0 vs glm52)")
fig.supxlabel("action index (decision seq within game)")
fig.supylabel("NN-estimated winrate (%)")
fig.tight_layout()
fig.savefig(OUT_A, dpi=120)
print("saved", OUT_A)

# ---------- 图 B：模型×臂 spaghetti ----------
def arm_of(group: str) -> str:
    parts = group.split(".")
    return parts[1] if parts[0] in DECKS else parts[0]  # 镜像 "deck.arm.*" / 交叉 "arm.g-vs-d"

fig, axes = plt.subplots(2, 2, figsize=(13, 9), sharex=True, sharey=True)
for ax, (model, arm) in zip(axes.flat, [(m, a) for m in ["g53f", "glm52"] for a in ARMS]):
    ts = [t for (gname, _game, m), t in traj.items() if m == model and arm_of(gname) == arm]
    for t in ts:
        ax.plot([s for s, _ in t], [w * 100 for _, w in t], color=COLOR[model], alpha=0.04, lw=0.6)
    if ts:
        xs, ys = mean_line(ts)
        ax.plot(xs, ys, color="black", lw=1.8, label=f"mean (n={len(ts)})")
        ax.legend(fontsize=8)
    ax.set_title(f"{model} {arm}", fontsize=10)
    ax.axhline(50, color="black", lw=0.8, ls=":", alpha=0.7)
    ax.set_ylim(0, 100)
    ax.grid(alpha=0.3)
fig.suptitle("per-game NN-estimated winrate trajectories — all 1280 games by model x arm")
fig.supxlabel("action index (decision seq within game)")
fig.supylabel("NN-estimated winrate (%)")
fig.tight_layout()
fig.savefig(OUT_B, dpi=120)
print("saved", OUT_B)

# ---------- 图 C：镜像 4×4 胜率差分轨线 ----------
fig, axes = plt.subplots(4, 4, figsize=(18, 14), sharex=True, sharey=True)
for i, deck in enumerate(DECKS):
    for j, arm in enumerate(ARMS):
        ax = axes[i // 2][(i % 2) * 2 + j]
        group = f"{deck}.{arm}.g53f-vs-glm"
        sdir = os.path.join(ROOT, "games", group)
        score = ""
        sp = os.path.join(sdir, "summary.json")
        if os.path.exists(sp):
            s = json.load(open(sp, encoding="utf-8"))
            score = f"  g53f {s['wins']}:{s['losses']}:{s.get('draws', 0)}"
        for model in ["g53f", "glm52"]:
            ts = [t for (gname, _game, m), t in dtraj.items() if gname == group and m == model]
            for t in ts:  # 差分是点事件：散点不连线（连线会在对方行动的序号空隙插出虚假竖墙）
                ax.plot([s for s, _ in t], [d for _, d in t], ".", color=COLOR[model], alpha=0.3, ms=2.5, mew=0)
            if ts:
                xs, ys = mean_line_delta(ts, min_n=3)
                ax.plot(xs, ys, color=COLOR[model], lw=1.8, label=model)
        ax.axhline(0, color="black", lw=0.8, ls=":", alpha=0.7)
        ax.set_title(f"{deck} {arm}{score}", fontsize=9)
        ax.set_ylim(-30, 30)
        ax.grid(alpha=0.3)
        if i == 0 and j == 0:
            ax.legend(fontsize=8)
fig.suptitle("per-game valueDelta (dots) + per-seq mean (lines) — mirror groups (g53f side0 vs glm52)")
fig.supxlabel("action index (decision seq within game)")
fig.supylabel("valueDelta per action (winrate pp)")
fig.tight_layout()
fig.savefig(OUT_C, dpi=120)
print("saved", OUT_C)

# ---------- 图 D：模型×臂 胜率差分 spaghetti ----------
fig, axes = plt.subplots(2, 2, figsize=(13, 9), sharex=True, sharey=True)
for ax, (model, arm) in zip(axes.flat, [(m, a) for m in ["g53f", "glm52"] for a in ARMS]):
    ts = [t for (gname, _game, m), t in dtraj.items() if m == model and arm_of(gname) == arm]
    for t in ts:
        ax.plot([s for s, _ in t], [d for _, d in t], ".", color=COLOR[model], alpha=0.03, ms=2, mew=0)
    if ts:
        xs, ys = mean_line_delta(ts, min_n=30)
        ax.plot(xs, ys, color="black", lw=1.8, label=f"mean (n={len(ts)}, seq with n>=30)")
        ax.legend(fontsize=8)
    ax.axhline(0, color="black", lw=0.8, ls=":", alpha=0.7)
    ax.set_title(f"{model} {arm}", fontsize=10)
    ax.set_ylim(-30, 30)
    ax.grid(alpha=0.3)
fig.suptitle("per-game valueDelta (dots) + per-seq mean (lines) — all 1280 games by model x arm")
fig.supxlabel("action index (decision seq within game)")
fig.supylabel("valueDelta per action (winrate pp)")
fig.tight_layout()
fig.savefig(OUT_D, dpi=120)
print("saved", OUT_D)
