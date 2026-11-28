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

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PLOTS = Path(__file__).resolve().parent
sys.path.insert(0, str(PLOTS))

from plot_labels import apply_player_labels, coverage_from_games, load_player_labels


class PlotContractTests(unittest.TestCase):
    def test_explicit_deck_labels_and_generation_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            labels = root / "labels.json"
            labels.write_text(json.dumps({
                "env": "v4.0",
                "decks": [{"di": 1, "deckName": "一斗"}],
            }), encoding="utf-8")
            config = load_player_labels(str(labels))
            self.assertEqual(
                apply_player_labels(["mimo@v4.0/1@r0"], config),
                ["mimo@d1 一斗@r0"],
            )
            self.assertEqual(coverage_from_games([[0, 1, 0], [1, 0, 0], [0, 0, 0]])["pairsPlayed"], 1)

            model_data = root / "model.json"
            model_data.write_text(json.dumps({
                "agents": ["m@r0", "m@r1"],
                "winProbMatrix": [[0.5, 0.5], [0.5, 0.5]],
                "gamesMatrix": [[0, 0], [0, 0]],
            }), encoding="utf-8")
            subprocess.run([
                sys.executable, str(PLOTS / "plot_heatmap.py"),
                "--data", str(model_data), "--generation", "1", "--out", str(root),
            ], check=True, capture_output=True, text=True)
            self.assertTrue((root / "heatmap-r1.png").is_file())

            deck_data = root / "deck.json"
            deck_data.write_text(json.dumps({
                "agents": ["mimo@v4.0/1@r0"],
                "winProbMatrix": [[0.5]],
                "gamesMatrix": [[0]],
            }), encoding="utf-8")
            subprocess.run([
                sys.executable, str(PLOTS / "plot_heatmap_deck.py"),
                "--data", str(deck_data), "--generation", "0", "--labels", str(labels), "--out", str(root),
            ], check=True, capture_output=True, text=True)
            self.assertTrue((root / "heatmap-deck-r0.png").is_file())

            spin_data = root / "spin.json"
            spin_data.write_text(json.dumps({
                "generation": 1,
                "nGames": 0,
                "report": {
                    "agentIds": ["mimo@v4.0/1@r0"],
                    "decomposition": {"transitiveShare": 1, "cyclicShare": 0},
                    "nash": {"ratings": [0.5]},
                    "clusters": [],
                },
                "bootstrap": None,
            }), encoding="utf-8")
            exact = root / "exact.json"
            exact.write_text(json.dumps({"mimo@v4.0/1@r0": "MiMo / d1 一斗 / r1"}), encoding="utf-8")
            subprocess.run([
                sys.executable, str(PLOTS / "plot_spintop.py"),
                "--data", str(spin_data), "--labels", str(exact), "--out", str(root),
            ], check=True, capture_output=True, text=True)
            self.assertTrue((root / "spintop-r1.png").is_file())


if __name__ == "__main__":
    unittest.main()
