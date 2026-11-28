# -*- coding: utf-8 -*-
"""oracle-free 自进化系列（roundS1~S8，r0..r8 九代）轨线作图：valueDelta 按行动序号 + 逐局胜率网格。

用法（仓库根，先跑 export-trajectories-selfevo.py）：
  .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/plot-selfevo-generations.py
产物：output/plan-oneshot/roundS8-selfevo/nn-valuediff/selfevo-valuediff-by-actionidx.png
      output/plan-oneshot/roundS8-selfevo/nn-valuediff/selfevo-per-game-grid-{b,a}.png

样本量提示：metric 组 20 局/代、held-out 10 局/代，每个 (代, actionIdx) 格子样本 ≤ 局数
（round22 的 MIN_N=30 门槛不适用，这里用滚动均值 window=5）。
"""
import csv
import pathlib

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

DIR = pathlib.Path("output/plan-oneshot/roundS8-selfevo/nn-valuediff")
CSV = DIR / "trajectories.csv"

GENS = list(range(9))
# r0 灰、早期暖色、后期冷色
GEN_STYLE = {
    0: ("#888888", "r0"), 1: ("#d9822b", "gen1"), 2: ("#c94f6d", "gen2"),
    3: ("#7a4fc9", "gen3"), 4: ("#4fa3c9", "gen4"), 5: ("#2c9e4b", "gen5"),
    6: ("#b8a02c", "gen6"), 7: ("#1f6fd6", "gen7"), 8: ("#123a6f", "gen8"),
}
ARM_NAME = {"b": "③b 主线（合并证据）", "a": "③a 亚臂（仅镜像证据）"}
ROLL = 5
MAX_IDX = 40


def load():
    rows = []
    with CSV.open(encoding="utf-8") as f:
        for r in csv.DictReader(f):
            rows.append(r)
    return rows


def rolling(vals, w):
    out = []
    for i in range(len(vals)):
        seg = [v for v in vals[max(0, i - w + 1): i + 1] if v is not None]
        out.append(sum(seg) / len(seg) if seg else None)
    return out


# ---------- 图 A：各代 valueDelta 按行动序号（metric 组，计划侧） ----------
def fig_valuediff_by_actionidx(rows):
    fig, axes = plt.subplots(1, 2, figsize=(12.5, 5.2), dpi=140, sharey=True)
    for ax, arm in zip(axes, ["b", "a"]):
        for gen in GENS:
            per_idx = {}
            for r in rows:
                if r["opponent"] != "hongniu" or r["group"] == "metric-r0-static":
                    continue
                if int(r["gen"]) != gen:
                    continue
                if gen == 0:
                    # r0 为两血脉共享起点，行在 metric-r0 组里，两面板都画
                    if r["group"] != "metric-r0":
                        continue
                elif r["arm"] != arm:
                    continue
                if r["valueDelta"] == "":
                    continue
                idx = int(r["actionIdx"])
                if idx >= MAX_IDX:
                    continue
                per_idx.setdefault(idx, []).append(float(r["valueDelta"]))
            if not per_idx:
                continue
            xs = sorted(per_idx)
            means = rolling([sum(per_idx[x]) / len(per_idx[x]) for x in xs], ROLL)
            color, label = GEN_STYLE[gen]
            ax.plot(xs, means, "-", lw=1.6 if gen in (0, 7, 8) else 1.0,
                    alpha=1.0 if gen in (0, 7, 8) else 0.55, color=color, label=label)
        ax.axhline(0, color="#333333", lw=0.8)
        ax.set_title(f"{ARM_NAME[arm]}：valueDelta 按行动序号（滚动均值 w={ROLL}）", fontsize=11)
        ax.set_xlabel("actionIdx（局内决策点序号）")
        ax.grid(alpha=0.3, linewidth=0.6)
        ax.spines[["top", "right"]].set_visible(False)
        ax.legend(fontsize=7.5, ncol=3)
    axes[0].set_ylabel("valueDelta（行动后 NN 价值变化，↑好）")
    fig.tight_layout()
    fig.savefig(DIR / "selfevo-valuediff-by-actionidx.png")
    plt.close(fig)


# ---------- 图 B：逐局胜率轨线网格（metric 组前 6 局 × 9 代，计划侧） ----------
def fig_per_game_grid(rows, arm):
    games = sorted({r["game"] for r in rows if r["arm"] == arm and r["opponent"] == "hongniu"
                    and r["group"] != "metric-r0-static"})[:6]
    fig, axes = plt.subplots(len(GENS), len(games), figsize=(13, 15), dpi=140,
                             sharex=True, sharey=True)
    for row_i, gen in enumerate(GENS):
        for col_i, game in enumerate(games):
            ax = axes[row_i][col_i]
            if gen == 0:
                sel = [r for r in rows if r["group"] == "metric-r0" and r["game"] == game]
            else:
                sel = [r for r in rows
                       if r["arm"] == arm and int(r["gen"]) == gen and r["opponent"] == "hongniu"
                       and r["group"] != "metric-r0-static" and r["game"] == game]
            sel.sort(key=lambda r: int(r["actionIdx"]))
            xs = [int(r["actionIdx"]) for r in sel]
            ys = [float(r["winrateBefore"]) * 100 for r in sel]
            color = GEN_STYLE[gen][0]
            ax.plot(xs, ys, "-", lw=1.2, color=color)
            ax.axhline(50, color="#aaaaaa", ls=":", lw=0.8)
            ax.set_ylim(0, 100)
            if row_i == 0:
                ax.set_title(game, fontsize=9)
            if col_i == 0:
                ax.set_ylabel("r0" if gen == 0 else f"gen{gen}", fontsize=9)
            ax.tick_params(labelsize=7)
            ax.grid(alpha=0.25, linewidth=0.5)
    fig.suptitle(f"{ARM_NAME[arm]}：逐局 winrateBefore 轨线（metric vs hongniu，计划侧，前 6 局 × 9 代）", fontsize=12)
    fig.tight_layout()
    fig.savefig(DIR / f"selfevo-per-game-grid-{arm}.png")
    plt.close(fig)


def main():
    rows = load()
    fig_valuediff_by_actionidx(rows)
    fig_per_game_grid(rows, "b")
    fig_per_game_grid(rows, "a")
    print("OK: selfevo-valuediff-by-actionidx.png / selfevo-per-game-grid-b.png / selfevo-per-game-grid-a.png")


if __name__ == "__main__":
    main()
