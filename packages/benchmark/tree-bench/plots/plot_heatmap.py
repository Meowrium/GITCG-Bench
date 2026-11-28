# Copyright (C) 2026 Piovium Labs
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as
# published by the Free Software Foundation, either version 3 of the
# License, or (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU Affero General Public License for more details.
#
# You should have received a copy of the GNU Affero General Public License
# along with this program.  If not, see <http://www.gnu.org/licenses/>.

# /// script
# requires-python = ">=3.9"
# dependencies = ["matplotlib>=3.8"]
# ///
"""Full-history pairwise win-rate heatmap (impl-spec-3 §2.4 #3, design 09-03 §7.2 #3).

Input: ``heatmap.json`` from the **by-model** view (all generations). Rows and
columns are re-ordered model-major then generation so same-generation blocks
sit on the diagonal and same-model chains appear as off-diagonal stripes.
Cells with n == 0 games are grey + hatched (never read as a 0.5 tie), every
played cell is annotated with win rate and n, and coverage (played pairs /
total pairs) is shown in the title.

Usage: ``uv run plot_heatmap.py --data <heatmap.json> --out <dir> [--generation N] [--labels labels.json]``
"""

from __future__ import annotations

import argparse

from _common import (
    check_inputs,
    draw_winrate_heatmap,
    fail,
    games_matrix_from_pairs,
    generation_key,
    load_json,
    save_figure,
)
from plot_labels import apply_player_labels, coverage_from_games, filter_generation, load_player_labels

import matplotlib.pyplot as plt


def main() -> None:
    ap = argparse.ArgumentParser(description="Full-history by-model win-rate heatmap")
    ap.add_argument("--data", required=True, help="path to heatmap.json (by-model view)")
    ap.add_argument("--out", default="plots", help="output directory (default: ./plots)")
    ap.add_argument("--generation", type=int, default=None, help="plot only this generation rN (default: complete input pool)")
    ap.add_argument("--labels", default=None, help="explicit player/deck labels JSON")
    args = ap.parse_args()

    inputs = {"heatmap.json": args.data}
    if args.labels is not None:
        inputs["labels.json"] = args.labels
    check_inputs(inputs)
    data = load_json(args.data)
    ids = data.get("agents")
    win = data.get("winProbMatrix")
    if not ids or not win:
        fail(f"{args.data} has no agents/winProbMatrix")

    games = data.get("gamesMatrix")
    if not games:
        games = games_matrix_from_pairs(data.get("pairs", []), ids)

    ids, win, games = filter_generation(ids, win, games, args.generation)
    labels = load_player_labels(args.labels)

    # Model x generation block ordering.
    order = sorted(range(len(ids)), key=lambda i: generation_key(ids[i]))
    ids = [ids[i] for i in order]
    win = [[win[i][j] for j in order] for i in order]
    games = [[games[i][j] for j in order] for i in order]

    n = len(ids)
    display_ids = apply_player_labels(ids, labels)
    fig, ax = plt.subplots(figsize=(max(9, n * 0.55), max(8, n * 0.5)))
    draw_winrate_heatmap(ax, display_ids, win, games)
    fig.colorbar(ax.images[0], ax=ax, shrink=0.75, label="row player win rate")

    generation = args.generation if args.generation is not None else data.get("generation")
    scope = f"generation r{generation}" if isinstance(generation, int) else "all generations (input pool)"
    title = f"Pairwise win rate — by model, {scope} (rows ordered model x generation)"
    coverage = coverage_from_games(games)
    title += (
        f"\ncoverage: {coverage['pairsPlayed']}/{coverage['pairsTotal']}"
        f" pairs played ({coverage['ratio'] * 100:.1f}%) — hatched n=0 = never played"
    )
    ax.set_title(title, fontsize=11)
    save_figure(fig, args.out, f"heatmap-r{generation}.png" if isinstance(generation, int) else "heatmap-full.png")


if __name__ == "__main__":
    main()
