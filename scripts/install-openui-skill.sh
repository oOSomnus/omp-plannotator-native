#!/usr/bin/env bash
# Install the official OpenUI skill beside this plugin, plus the component
# reference the provider build already rendered with.
#
# The skill is thesysdev/skills' `skills/openui`, taken verbatim from a pinned
# revision (that repo declares no redistribution licence, so nothing of it is
# committed here). OMP discovers it because this plugin's root is a plugin root:
# `skills/` is scanned by discovery and served as skill://openui.
#
# usage: scripts/install-openui-skill.sh <provider checkout>
#   Build the provider first; this copies its generated reference and fails,
#   without touching what is installed, when that build is missing.
set -euo pipefail

REVISION=e900a62473992e070c5e6c5696ee7e2e4c5522eb
REPOSITORY=https://github.com/thesysdev/skills.git

BRIDGE="$(cd "$(dirname "$0")/.." && pwd)"
PROVIDER="${1:-}"
SKILL_DEST="$BRIDGE/skills/openui"
REFERENCE_SOURCE="$PROVIDER/apps/hook/.openui-preview/official-library.json"
REFERENCE_DEST="$BRIDGE/.openui-standard-library.json"

fail() {
	printf 'install-openui-skill: %s\n' "$1" >&2
	exit 1
}

[ -n "$PROVIDER" ] || fail "usage: scripts/install-openui-skill.sh <provider checkout>
  The provider must be checked out and built first (its build writes
  apps/hook/.openui-preview/official-library.json)."

[ -f "$REFERENCE_SOURCE" ] || fail "missing $REFERENCE_SOURCE
  Build the provider first, then run this again:
    (cd \"$PROVIDER/apps/hook\" && bun run build:openui-preview)"

# Download only the pinned revision, into a temporary directory this script
# owns. Nothing from the downloaded repository is executed.
TEMP="$(mktemp -d "$BRIDGE/.openui-skill-download.XXXXXX")"
trap 'rm -rf "$TEMP"' EXIT

git -C "$TEMP" init --quiet
git -C "$TEMP" fetch --quiet --depth=1 "$REPOSITORY" "$REVISION"
git -C "$TEMP" checkout --quiet --detach FETCH_HEAD

HEAD_SHA="$(git -C "$TEMP" rev-parse HEAD)"
[ "$HEAD_SHA" = "$REVISION" ] || fail "downloaded $HEAD_SHA, expected $REVISION"

SOURCE="$TEMP/skills/openui"
[ -f "$SOURCE/SKILL.md" ] || fail "the pinned revision has no skills/openui/SKILL.md"
[ -f "$SOURCE/references/openui-lang.md" ] || fail "the pinned revision has no skills/openui/references/openui-lang.md"

mkdir -p "$BRIDGE/skills"
if [ -e "$SKILL_DEST" ]; then
	# A user's own copy wins over a silent overwrite: identical is a success,
	# anything else is theirs to reconcile.
	diff -qr "$SOURCE" "$SKILL_DEST" >/dev/null || fail "skills/openui exists and differs from ${REVISION:0:12}; move it aside and rerun to install the pinned copy."
	printf 'skills/openui already matches %s\n' "${REVISION:0:12}"
else
	mv "$SOURCE" "$SKILL_DEST"
	printf 'installed skills/openui from %s\n' "${REVISION:0:12}"
fi

# Same filesystem, then a rename: a reader never sees a half-written reference.
TEMP_REFERENCE="$REFERENCE_DEST.tmp.$$"
cp "$REFERENCE_SOURCE" "$TEMP_REFERENCE"
mv -f "$TEMP_REFERENCE" "$REFERENCE_DEST"
printf 'wrote %s\n' "$REFERENCE_DEST"
