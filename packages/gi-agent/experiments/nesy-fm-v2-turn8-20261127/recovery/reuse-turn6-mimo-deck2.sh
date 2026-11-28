#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"

SRC="output/nesy-fm-v2-main-r2-20261126"
DST="output/nesy-fm-v2-turn8-main-r2-20261126"
MODEL="mimo-v2.6-flash"
RECOVERY_OUT="output/nesy-fm-v2-turn8-recovery-mimo-general2-20261127"
ARCHIVE="$RECOVERY_OUT/turn8-failed-before-turn6-reuse"
LINEAGE="$RECOVERY_OUT/turn6-reuse-lineage.json"
RESULT="$RECOVERY_OUT/turn6-reuse-result.json"

if pgrep -f '[m]odel-tournament.ts experiments/nesy-fm-v2-turn8-20261127/main/tournament.json' >/dev/null; then
  echo "Refusing turn6 reuse while the main tournament is active" >&2
  exit 1
fi
if [[ -f "$RESULT" ]]; then
  echo "Refusing duplicate turn6 reuse: $RESULT already exists" >&2
  exit 1
fi

if [[ ! -f "$ARCHIVE/state.json" ]]; then
  mkdir -p "$ARCHIVE/plans" "$ARCHIVE/portfolio"
  for file in \
    "$DST/plans/$MODEL/v4.0/general.2.r0.json"* \
    "$DST/plans/$MODEL/v4.0/single.2-vs-0.r0.json"* \
    "$DST/plans/$MODEL/v4.0/single.2-vs-1.r0.json"* \
    "$DST/plans/$MODEL/v4.0/single.2-vs-2.r0.json"* \
    "$DST/plans/$MODEL/v4.0/single.2-vs-3.r0.json"*; do
    [[ -e "$file" ]] || continue
    cp -p "$file" "$ARCHIVE/plans/"
  done
  if [[ -d "$DST/portfolios/$MODEL/v4.0/2" ]]; then
    cp -a "$DST/portfolios/$MODEL/v4.0/2/." "$ARCHIVE/portfolio/"
  fi
  cp -p "$DST/state.json" "$ARCHIVE/state.json"
fi

for file in \
  "general.2.r0.json" \
  "single.2-vs-0.r0.json" \
  "single.2-vs-1.r0.json" \
  "single.2-vs-2.r0.json" \
  "single.2-vs-3.r0.json"; do
  test -f "$SRC/plans/$MODEL/v4.0/$file"
  cp -a "$SRC/plans/$MODEL/v4.0/$file"* "$DST/plans/$MODEL/v4.0/"
done
test -f "$SRC/portfolios/$MODEL/v4.0/2/portfolio.r0.json"
mkdir -p "$DST/portfolios/$MODEL/v4.0/2"
cp -a "$SRC/portfolios/$MODEL/v4.0/2/." "$DST/portfolios/$MODEL/v4.0/2/"

node -e '
const fs=require("fs");
const crypto=require("crypto");
const [src,dst,model,lineage]=process.argv.slice(1);
const rels=[
  `plans/${model}/v4.0/general.2.r0.json`,
  ...[0,1,2,3].map(d=>`plans/${model}/v4.0/single.2-vs-${d}.r0.json`),
  `portfolios/${model}/v4.0/2/portfolio.r0.json`,
];
const sha=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const artifacts=rels.map(rel=>{
  const source=`${src}/${rel}`;
  const target=`${dst}/${rel}`;
  const sourceSha256=sha(source);
  const targetSha256=sha(target);
  if(sourceSha256!==targetSha256) throw new Error(`copy hash mismatch: ${rel}`);
  const parsed=JSON.parse(fs.readFileSync(target,"utf8"));
  return {source,target,sha256:sourceSha256,version:parsed.version,planId:parsed.planId??null};
});
fs.writeFileSync(lineage,JSON.stringify({
  schema:"recovery-turn6-artifact-reuse/1",
  approvedBy:"user",
  reusedAt:new Date().toISOString(),
  scope:"mimo-v2.6-flash deck 2 complete r0 plan family",
  reason:"turn8 General recovery failed three times because route_compare was missing",
  mixedBudget:true,
  turnBudgets:{general:4,single:"4 or 6",compose:6},
  artifacts,
},null,2)+"\n");
' "$SRC" "$DST" "$MODEL" "$LINEAGE"

echo "[turn6-reuse] copied and hash-verified MiMo deck 2 plan family"
echo "[turn6-reuse] next: official pipeline validates artifacts and fills missing battles"
