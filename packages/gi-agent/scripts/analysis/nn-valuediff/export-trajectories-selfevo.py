# -*- coding: utf-8 -*-
"""导出 oracle-free 自进化系列（roundS1~S8）逐决策点轨线到 trajectories.csv。

口径沿用 export-trajectories.py 的 schema（group, game, model, arm, deck, round,
actionIdx, seq, winrateBefore, valueDelta, isValueCrash, crossedBoundary），
另加两列 selfevo 专有维度：gen（代际 0..8）、opponent（hongniu/moyou/shenxiao）。
winrate = (value+1)/2；actionIdx = 决策点在局内序号（0 起）。

数据源：output/plan-oneshot/roundS{1..8}-selfevo/games/<dir>/game-*/plan_eval.nn.json
（仅 side0 计划侧；证据目录与 ablate 臂目录不导出）。
roundS{N} 目录存放的是 r{N}/r{N}a 代的度量与 held-out 批次（r0/r1/r1a 在 roundS1）。

用法（仓库根）：
  .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/export-trajectories-selfevo.py
产物：output/plan-oneshot/roundS8-selfevo/nn-valuediff/trajectories.csv
"""
import csv
import json
import pathlib

ROOT = pathlib.Path("output/plan-oneshot")
OUT = ROOT / "roundS8-selfevo" / "nn-valuediff" / "trajectories.csv"

GENS = range(0, 9)  # r0..r8


def gen_dir(gen: int) -> str:
    """r{N}/r{N}a 的批次在 roundS{N}；r0 在 roundS1。"""
    return f"roundS{max(gen, 1)}-selfevo"


# (目录, roundDir, arm, gen, opponent)
GROUPS = [
    ("roundS1-selfevo", "metric-r0", "b", 0, "hongniu"),
    ("roundS1-selfevo", "metric-r0-static", "static", 0, "hongniu"),
]
for g in GENS:
    if g > 0:
        GROUPS.append((gen_dir(g), f"metric-r{g}", "b", g, "hongniu"))
        GROUPS.append((gen_dir(g), f"metric-r{g}a", "a", g, "hongniu"))
    for opp in ("moyou", "shenxiao"):
        GROUPS.append((gen_dir(g), f"heldout-r{g if g > 0 else 0}-{opp}" if g > 0 else f"heldout-r0-{opp}", "b", g, opp))
        if g > 0:
            GROUPS.append((gen_dir(g), f"heldout-r{g}a-{opp}", "a", g, opp))

FIELDS = ["group", "game", "model", "arm", "deck", "gen", "opponent", "round",
          "actionIdx", "seq", "winrateBefore", "valueDelta", "isValueCrash", "crossedBoundary"]


def main() -> None:
    rows = []
    for round_dir, group, arm, gen, opponent in GROUPS:
        gdir = ROOT / round_dir / "games" / group
        evals = sorted(gdir.glob("game-*/plan_eval.nn.json"))
        if not evals:
            raise SystemExit(f"missing eval artifacts: {gdir}")
        for ef in evals:
            doc = json.loads(ef.read_text(encoding="utf-8"))
            for idx, p in enumerate(doc["points"]):
                vb = p.get("valueBefore")
                rows.append({
                    "group": group,
                    "game": ef.parent.name,
                    "model": "leihe",
                    "arm": arm,
                    "deck": "leihe",
                    "gen": gen,
                    "opponent": opponent,
                    "round": p.get("round"),
                    "actionIdx": idx,
                    "seq": p.get("seq"),
                    "winrateBefore": (vb + 1) / 2 if isinstance(vb, (int, float)) else "",
                    "valueDelta": p.get("valueDelta", ""),
                    "isValueCrash": int(bool(p.get("isValueCrash"))),
                    "crossedBoundary": int(bool(p.get("valueCrossedPhaseBoundary"))),
                })
        print(f"{group:26s} games={len(evals)}")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with OUT.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)
    print(f"-> {OUT} rows={len(rows)}")


if __name__ == "__main__":
    main()
