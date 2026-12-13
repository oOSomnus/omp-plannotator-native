#!/usr/bin/env bash
# Build a pinned, patched Plannotator provider and cache the finished checkout.
#
# usage: scripts/build-provider.sh <cache-dir> <staging-dir>
#
# <staging-dir> must not exist; it is removed when this script fails.
# Prints the cached checkout's absolute path on success. Build output and
# errors go to stderr.
set -euo pipefail

UPSTREAM_URL=https://github.com/backnotprop/plannotator.git
UPSTREAM_TAG=v0.29.29
UPSTREAM_COMMIT=0cc668eb4a15d6fb281c5bc25b607617492c5c92

fail() {
	printf 'build-provider: %s\n' "$1" >&2
	exit 1
}

[ "$#" -eq 2 ] || fail "usage: scripts/build-provider.sh <cache-dir> <staging-dir>"
CACHE_DIR="$1"
STAGING_DIR="$2"
[ -n "$CACHE_DIR" ] || fail "cache directory is empty"
[ ! -e "$STAGING_DIR" ] || fail "$STAGING_DIR already exists"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PATCH="$ROOT/patches/plannotator-v0.29.29-omp-plan-review.patch"
[ -f "$PATCH" ] || fail "missing $PATCH"

PATCH_HASH="$(git hash-object "$PATCH")"
TARGET="$CACHE_DIR/$UPSTREAM_COMMIT-$PATCH_HASH"

if [ -d "$TARGET" ]; then
	printf '%s\n' "$(cd "$TARGET" && pwd)"
	exit 0
fi

cleanup() {
	local status=$?
	if [ "$status" -ne 0 ] && [ -d "$STAGING_DIR" ]; then
		rm -rf "$STAGING_DIR"
	fi
	exit "$status"
}
trap cleanup EXIT

mkdir -p "$CACHE_DIR" "$(dirname "$STAGING_DIR")"

GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 --branch "$UPSTREAM_TAG" "$UPSTREAM_URL" "$STAGING_DIR" \
	|| fail "could not clone $UPSTREAM_URL at $UPSTREAM_TAG"
HEAD_COMMIT="$(git -C "$STAGING_DIR" rev-parse HEAD)"
[ "$HEAD_COMMIT" = "$UPSTREAM_COMMIT" ] || fail "checked out $HEAD_COMMIT, expected $UPSTREAM_COMMIT"

git -C "$STAGING_DIR" apply "$PATCH" || fail "the patch does not apply to $UPSTREAM_TAG"

# Vite's default Node heap (~2 GiB here) is too small; a later user flag still wins.
if ! (
	cd "$STAGING_DIR" &&
		bun install --frozen-lockfile &&
		export NODE_OPTIONS="--max-old-space-size=4096${NODE_OPTIONS:+ $NODE_OPTIONS}" &&
		bun run build:viewer-pin &&
		NODE_ENV=production bun run build:pi
) >&2; then
	fail "the provider build failed"
fi

HTML="$STAGING_DIR/apps/pi-extension/plannotator.html"
REFERENCE="$STAGING_DIR/apps/hook/.openui-preview/official-library.json"
[ -s "$HTML" ] || fail "the build did not produce $HTML"
[ -s "$REFERENCE" ] || fail "the build did not produce $REFERENCE"
bun -e 'JSON.parse(await Bun.file(process.argv.at(-1)).text())' "$REFERENCE" >/dev/null 2>&1 \
	|| fail "$REFERENCE is not valid JSON"

[ ! -e "$TARGET" ] || fail "$TARGET appeared while building; remove the install lock and retry"
mv "$STAGING_DIR" "$TARGET"
printf '%s\n' "$(cd "$TARGET" && pwd)"
