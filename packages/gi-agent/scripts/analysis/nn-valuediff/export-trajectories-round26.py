# round26-glmpatch（GLM patch 链 5 轮）的 trajectories.csv 导出。
# 与 export-trajectories.py 同 schema：group, game, model, arm, deck, round, actionIdx, seq,
# winrateBefore(=(valueBefore+1)/2), valueDelta, isValueCrash, crossedBoundary。
# 组：agentic-r0 基线、rewriter1（round23 重写式对照）、glmpatch-p1..p5（patch 链各代）。
# 用法（仓库根目录）: .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/export-trajectories-round26.py
import csv
import glob
import json
import os

OUT = "output/plan-oneshot/round26-glmpatch/nn-valuediff/trajectories.csv"

# (group, games_dir, [(side_file, model, arm), ...])
PAIRS = [
    ("hongniu.agentic-r0-vs-ctrl", "output/plan-oneshot/round23-harness/games/hongniu.agentic-vs-g53fctrl",
     [("plan_eval.nn.json", "agentic-r0", "plan"), ("plan_eval.nn.side1.json", "ctrl", "opp")]),
    ("hongniu.rewriter1-vs-ctrl", "output/plan-oneshot/round26-glmpatch/games/rewriter1-vs-g53fctrl",
     [("plan_eval.nn.json", "rewriter1", "plan"), ("plan_eval.nn.side1.json", "ctrl", "opp")]),
]
for n in range(1, 6):
    PAIRS.append((f"hongniu.glmpatch-p{n}-vs-ctrl",
                  f"output/plan-oneshot/round26-glmpatch/games/p{n}-vs-g53fctrl",
                  [("plan_eval.nn.json", f"glmpatch-p{n}", "plan"),
                   ("plan_eval.nn.side1.json", "ctrl", "opp")]))

os.makedirs(os.path.dirname(OUT), exist_ok=True)
rows = []
skipped = 0
for group, gdir, sides in PAIRS:
    for gpath in sorted(glob.glob(os.path.join(gdir, "game-*"))):
        game = os.path.basename(gpath)
        for side_file, model, arm in sides:
            fp = os.path.join(gpath, side_file)
            if not os.path.exists(fp):
                print("MISSING", fp)
                continue
            data = json.load(open(fp, encoding="utf-8"))
            action_idx: dict[int, int] = {}
            for pt in sorted(data["points"], key=lambda p: p["seq"]):
                vb = pt.get("valueBefore")
                vd = pt.get("valueDelta")
                rnd = pt.get("round") or 0
                action_idx[rnd] = action_idx.get(rnd, 0) + 1
                rows.append([
                    group, game, model, arm, "hongniu", rnd, action_idx[rnd], pt["seq"],
                    f"{(vb + 1) / 2:.6f}" if vb is not None else "",
                    f"{vd:.6f}" if vd is not None else "",
                    1 if pt.get("isValueCrash") else 0,
                    1 if pt.get("valueCrossedPhaseBoundary") else 0,
                ])
                if vb is None:
                    skipped += 1

with open(OUT, "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f)
    w.writerow(["group", "game", "model", "arm", "deck", "round", "actionIdx", "seq",
                "winrateBefore", "valueDelta", "isValueCrash", "crossedBoundary"])
    w.writerows(rows)
print(f"saved {OUT}: {len(rows)} rows from {len(PAIRS)} groups (no-valueBefore points: {skipped})")
