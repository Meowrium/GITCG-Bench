# 按"回合(round)"与"回合内第 k 次行动(actionIdx)"两种粒度聚合 trajectories.csv 并出图。
# 产物：valuediff-by-round.csv / valuediff-by-actionidx.csv + 同名 .png 双面板图
# 用法：.tmp/plot-venv/Scripts/python.exe .tmp/plot-round22-by-round-actionidx.py
import csv
import os
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = "output/plan-oneshot/round22-g53f"
CSV = os.path.join(ROOT, "nn-valuediff", "trajectories.csv")
OUTDIR = os.path.join(ROOT, "nn-valuediff")
MIN_N = 30

# (gran, model, arm, x) -> [n, sumWr, nDelta, sumDeltaPp, crashes]
acc: dict[tuple[str, str, str, int], list[float]] = defaultdict(lambda: [0, 0.0, 0, 0.0, 0])
with open(CSV, newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        for gran, xkey in [("round", "round"), ("actionIdx", "actionIdx")]:
            key = (gran, row["model"], row["arm"], int(row[xkey]))
            a = acc[key]
            a[0] += 1
            a[1] += float(row["winrateBefore"])
            if row["valueDelta"] != "" and row["crossedBoundary"] == "0":
                a[2] += 1
                a[3] += float(row["valueDelta"]) * 50
                a[4] += int(row["isValueCrash"])

for gran, xlabel, xmax in [("round", "round (game round)", 16), ("actionIdx", "action index within round (k-th decision this round)", 14)]:
    csv_path = os.path.join(OUTDIR, f"valuediff-by-{gran.lower()}.csv")
    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["model", "arm", gran, "n", "nDelta", "meanValueDeltaPp", "meanWinrateBefore", "crashRate"])
        for (g, model, arm, x), a in sorted(acc.items()):
            if g != gran:
                continue
            md = a[3] / a[2] if a[2] else ""
            cr = a[4] / a[2] if a[2] else ""
            w.writerow([model, arm, x, a[0], a[2], f"{md:.4f}" if md != "" else "", f"{a[1] / a[0] * 100:.4f}", f"{cr:.4f}" if cr != "" else ""])
    print("saved", csv_path)

    style = {
        ("g53f", "ctrl"): dict(color="#1f77b4", ls="-"),
        ("g53f", "anchor"): dict(color="#1f77b4", ls="--"),
        ("glm52", "ctrl"): dict(color="#d62728", ls="-"),
        ("glm52", "anchor"): dict(color="#d62728", ls="--"),
    }
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(9, 7), sharex=True)
    for (model, arm), st in sorted(style.items()):
        xs_d, ys_d, xs_w, ys_w = [], [], [], []
        for x in range(1, xmax + 1):
            a = acc.get((gran, model, arm, x))
            if not a:
                continue
            if a[0] >= MIN_N:
                xs_w.append(x)
                ys_w.append(a[1] / a[0] * 100)
            if a[2] >= MIN_N:
                xs_d.append(x)
                ys_d.append(a[3] / a[2])
        label = f"{model} {arm}"
        ax1.plot(xs_d, ys_d, label=label, lw=1.6, marker="o", ms=3, **st)
        ax2.plot(xs_w, ys_w, label=label, lw=1.6, marker="o", ms=3, **st)
    ax1.axhline(0, color="gray", lw=0.6)
    ax1.set_ylabel("mean valueDelta per action (winrate pp)")
    ax1.legend()
    ax1.grid(alpha=0.3)
    ax2.set_xlabel(xlabel)
    ax2.set_ylabel("mean NN-estimated winrate (%)")
    ax2.set_ylim(0, 100)
    ax2.axhline(50, color="gray", lw=0.6, ls=":")
    ax2.legend()
    ax2.grid(alpha=0.3)
    fig.suptitle(f"round22-g53f NN value-diff by {gran} (per model x arm, n>={MIN_N})")
    fig.tight_layout()
    png = os.path.join(OUTDIR, f"valuediff-by-{gran.lower()}.png")
    fig.savefig(png, dpi=140)
    print("saved", png)
