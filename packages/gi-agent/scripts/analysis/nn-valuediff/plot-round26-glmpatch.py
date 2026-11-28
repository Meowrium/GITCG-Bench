# round26-glmpatch（GLM-5.3-Flash patch 链 5 轮）聚合作图。
# 输入：同目录 export-trajectories-round26.py 生成的 trajectories.csv + 各轮 summary 产物。
# 产物（output/plan-oneshot/round26-glmpatch/nn-valuediff/）：
#   1 valuediff-by-seq-generations.png  r0/重写式对照/p1–p5 各代 plan 侧 valueDelta 按行动序号
#   2 trajectories-final-grid.png       r0 / 重写式 r1 / p5 三组对局 × 双侧逐局胜率轨线
#   3 process-metrics-by-round.png      迭代动力学：blunder（双侧）+ 比分胜率/保留率 按轮
#   4 p5-by-round.png                   末代 p5 按回合聚合（valueDelta / 均值胜率 双面板）
# 用法（仓库根目录）: .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/plot-round26-glmpatch.py
import csv
import json
import os
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
matplotlib.rcParams["axes.unicode_minus"] = False
import matplotlib.pyplot as plt

ROOT = "output/plan-oneshot/round26-glmpatch/nn-valuediff"
CSV = os.path.join(ROOT, "trajectories.csv")
R26 = "output/plan-oneshot/round26-glmpatch"
MIN_N = 5  # 每代 10 局：seq 格子样本 ≤10
ROUNDS = list(range(1, 6))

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


def series_for(group, model, arm, d=False):
    src = dtraj if d else traj
    return [t for (g, _gm, m, a), t in src.items() if g == group and m == model and a == arm]


# ---------- 图 1：各代 plan 侧 valueDelta 按行动序号 ----------
fig, ax = plt.subplots(figsize=(11, 6))
gen_spec = [("agentic-r0（r0 基线）", "hongniu.agentic-r0-vs-ctrl", "agentic-r0", "black", "--"),
            ("rewriter1（重写式对照）", "hongniu.rewriter1-vs-ctrl", "rewriter1", "#7f7f7f", "--")]
cmap = plt.get_cmap("viridis")
for n in ROUNDS:
    gen_spec.append((f"p{n}（patch）", f"hongniu.glmpatch-p{n}-vs-ctrl", f"glmpatch-p{n}", cmap((n - 1) / 4), "-"))
for label, group, model, color, ls in gen_spec:
    ts = series_for(group, model, "plan", d=True)
    if not ts:
        continue
    xs, ys = mean_line(ts, min_n=MIN_N)
    ax.plot(xs, ys, ls=ls, color=color, lw=1.7, label=f"{label} (n={len(ts)}局)")
ax.axhline(0, color="gray", lw=0.6)
ax.set_xlabel("action index (decision seq within game)")
ax.set_ylabel("mean valueDelta per action (winrate pp)")
ax.set_title("round26-glmpatch: plan-side NN value-diff by action index (hongniu vs g53fctrl, seeds 20274101-10)")
ax.legend(fontsize=8)
ax.grid(alpha=0.3)
fig.tight_layout()
out1 = os.path.join(ROOT, "valuediff-by-seq-generations.png")
fig.savefig(out1, dpi=140)
print("saved", out1)

