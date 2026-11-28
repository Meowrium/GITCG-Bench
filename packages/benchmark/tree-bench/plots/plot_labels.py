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

"""Explicit labels and generation-scope helpers for tree-bench plots."""

from __future__ import annotations

from _common import fail, load_json, parse_player_id

import matplotlib.font_manager as fm
import matplotlib.pyplot as plt

# Explicit deckName labels may be Chinese. Select an installed CJK font when
# available, while leaving the default untouched on minimal headless systems.
for _name in ("Noto Sans CJK SC", "Source Han Sans SC", "SimHei", "Microsoft YaHei"):
    if any(_name.lower() in f.name.lower() for f in fm.fontManager.ttflist):
        plt.rcParams["font.family"] = _name
        break
plt.rcParams["axes.unicode_minus"] = False


def load_player_labels(path: str | None) -> dict:
    """Load explicit player/deck labels without inferring them from an output tree.

    Accepted shapes:
    - player id to display label object
    - {"labels": {player id to display label}}
    - {"env": "v4.0", "decks": [{"di": 0, "deckName": "水债"}]}
    """
    if path is None:
        return {"players": {}, "decks": {}}
    raw = load_json(path)
    if not isinstance(raw, dict):
        fail(f"{path}: labels must be a JSON object")
    if isinstance(raw.get("labels"), dict):
        raw_players = raw["labels"]
    elif raw and all(isinstance(v, str) for v in raw.values()):
        raw_players = raw
    else:
        raw_players = {}
    players = {}
    for key, value in raw_players.items():
        if not isinstance(value, str) or not value.strip():
            fail(f"{path}: label for {key!r} must be a non-empty string")
        players[key] = value
    decks = {}
    if "decks" in raw:
        if not isinstance(raw["decks"], list):
            fail(f"{path}: decks must be an array")
        env = raw.get("env")
        for deck in raw["decks"]:
            if not isinstance(deck, dict) or not isinstance(deck.get("di"), int) or not isinstance(deck.get("deckName"), str):
                fail(f"{path}: every deck needs integer di and string deckName")
            prefix = f"{env}/" if isinstance(env, str) and env else ""
            decks[f"{prefix}{deck['di']}"] = f"d{deck['di']} {deck['deckName']}"
    if not players and not decks:
        fail(f"{path}: no player labels or deck metadata found")
    return {"players": players, "decks": decks}


def apply_player_labels(ids: list[str], config: dict) -> list[str]:
    """Apply explicit labels to player ids, preserving model and generation."""
    players = config.get("players", {})
    decks = config.get("decks", {})
    out = []
    for pid in ids:
        if pid in players:
            out.append(players[pid])
            continue
        model, rest, gen = parse_player_id(pid)
        deck = decks.get(rest)
        if deck is None:
            out.append(pid)
        else:
            out.append(f"{model}@{deck}" + (f"@r{gen}" if gen is not None else ""))
    return out


def filter_generation(ids: list[str], win, games, generation: int | None):
    """Filter all three matrices together; None preserves the complete input pool."""
    if generation is None:
        return ids, win, games
    keep = [i for i, pid in enumerate(ids) if parse_player_id(pid)[2] == generation]
    if not keep:
        fail(f"no players found in generation r{generation}")
    return (
        [ids[i] for i in keep],
        [[win[i][j] for j in keep] for i in keep],
        [[games[i][j] for j in keep] for i in keep],
    )


def coverage_from_games(games) -> dict:
    """Compute the coverage of the actually displayed matrix, not its input superset."""
    n = len(games)
    total = n * (n - 1) // 2
    played = sum(1 for i in range(n) for j in range(i + 1, n) if games[i][j] > 0)
    return {"pairsTotal": total, "pairsPlayed": played, "ratio": played / total if total else 0}
