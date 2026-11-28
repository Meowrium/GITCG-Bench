#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$PACKAGE_DIR"
export GI_TCG_AUTHOR_ASSETS="${GI_TCG_AUTHOR_ASSETS:-repository}"

OUT="output/nesy-fm-v2-turn8-main-r2-20261126"
DIR="$OUT/portfolios/mimo-v2.6-flash/v4.0/1"
ARCHIVE="output/nesy-fm-v2-turn8-recovery-mimo-r2-20261128/attempt1-2-collision"

if pgrep -f '[m]odel-tournament.ts experiments/nesy-fm-v2-turn8-20261127/main/tournament.json' >/dev/null; then
  echo "Refusing collision cleanup while the tournament is active" >&2
  exit 1
fi
if [[ -e "$ARCHIVE" ]]; then
  echo "Refusing duplicate collision cleanup: $ARCHIVE already exists" >&2
  exit 1
fi
DIR_ABS="$(realpath "$DIR")"
ARCHIVE_ABS="$(realpath -m "$ARCHIVE")"
printf 'collision_source=%s\ncollision_archive=%s\n' "$DIR_ABS" "$ARCHIVE_ABS"
[[ "$DIR_ABS" == */output/nesy-fm-v2-turn8-main-r2-20261126/portfolios/mimo-v2.6-flash/v4.0/1 ]]
[[ "$ARCHIVE_ABS" == */output/nesy-fm-v2-turn8-recovery-mimo-r2-20261128/attempt1-2-collision ]]

node -e '
const fs=require("fs");
const dir=process.argv[1];
const manifest=JSON.parse(fs.readFileSync(`${dir}/portfolio.r2.json`,"utf8"));
const general=JSON.parse(fs.readFileSync(`${dir}/plans/general.r2.json`,"utf8"));
const single0=JSON.parse(fs.readFileSync(`${dir}/plans/single.0.r2.json`,"utf8"));
const harness=JSON.parse(fs.readFileSync(`${dir}/reflect.harness.json`,"utf8"));
if(manifest.lineage.generalId===general.planId) throw new Error("manifest/general are aligned; refusing situation-1 cleanup");
if(manifest.lineage.singles["0"]===single0.planId) throw new Error("manifest/single0 are aligned; refusing situation-1 cleanup");
if(harness.artifactQuality?.admissible!==true) throw new Error("latest harness is not admissible; refusing situation-1 cleanup");
console.log(JSON.stringify({confirmed:"attempt1-manifest-attempt2-plan-collision",manifestGeneralId:manifest.lineage.generalId,currentGeneralPlanId:general.planId,manifestSingle0Id:manifest.lineage.singles["0"],currentSingle0PlanId:single0.planId}));
' "$DIR"

mkdir -p "$ARCHIVE/plans" "$ARCHIVE/reflect"
node -e '
const fs=require("fs"),crypto=require("crypto"),path=require("path");
const [dir,archive]=process.argv.slice(1);
const files=["portfolio.json","portfolio.r2.json","plans/general.r2.json",...[0,1,2,3].map(i=>`plans/single.${i}.r2.json`),...fs.readdirSync(dir).filter(n=>n.startsWith("reflect."))];
const rows=files.map(rel=>{const p=path.join(dir,rel);return {rel,sha256:crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")};});
fs.writeFileSync(path.join(archive,"collision-files.json"),JSON.stringify({schema:"mimo-r2-collision-files/1",files:rows},null,2)+"\n");
' "$DIR" "$ARCHIVE"

mv -- "$DIR/portfolio.r2.json" "$ARCHIVE/portfolio.r2.json"
mv -- "$DIR/portfolio.json" "$ARCHIVE/portfolio.json"
for file in "$DIR/plans/"*.r2.json; do
  [[ -e "$file" ]] || continue
  mv -- "$file" "$ARCHIVE/plans/"
done
for file in "$DIR"/reflect.*; do
  [[ -e "$file" ]] || continue
  mv -- "$file" "$ARCHIVE/reflect/"
done
cp -p "$DIR/portfolio.r1.json" "$DIR/portfolio.json"

node -e '
const fs=require("fs"),crypto=require("crypto"),path=require("path");
const [dir,archive]=process.argv.slice(1);
const sha=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const manifest=JSON.parse(fs.readFileSync(path.join(archive,"collision-files.json"),"utf8"));
for(const row of manifest.files){const moved=row.rel.startsWith("reflect.")?path.join(archive,"reflect",row.rel):path.join(archive,row.rel);if(sha(moved)!==row.sha256)throw new Error(`archive hash mismatch: ${row.rel}`);}
if(sha(path.join(dir,"portfolio.json"))!==sha(path.join(dir,"portfolio.r1.json")))throw new Error("portfolio.json was not restored to r1");
const current=JSON.parse(fs.readFileSync(path.join(dir,"portfolio.json"),"utf8"));
if(current.generalPlan!=="plans/general.r1.json")throw new Error(`unexpected restored round: ${current.generalPlan}`);
for(const rel of ["portfolio.r2.json","plans/general.r2.json",...[0,1,2,3].map(i=>`plans/single.${i}.r2.json`)]){if(fs.existsSync(path.join(dir,rel)))throw new Error(`collision file remains: ${rel}`);}
fs.writeFileSync(path.join(archive,"cleanup-result.json"),JSON.stringify({schema:"mimo-r2-collision-cleanup/1",status:"archived-and-restored-r1",completedAt:new Date().toISOString()},null,2)+"\n");
console.log("collision archived; portfolio.json restored to r1; r2 collision files removed");
' "$DIR" "$ARCHIVE"
