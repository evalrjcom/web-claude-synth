#!/bin/sh
# tools/bump_version.sh - bump every versioned name of saviorsynth web in one go.
# usage: tools/bump_version.sh <new-tag e.g. v2> [new-app-version e.g. 1.1.0]
# Renames saviorsynth_web_<old>_* files (code, css, docs) and rewrites every in-file reference
# (imports, APP_ID/VERSION, worklet name, page title, banner, doc titles) so none is left stale.
set -eu
NEW="${1:-}"; NEWAPP="${2:-}"
case "$NEW" in v[0-9]*) ;; *) echo "usage: $0 <vN> [app-version]" >&2; exit 2;; esac
cd "$(dirname "$0")/.."
OLD=$(sed -n "s/^export const VERSION = '\(v[0-9][0-9]*\)';.*/\1/p" saviorsynth_web_*_params.js | head -n1)
[ -n "$OLD" ] || { echo "cannot detect the current version" >&2; exit 1; }
[ "$OLD" != "$NEW" ] || { echo "already at $NEW" >&2; exit 1; }
for f in saviorsynth_web_${OLD}*; do
  [ -e "$f" ] || continue
  n=$(printf '%s' "$f" | sed "s/saviorsynth_web_${OLD}/saviorsynth_web_${NEW}/")
  git mv "$f" "$n" 2>/dev/null || mv "$f" "$n"
done
FILES=$(ls saviorsynth_web_${NEW}* index.html README.md tools/*.* tests/* .github/workflows/* 2>/dev/null | grep -v 'bump_version.sh\|\.i16$\|\.json$')
# shellcheck disable=SC2086
sed -i -e "s/saviorsynth_web_${OLD}/saviorsynth_web_${NEW}/g" \
       -e "s/saviorsynth-web-${OLD}/saviorsynth-web-${NEW}/g" \
       -e "s/saviorsynth web ${OLD}/saviorsynth web ${NEW}/g" \
       -e "s/web ${OLD}/web ${NEW}/g" \
       -e "s/VERSION = '${OLD}'/VERSION = '${NEW}'/" \
       -e "s/<version-tag e.g. ${OLD}>/<version-tag e.g. ${NEW}>/" $FILES
if [ -n "$NEWAPP" ]; then sed -i "s/APP_VERSION = '[^']*'/APP_VERSION = '${NEWAPP}'/" saviorsynth_web_${NEW}_params.js saviorsynth_web_${NEW}_sw.js; fi
echo "bumped $OLD -> $NEW"; grep -rn "${OLD}\b" $FILES | grep -v "^tools/gen_web" | head || true