# ---------- 图 2：r0 / 重写式 r1 / p5 三组对局 × 双侧逐局胜率 ----------
GRID = [
    ("hongniu.agentic-r0-vs-ctrl", [("agentic-r0", "plan"), ("ctrl", "opp")],
     "output/plan-oneshot/round23-harness/games/hongniu.agentic-vs-g53fctrl"),
    ("hongniu.rewriter1-vs-ctrl", [("rewriter1", "plan"), ("ctrl", "opp")],
     f"{R26}/games/rewriter1-vs-g53fctrl"),
    ("hongniu.glmpatch-p5-vs-ctrl", [("glmpatch-p5", "plan"), ("ctrl", "opp")],
     f"{R26}/games/p5-vs-g53fctrl"),
]
COLOR = {"agentic-r0": "#8c564b", "rewriter1": "#7f7f7f", "glmpatch-p5": "#1f77b4", "ctrl": "#d62728"}
fig, axes = plt.subplots(2, 3, figsize=(17, 8), sharex=True, sharey=True)
for j, (group, sides, gdir) in enumerate(GRID):
    score = score_of(gdir)
    for i, (model, arm) in enumerate(sides):
        ax = axes[i][j]
        ts = series_for(group, model, arm)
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
fig.suptitle("per-game NN-estimated winrate trajectories — agentic-r0 / rewrite-r1 / patch-p5 (hongniu mirror, seeds 20274101-10)")
fig.supxlabel("action index (decision seq within game)")
fig.supylabel("NN-estimated winrate (%)")
fig.tight_layout()
out2 = os.path.join(ROOT, "trajectories-final-grid.png")
fig.savefig(out2, dpi=120)
print("saved", out2)

# ---------- 图 3：迭代动力学（blunder 双侧 + 胜率/保留率 按轮） ----------
j = lambda p: json.load(open(p, encoding="utf-8"))
per_round = []
for n in ROUNDS:
    rd = f"{R26}/games/p{n}-vs-g53fctrl"
    ev = j(f"{rd}/plan_eval_summary.nn.json")
    ev1 = j(f"{rd}/plan_eval_summary.nn.side1.json")
    sm = j(f"{rd}/summary.json")
    pl = j(f"{R26}/plans/hongniu.glmpatch.p{n}.json")
    prev = j("output/plan-oneshot/round23-harness/plans/hongniu.agentic.r0.json") if n == 1 \
        else j(f"{R26}/plans/hongniu.glmpatch.p{n - 1}.json")
    norm = lambda rl: json.dumps({"when": [[c["field"], c["op"], str(c["value"])] for c in (rl.get("when") or [])], "then": rl["then"]}, sort_keys=True)
    setOf = lambda p: {norm(r) for r in p["rules"]} | {norm(r) for ph in p.get("phases", []) for r in ph.get("rules", [])}
    cur, prevSet = setOf(pl), setOf(prev)
    kept = len(cur & prevSet)
    per_round.append({
        "n": n, "blunder": ev["blunderRate"] * 100, "ctrlBlunder": ev1["blunderRate"] * 100,
        "winRate": sm["winRate"] * 100, "kept": kept / len(cur) * 100,
        "rules": len(pl["rules"]), "meanVd": ev["meanValueDelta"] * 50,
    })
r0ev = j("output/plan-oneshot/round23-harness/games/hongniu.agentic-vs-g53fctrl/plan_eval_summary.nn.json")
r0ev1 = j("output/plan-oneshot/round23-harness/games/hongniu.agentic-vs-g53fctrl/plan_eval_summary.nn.side1.json")
rw = j(f"{R26}/games/rewriter1-vs-g53fctrl/plan_eval_summary.nn.json")
rwsm = j(f"{R26}/games/rewriter1-vs-g53fctrl/summary.json")

