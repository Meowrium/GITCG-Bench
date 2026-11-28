# 从各代 plan-eval 产物导出 trajectories.csv（与 round22-g53f/nn-valuediff 同 schema）。
# 每行 = 一个决策点：group, game, model, arm, deck, round, actionIdx, seq,
# winrateBefore(=(valueBefore+1)/2), valueDelta, isValueCrash, crossedBoundary。
# 用法（仓库根目录）: .tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/export-trajectories.py
import csv
import glob
import json
import os

OUT = "output/plan-oneshot/glm-vs-qwen/nn-valuediff/trajectories.csv"

# (group, games_dir, [(side_file, model, arm), ...])
PAIRS = [
    ("hongniu.glm-r5-vs-ctrl", "output/plan-oneshot/round23-fixA/games/hongniu.agenticfix.r5-vs-g53fctrl",
     [("plan_eval.nn.json", "glm-r5", "plan"), ("plan_eval.nn.side1.json", "ctrl", "opp")]),
    ("hongniu.qw38-r5-vs-ctrl", "output/plan-oneshot/round25-qw38/games/hongniu.qw38.r5-vs-g53fctrl",
     [("plan_eval.nn.json", "qw38-r5", "plan"), ("plan_eval.nn.side1.json", "ctrl", "opp")]),
    ("hongniu.qw38-r5-vs-glm-r5", "output/plan-oneshot/round25-qw38/games/hongniu.qw38.r5-vs-agenticfix.r5",
     [("plan_eval.nn.json", "qw38-r5", "plan"), ("plan_eval.nn.side1.json", "glm-r5", "opp")]),
]
# 迭代代际（plan 侧），供分代轨线图使用；组名与主对局重复时跳过（glm-r5 已含于主对局）
# 注意目录命名：GLM 的 r0 目录无 .r0 后缀（历史命名），qwen 各代一律带 .rN
existing = {p[0] for p in PAIRS}
for n in range(6):
    for fam, subdir, plan_dir in [("glm", "round23-fixA", "hongniu.agenticfix"), ("qw38", "round25-qw38", "hongniu.qw38")]:
        group = f"hongniu.{fam}-r{n}-vs-ctrl"
        if group in existing:
            continue
        tag = ("" if n == 0 else f".r{n}") if fam == "glm" else f".r{n}"
        PAIRS.append((group,
                      f"output/plan-oneshot/{subdir}/games/{plan_dir}{tag}-vs-g53fctrl",
                      [("plan_eval.nn.json", f"{fam}-r{n}", "plan")]))
        existing.add(group)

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
