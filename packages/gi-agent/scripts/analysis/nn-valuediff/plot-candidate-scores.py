# 逐对局候选动作图（原始数据，不取均值）：
#   图 A×3：每对局一张，10 面板 = 10 局，每面板"行动序号 → 合法操作数"阶梯线（side0 = 决策树计划）。
#   图 B×3：每对局一张，10 面板 = 10 局，每面板"行动序号 → NN 对各候选的评分"散点（灰点），
#           计划实际选择的动作评分用彩色折线相连（决策轨线）。
# 合法操作口径：仅统计引擎 validity==VALID 的候选（非法项：DISABLED/NO_TARGET/CONDITION_NOT_MET 等
# 虽出现在引擎 rpc 请求中，但不可执行，不计入计数、不画散点；旧数据无 validity 字段时按全合法向后兼容）。
# 数据源：各对局 game-*/plan_eval.nn.json（需以 --dump-candidates 重新评估生成 candidates 字段）。
# 用法（仓库根目录）: .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/plot-candidate-scores.py
import json
import os

import matplotlib

matplotlib.use("Agg")
matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
matplotlib.rcParams["axes.unicode_minus"] = False
import matplotlib.pyplot as plt

PAIRS = [  # (组名, 对局目录, side0 名, 颜色)
    ("glm-r5-vs-ctrl", "output/plan-oneshot/round23-fixA/games/hongniu.agenticfix.r5-vs-g53fctrl", "glm-r5", "#1f77b4"),
    ("qw38-r5-vs-ctrl", "output/plan-oneshot/round25-qw38/games/hongniu.qw38.r5-vs-g53fctrl", "qw38-r5", "#d62728"),
    ("qw38-r5-vs-glm-r5", "output/plan-oneshot/round25-qw38/games/hongniu.qw38.r5-vs-agenticfix.r5", "qw38-r5", "#d62728"),
]
OUTDIR = "output/plan-oneshot/glm-vs-qwen/nn-valuediff"
NULL_Y = -18.5  # 未评分候选（词表外）画在此高度（评分尺度为 logprob，实测范围约 [-17.5, 0]）

os.makedirs(OUTDIR, exist_ok=True)


def load_side0(gdir):
    """[(seq, count, chosenScore, candidates, isBlunder)] 按 seq 排序。"""
    pts = []
    for game in sorted(os.listdir(gdir)):
        fp = os.path.join(gdir, game, "plan_eval.nn.json")
        if not os.path.isdir(os.path.join(gdir, game)) or not os.path.exists(fp):
            continue
        data = json.load(open(fp, encoding="utf-8"))
        for pt in sorted(data["points"], key=lambda p: p["seq"]):
            cands = pt.get("candidates")
            if cands is None:
                continue
            rank = pt.get("chosenRank")
            chosen_score = cands[rank]["score"] if isinstance(rank, int) and 0 <= rank < len(cands) else None
            pts.append((game, pt["seq"], pt.get("candidateCount", len(cands)), chosen_score, cands,
                        bool(pt.get("isBlunder"))))
    return pts


def plot_counts(tag, gdir, s0name, color):
    pts = load_side0(gdir)
    games = sorted({p[0] for p in pts})
    ymax = max(p[2] for p in pts) * 1.15  # 顶部留 15% 余量，曲线不顶边框
    fig, axes = plt.subplots(2, 5, figsize=(20, 6.5), sharey=True)
    for ax, game in zip(axes.flat, games):
        seqs = [p[1] for p in pts if p[0] == game]
        counts = [p[2] for p in pts if p[0] == game]
        ax.step(seqs, counts, where="post", color=color, lw=1.4)
        ax.plot(seqs, counts, ".", color=color, ms=3, alpha=0.6)
        ax.set_title(f"{game} (n={len(seqs)}行动)", fontsize=9)
        ax.grid(alpha=0.3)
        ax.set_ylim(0, ymax)
    fig.suptitle(f"per-game legal action count over decision seq — {s0name} plan side ({tag})")
    fig.supxlabel("action index (decision seq within game)")
    fig.supylabel("legal action candidates")
    fig.tight_layout()
    out = os.path.join(OUTDIR, f"candidate-count-per-game-{tag}.png")
    fig.savefig(out, dpi=110)
    plt.close(fig)
    print("saved", out)


def plot_scores(tag, gdir, s0name, color):
    pts = load_side0(gdir)
    games = sorted({p[0] for p in pts})
    fig, axes = plt.subplots(2, 5, figsize=(20, 8), sharey=True)
    for ax, game in zip(axes.flat, games):
        rows = [p[:5] for p in pts if p[0] == game]
        for _g, seq, _cnt, chosen_score, cands in rows:
            xs_hi, ys_hi, xs_lo, ys_lo = [], [], [], []
            for c in cands:
                if c.get("validity", "VALID") != "VALID":
                    continue  # 只画引擎判定的合法操作；非法项不入图
                if c["score"] is None:
                    xs_lo.append(seq)
                    ys_lo.append(NULL_Y)
                else:
                    xs_hi.append(seq)
                    ys_hi.append(c["score"])
            ax.scatter(xs_hi, ys_hi, s=9, color="#9a9a9a", alpha=0.45, zorder=1)
            if xs_lo:
                ax.scatter(xs_lo, ys_lo, s=6, color="#c8c8c8", alpha=0.3, marker="v", zorder=1)
            if chosen_score is not None:
                ax.plot([seq], [chosen_score], "o", color=color, ms=4, zorder=3)
        # 决策连线（把相邻 seq 的所选评分连起来；跳过未评分点）
        seqs = [p[1] for p in rows if p[3] is not None]
        ys = [p[3] for p in rows if p[3] is not None]
        ax.plot(seqs, ys, "-", color=color, lw=1.3, alpha=0.85, zorder=2, label=f"{s0name} 所选")
        ax.axhline(0, color="black", lw=0.6, ls=":", alpha=0.6)
        ax.set_ylim(-19.5, 1.5)
        ax.set_title(game, fontsize=9)
        ax.grid(alpha=0.3)
        ax.legend(fontsize=7, loc="lower left")
    fig.suptitle(f"per-game NN candidate scores; colored line/dots = plan's chosen action — {tag}")
    fig.supxlabel("action index (decision seq within game)")
    fig.supylabel("NN candidate score (logprob; ▽ = unscored)")
    fig.tight_layout()
    out = os.path.join(OUTDIR, f"candidate-scores-per-game-{tag}.png")
    fig.savefig(out, dpi=110)
    plt.close(fig)
    print("saved", out)


for tag, gdir, s0name, color in PAIRS:
    plot_counts(tag, gdir, s0name, color)
    plot_scores(tag, gdir, s0name, color)