fig, axes = plt.subplots(2, 1, figsize=(10, 8.5), sharex=True)
xs = [0] + ROUNDS
plan_b = [r0ev["blunderRate"] * 100] + [r["blunder"] for r in per_round]
ctrl_b = [r0ev1["blunderRate"] * 100] + [r["ctrlBlunder"] for r in per_round]
axes[0].plot(xs, plan_b, "o-", color="#1f77b4", lw=2, label="patch 链 plan 侧 blunder")
axes[0].plot(xs, ctrl_b, "s--", color="#d62728", lw=1.4, alpha=0.8, label="ctrl 侧 blunder（同对局）")
axes[0].scatter([1], [rw["blunderRate"] * 100], marker="*", s=220, color="#7f7f7f", zorder=5, label="重写式 r1（对照，round23 产物）")
axes[0].set_ylabel("NN blunder rate (%)")
axes[0].set_title("round26-glmpatch: 迭代动力学（GLM-5.3-Flash patch 链 vs 重写式对照，seeds 20274101-10）")
axes[0].legend(fontsize=8)
axes[0].grid(alpha=0.3)
wr = [10.0] + [r["winRate"] for r in per_round]
kept = [None] + [r["kept"] for r in per_round]
axes[1].bar(xs, wr, color="#1f77b4", alpha=0.35, label="比分胜率 (%)")
axes[1].plot(xs[1:], kept[1:], "d-", color="#2ca02c", lw=1.8, label="规则保留率 (%)（相对上代）")
axes[1].scatter([1], [rwsm["winRate"] * 100], marker="*", s=220, color="#7f7f7f", zorder=5)
axes[1].axhline(50, color="black", lw=0.8, ls=":", alpha=0.7)
axes[1].set_xticks(xs)
axes[1].set_xticklabels(["r0\n(agentic)"] + [f"p{n}\n(patch)" for n in ROUNDS])
axes[1].set_ylabel("%")
axes[1].set_xlabel("迭代轮次")
axes[1].legend(fontsize=8)
axes[1].grid(alpha=0.3)
fig.tight_layout()
out3 = os.path.join(ROOT, "process-metrics-by-round.png")
fig.savefig(out3, dpi=140)
print("saved", out3)

# ---------- 图 4：末代 p5 按回合聚合 ----------
fig, axes = plt.subplots(2, 1, figsize=(10, 7), sharex=True)
# 从 CSV 重新取 round 字段
round_vd = defaultdict(list)
round_wr = defaultdict(list)
round_wr_ctrl = defaultdict(list)
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        if row["group"] != "hongniu.glmpatch-p5-vs-ctrl":
            continue
        if row["valueDelta"] != "" and row["crossedBoundary"] == "0":
            round_vd[int(row["round"])].append(float(row["valueDelta"]) * 50)
        if row["model"] == "glmpatch-p5" and row["winrateBefore"] != "":
            round_wr[int(row["round"])].append(float(row["winrateBefore"]) * 100)
        if row["model"] == "ctrl" and row["winrateBefore"] != "":
            round_wr_ctrl[int(row["round"])].append(float(row["winrateBefore"]) * 100)
rounds = sorted(set(round_vd) | set(round_wr))
axes[0].bar([r - 0.18 for r in rounds], [sum(round_vd[r]) / len(round_vd[r]) for r in rounds], width=0.36, color="#1f77b4", label="p5 valueDelta 均值 (pp/行动)")
axes[0].axhline(0, color="gray", lw=0.6)
axes[0].set_ylabel("valueDelta (pp)")
axes[0].legend(fontsize=8)
axes[0].grid(alpha=0.3)
axes[1].plot(rounds, [sum(round_wr[r]) / len(round_wr[r]) for r in rounds], "o-", color="#1f77b4", lw=1.8, label="p5 均值预估胜率")
ctrl_rounds = [r for r in rounds if round_wr_ctrl[r]]
axes[1].plot(ctrl_rounds, [sum(round_wr_ctrl[r]) / len(round_wr_ctrl[r]) for r in ctrl_rounds], "s--", color="#d62728", lw=1.4, alpha=0.8, label="ctrl 均值预估胜率")
axes[1].axhline(50, color="black", lw=0.8, ls=":", alpha=0.7)
axes[1].set_ylabel("NN 预估胜率 (%)")
axes[1].set_xlabel("回合（round）")
axes[1].legend(fontsize=8)
axes[1].grid(alpha=0.3)
fig.suptitle("patch p5（末代）按回合聚合 — hongniu vs g53fctrl")
fig.tight_layout()
out4 = os.path.join(ROOT, "p5-by-round.png")
fig.savefig(out4, dpi=140)
print("saved", out4)
