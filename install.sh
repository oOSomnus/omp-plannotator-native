#!/usr/bin/env bash
# Install or update omp-plannotator-native from the published main branch.
#
# usage: installer=$(curl -fsSL https://raw.githubusercontent.com/oOSomnus/omp-plannotator-native/main/install.sh) && bash -c "$installer"
#
# Downloads the bridge, builds the patched Plannotator provider when its cache
# is empty, prepares the bridge copy, then links both OMP plugins. A failed
# preparation links nothing, so the previous install keeps working.
set -euo pipefail

BRIDGE_URL=https://github.com/oOSomnus/omp-plannotator-native.git
PROVIDER_EXTENSION_PATH=apps/pi-extension

fail() {
	printf 'install: %s\n' "$1" >&2
	exit 1
}

for tool in git bun omp; do
	command -v "$tool" >/dev/null 2>&1 || fail "Missing required command: $tool"
done

[ -n "${HOME:-}" ] || fail "HOME is not set"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/omp-plannotator-native"
case "$DATA_DIR" in
	/*) ;;
	*) fail "the install directory must be absolute: $DATA_DIR" ;;
esac

mkdir -p "$DATA_DIR/bridges" "$DATA_DIR/providers"
LOCK="$DATA_DIR/.install-lock"
if ! mkdir "$LOCK" 2>/dev/null; then
	fail "another install is running (lock: $LOCK). If none is running, confirm that, then remove it with: rmdir \"$LOCK\""
fi
LOCKED=1

WORK=""
cleanup() {
	local status=$?
	if [ -n "$WORK" ] && [ -d "$WORK" ]; then
		rm -rf "$WORK"
	fi
	if [ "${LOCKED:-0}" = "1" ]; then
		rmdir "$LOCK" 2>/dev/null || true
	fi
	exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

WORK="$(mktemp -d "$DATA_DIR/.install.XXXXXX")" || fail "could not create a temporary directory in $DATA_DIR"

# An existing plugin from another source would be replaced silently by `link`.
PLUGIN_LIST="$(omp plugin list --json)" || fail "could not read the installed OMP plugins"
EXISTING="$(printf '%s' "$PLUGIN_LIST" | bun -e '
const list = JSON.parse(await Bun.stdin.text());
for (const plugin of list.npm ?? []) {
	if (plugin.name === "omp-plannotator-native" || plugin.name === "@plannotator/pi-extension") {
		console.log([plugin.name, plugin.version, plugin.path].join("\t"));
	}
}
')" || fail "could not parse the installed OMP plugins"
while IFS=$'\t' read -r name version path; do
	[ -n "$name" ] || continue
	if [ ! -L "$path" ]; then
		fail "refusing to replace $name v$version, which is not a local link. Remove it first: omp plugin uninstall $name"
	fi
	if [ "$name" = "@plannotator/pi-extension" ]; then
		case "$version" in
			*-omp.*) ;;
			*) fail "refusing to replace the unpatched @plannotator/pi-extension v$version. Remove it first: omp plugin uninstall @plannotator/pi-extension" ;;
		esac
	fi
done <<< "$EXISTING"

GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 --branch main "$BRIDGE_URL" "$WORK/bridge" >&2 \
	|| fail "could not download the bridge from $BRIDGE_URL"
BRIDGE_COMMIT="$(git -C "$WORK/bridge" rev-parse HEAD)"

if ! PROVIDER="$(bash "$WORK/bridge/scripts/build-provider.sh" "$DATA_DIR/providers" "$WORK/provider")"; then
	fail "could not build the patched Plannotator provider; nothing was linked"
fi
[ -n "$PROVIDER" ] && [ -d "$PROVIDER" ] || fail "the provider build returned no usable directory"

BRIDGE_TARGET="$DATA_DIR/bridges/$BRIDGE_COMMIT"
if [ ! -d "$BRIDGE_TARGET" ]; then
	(cd "$WORK/bridge" && bash scripts/install-openui-skill.sh "$PROVIDER") >&2 \
		|| fail "could not install the OpenUI skill and reference; nothing was linked"
	[ ! -e "$BRIDGE_TARGET" ] || fail "$BRIDGE_TARGET appeared while preparing; remove the install lock and retry"
	mv "$WORK/bridge" "$BRIDGE_TARGET"
fi

if ! omp plugin link "$PROVIDER/$PROVIDER_EXTENSION_PATH"; then
	fail "could not link the Plannotator provider; rerun the install command"
fi
if ! omp plugin link "$BRIDGE_TARGET"; then
	fail "linked the Plannotator provider, but could not link the bridge; rerun the install command. The completed build is kept, so the rerun only retries the links"
fi

printf 'Installed. Restart OMP or run /restart.\n'
