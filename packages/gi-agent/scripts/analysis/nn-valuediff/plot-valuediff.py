# 读取 valuediff-by-seq.csv，画"行动序号 vs 胜率差分 / 当前预估胜率"双面板图。
# 用法：.tmp/plot-venv/Scripts/python.exe .tmp/plot-round22-valuediff.py
import csv
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

CSV = "output/plan-oneshot/round22-g53f/nn-valuediff/valuediff-by-seq.csv"
PNG = "output/plan-oneshot/round22-g53f/nn-valuediff/valuediff-by-seq.png"
MIN_N = 30  # 样本量低于此的 seq 不画（尾部太稀疏）

series: dict[tuple[str, str], dict[int, tuple[int, float, float, float]]] = {}
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        key = (row["model"], row["arm"])
        n = int(row["n"])
        if n < MIN_N:
            continue
        series.setdefault(key, {})[int(row["seq"])] = (
            n,
            float(row["meanValueDelta"]),
            float(row["meanWinrateBefore"]),
            float(row["crashRate"]),
        )

style = {
    ("g53f", "ctrl"): dict(color="#1f77b4", ls="-"),
    ("g53f", "anchor"): dict(color="#1f77b4", ls="--"),
    ("glm52", "ctrl"): dict(color="#d62728", ls="-"),
    ("glm52", "anchor"): dict(color="#d62728", ls="--"),
}

fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(10, 8), sharex=True)
for key, pts in sorted(series.items()):
    seqs = sorted(pts)
    deltas = [pts[s][1] * 50 for s in seqs]  # tanh 差分 → 胜率 pp（winrate=(v+1)/2，Δwr=Δv/2；0.1 ≈ 5pp）
    winrates = [pts[s][2] * 100 for s in seqs]
    label = f"{key[0]} {key[1]}"
    ax1.plot(seqs, deltas, label=label, lw=1.4, **style[key])
    ax2.plot(seqs, winrates, label=label, lw=1.4, **style[key])

ax1.axhline(0, color="gray", lw=0.6)
ax1.set_ylabel("mean valueDelta per action (winrate pp)")
ax1.set_title("round22-g53f: NN value-diff by action index (both sides, per model x arm)")
ax1.legend()
ax1.grid(alpha=0.3)
ax2.set_xlabel("action index (decision seq within game)")
ax2.set_ylabel("mean NN-estimated winrate (%)")
ax2.set_ylim(0, 100)
ax2.legend()
ax2.grid(alpha=0.3)
fig.tight_layout()
fig.savefig(PNG, dpi=140)
print("saved", PNG)
