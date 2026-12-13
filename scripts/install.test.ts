/**
 * One-command installer (install.sh) and the provider build it drives
 * (scripts/build-provider.sh), against fake remote/tool boundaries.
 *
 * What regresses if this fails:
 *  - a failed preparation run links a plugin or replaces a working one;
 *  - the README command runs a partial download, or runs without omp;
 *  - a rerun rebuilds the provider or refetches the OpenUI skill needlessly;
 *  - a bad upstream build is published into the provider cache;
 *  - a stock npm plugin is replaced instead of refused;
 *  - a failed bridge link leaves no way to retry without rebuilding;
 *  - temporary directories or the install lock survive a run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const INSTALLER = readFileSync(join(REPO_ROOT, "install.sh"), "utf8");
const README_COMMAND =
	'installer=$(curl -fsSL https://raw.githubusercontent.com/oOSomnus/omp-plannotator-native/main/install.sh) && bash -c "$installer"';
const PINNED_PROVIDER = "0cc668eb4a15d6fb281c5bc25b607617492c5c92";
const BRIDGE_SHA_A = "a".repeat(40);
const BRIDGE_SHA_B = "b".repeat(40);
const SKILL_REVISION = (readFileSync(join(REPO_ROOT, "scripts/install-openui-skill.sh"), "utf8").match(/^REVISION=([0-9a-f]+)$/m) ?? [])[1];
if (SKILL_REVISION === undefined) throw new Error("the skill installer has no REVISION pin");
const REAL_GIT = Bun.which("git") ?? "git";
const REAL_BUN = process.execPath;
const REAL_NODE = Bun.which("node");
const BASH = Bun.which("bash") ?? "/bin/bash";

const FAKE_GIT = `#!/usr/bin/env bash
set -euo pipefail
orig=("$@")
dir=""
if [ "\${1:-}" = "-C" ]; then
	dir="$2"
	shift 2
fi
cmd="\${1:-}"
	if [ "$#" -gt 0 ]; then shift; fi
	case "$cmd" in
		clone)
		dest=""
		for a in "$@"; do dest="$a"; done
		kind=provider
		case "$*" in
			*backnotprop/plannotator*) kind=provider ;;
			*oOSomnus/omp-plannotator-native*) kind=bridge ;;
		esac
		mkdir -p "$dest"
		if [ "$kind" = "bridge" ]; then
			cp -R "$FAKE_BRIDGE_SOURCE/." "$dest/"
		fi
		printf '%s\\n' "$kind" > "$dest/.fake-kind"
		printf 'clone-%s\\n' "$kind" >> "$FAKE_LOG/git"
		;;
	rev-parse)
		if [ -n "$dir" ] && [ -f "$dir/.fake-kind" ]; then
			if [ "$(cat "$dir/.fake-kind")" = "bridge" ]; then
				printf '%s\\n' "$FAKE_BRIDGE_SHA"
			else
				printf '%s\\n' "$FAKE_PROVIDER_SHA"
			fi
			exit 0
		fi
		case "$dir" in
			*.openui-skill-download.*)
				printf '%s\\n' "$FAKE_SKILL_SHA"
				exit 0
				;;
		esac
		exec "$REAL_GIT" "\${orig[@]}"
		;;
	apply)
		if [ "\${FAKE_PATCH_FAIL:-}" = "1" ]; then exit 1; fi
		;;
	init|checkout)
		;;
	fetch)
		printf 'fetch\\n' >> "$FAKE_LOG/git"
		if [ "\${FAKE_SKILL_FETCH_FAIL:-}" = "1" ]; then exit 128; fi
		mkdir -p "$dir/skills"
		cp -R "$FAKE_SKILL_SOURCE" "$dir/skills/openui"
		;;
	*)
		exec "$REAL_GIT" "\${orig[@]}"
		;;
esac
`;

const FAKE_BUN = `#!/usr/bin/env bash
set -euo pipefail
probe() {
	[ -n "\${FAKE_NODE-}" ] || return 0
	local report
	report="$("$FAKE_NODE" -p 'JSON.stringify({heapMiB:require("node:v8").getHeapStatistics().heap_size_limit/1048576,stack:Error.stackTraceLimit})')" || return 1
	printf '%s\\t%s\\n' "$1" "$report" >> "$FAKE_LOG/node"
}
case "\${1:-}" in
	install)
		printf 'install\\n' >> "$FAKE_LOG/bun"
		if [ "\${FAKE_BUILD_FAIL:-}" = "install" ]; then exit 1; fi
		exit 0
		;;
	run)
		case "\${2:-}" in
			build:viewer-pin)
				probe viewer
				printf 'viewer\\n' >> "$FAKE_LOG/bun"
				if [ "\${FAKE_BUILD_FAIL:-}" = "viewer" ]; then exit 1; fi
				exit 0
				;;
			build:pi)
				probe build-pi
				printf 'build-pi\\n' >> "$FAKE_LOG/bun"
				if [ "\${FAKE_BUILD_FAIL:-}" = "pi" ]; then exit 1; fi
				mkdir -p apps/pi-extension apps/hook/.openui-preview
				printf '<!doctype html>\\n' > apps/pi-extension/plannotator.html
				printf '{"name":"@plannotator/pi-extension","version":"0.29.29-omp.1","pi":{"extensions":["./"]}}\\n' > apps/pi-extension/package.json
				reference="\${FAKE_REFERENCE-}"
				if [ -z "$reference" ]; then reference='{"components":["Text"]}'; fi
				printf '%s' "$reference" > apps/hook/.openui-preview/official-library.json
				exit 0
				;;
		esac
		;;
esac
exec "$REAL_BUN" "$@"
`;

const FAKE_OMP = `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
	plugin)
		case "\${2:-}" in
			list)
				"$REAL_BUN" -e '
const fs = require("node:fs");
const path = require("node:path");
const modules = path.join(process.argv.at(-1), "node_modules");
const npm = [];
const walk = dir => {
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    if (entry.startsWith("@")) { walk(full); continue; }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(full, "package.json"), "utf8"));
      npm.push({ name: pkg.name, version: pkg.version, path: full, manifest: pkg.omp ?? pkg.pi ?? {}, enabled: true, enabledFeatures: null });
    } catch {}
  }
};
walk(modules);
console.log(JSON.stringify({ npm, marketplace: [] }));
' "$FAKE_OMP_STATE"
				;;
			link)
				target="\${3:?}"
				name="$("$REAL_BUN" -e 'const p = process.argv.at(-1); const pkg = await Bun.file(p + "/package.json").json(); console.log(pkg.name);' "$target")"
				printf 'link\\t%s\\n' "$name" >> "$FAKE_LOG/omp"
				if [ "\${FAKE_LINK_FAIL:-}" = "bridge" ] && [ "$name" = "omp-plannotator-native" ]; then
					printf 'fake omp: link refused\\n' >&2
					exit 1
				fi
				mkdir -p "$FAKE_OMP_STATE/node_modules"
				case "$name" in
					@*) mkdir -p "$FAKE_OMP_STATE/node_modules/\${name%/*}" ;;
				esac
				ln -sfn "$(cd "$target" && pwd)" "$FAKE_OMP_STATE/node_modules/$name"
				;;
		esac
		;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
set -euo pipefail
if [ "\${FAKE_CURL_FAIL:-}" = "1" ]; then exit 22; fi
cat "$FAKE_CURL_SOURCE"
`;

interface RunResult {
	exit: number;
	stdout: string;
	stderr: string;
}

interface Fixture {
	root: string;
	data: string;
	log: string;
	binNoOmp: string;
	bridgeA: string;
	bridgeB: string;
	bridgeC: string;
	run: (overrides?: Record<string, string>) => RunResult;
	runReadme: (overrides?: Record<string, string>) => RunResult;
	linkTarget: (name: string) => string | undefined;
}

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeScript(path: string, content: string): void {
	writeFileSync(path, content);
	chmodSync(path, 0o755);
}

function makeBridgeSource(dir: string, version: string): void {
	mkdirSync(join(dir, "scripts"), { recursive: true });
	mkdirSync(join(dir, "patches"), { recursive: true });
	cpSync(join(REPO_ROOT, "scripts/build-provider.sh"), join(dir, "scripts/build-provider.sh"));
	cpSync(join(REPO_ROOT, "scripts/install-openui-skill.sh"), join(dir, "scripts/install-openui-skill.sh"));
	cpSync(
		join(REPO_ROOT, "patches/plannotator-v0.29.29-omp-plan-review.patch"),
		join(dir, "patches/plannotator-v0.29.29-omp-plan-review.patch"),
	);
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify({ name: "omp-plannotator-native", version, type: "module", omp: { extensions: ["index.ts"] } }, null, 2)}\n`,
	);
}

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "omp-install-"));
	tempRoots.push(root);
	const home = join(root, "home dir");
	const xdg = join(root, "xdg data");
	const data = join(xdg, "omp-plannotator-native");
	const bin = join(root, "bin");
	const binNoOmp = join(root, "bin-no-omp");
	const log = join(root, "log");
	const state = join(root, "omp state");
	const bridgeA = join(root, "bridge-a");
	const bridgeB = join(root, "bridge-b");
	const bridgeC = join(root, "bridge-c");
	const skill = join(root, "skill-source", "skills", "openui");

	for (const dir of [home, xdg, bin, binNoOmp, log, state]) mkdirSync(dir, { recursive: true });
	makeBridgeSource(bridgeA, "0.1.0");
	makeBridgeSource(bridgeB, "0.1.1");
	makeBridgeSource(bridgeC, "0.1.2");
	writeFileSync(join(bridgeC, "patches/plannotator-v0.29.29-omp-plan-review.patch"), "\n", { flag: "a" });
	mkdirSync(join(skill, "references"), { recursive: true });
	writeFileSync(join(skill, "SKILL.md"), "# OpenUI skill\n");
	writeFileSync(join(skill, "references/openui-lang.md"), "# OpenUI Lang\n");

	writeScript(join(bin, "git"), FAKE_GIT);
	writeScript(join(bin, "bun"), FAKE_BUN);
	writeScript(join(bin, "omp"), FAKE_OMP);
	writeScript(join(bin, "curl"), FAKE_CURL);
	for (const name of ["git", "bun", "curl"]) symlinkSync(join(bin, name), join(binNoOmp, name));

	const environment = (overrides: Record<string, string>): Record<string, string> => ({
		...(process.env as Record<string, string>),
		HOME: home,
		XDG_DATA_HOME: xdg,
		PATH: `${bin}:/usr/bin:/bin`,
		REAL_GIT,
		REAL_BUN,
		FAKE_LOG: log,
		FAKE_OMP_STATE: state,
		FAKE_BRIDGE_SOURCE: bridgeA,
		FAKE_BRIDGE_SHA: BRIDGE_SHA_A,
		FAKE_PROVIDER_SHA: PINNED_PROVIDER,
		FAKE_SKILL_SHA: SKILL_REVISION,
		FAKE_SKILL_SOURCE: skill,
		FAKE_CURL_SOURCE: join(REPO_ROOT, "install.sh"),
		...overrides,
	});

	const spawn = (script: string, overrides: Record<string, string>): RunResult => {
		const result = Bun.spawnSync({
			cmd: [BASH, "-c", script],
			cwd: root,
			env: environment(overrides),
			stdout: "pipe",
			stderr: "pipe",
		});
		return { exit: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
	};

	return {
		root,
		data,
		log,
		binNoOmp,
		bridgeA,
		bridgeB,
		bridgeC,
		run: (overrides = {}) => spawn(INSTALLER, overrides),
		runReadme: (overrides = {}) => spawn(README_COMMAND, overrides),
		linkTarget: (name) => {
			try {
				return readlinkSync(join(state, "node_modules", name));
			} catch {
				return undefined;
			}
		},
	};
}

function logLines(f: Fixture, name: string): string[] {
	const path = join(f.log, name);
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
}

const builds = (f: Fixture): number => logLines(f, "bun").filter((line) => line === "build-pi").length;
const fetches = (f: Fixture): number => logLines(f, "git").filter((line) => line === "fetch").length;

describe("install.sh", () => {
	test("installs both plugins through the README command and cleans up", () => {
		const f = fixture();
		const result = f.runReadme();
		expect(result.exit).toBe(0);
		expect(result.stdout).toContain("Installed. Restart OMP or run /restart.");

		const provider = f.linkTarget("@plannotator/pi-extension");
		const bridge = f.linkTarget("omp-plannotator-native");
		expect(provider).toBeDefined();
		expect(provider?.startsWith(`${join(f.data, "providers")}/`)).toBe(true);
		expect(provider?.endsWith("/apps/pi-extension")).toBe(true);
		expect(bridge).toBe(join(f.data, "bridges", BRIDGE_SHA_A));
		expect(existsSync(join(bridge!, "skills", "openui", "SKILL.md"))).toBe(true);
		expect(existsSync(join(bridge!, ".openui-standard-library.json"))).toBe(true);
		expect(readdirSync(f.data).filter((name) => name.startsWith(".install"))).toEqual([]);
	});

	test("stops on an interrupted download", () => {
		const f = fixture();
		const result = f.runReadme({ FAKE_CURL_FAIL: "1" });
		expect(result.exit).not.toBe(0);
		expect(existsSync(f.data)).toBe(false);
	});

	test("reports a missing omp before writing anything", () => {
		const f = fixture();
		const result = f.run({ PATH: `${f.binNoOmp}:/usr/bin:/bin` });
		expect(result.exit).not.toBe(0);
		expect(result.stderr).toContain("Missing required command: omp");
		expect(existsSync(f.data)).toBe(false);
	});

	test("reruns reuse the provider build and the prepared bridge", () => {
		const f = fixture();
		expect(f.run().exit).toBe(0);
		expect(builds(f)).toBe(1);
		expect(fetches(f)).toBe(1);

		const second = f.run();
		expect(second.exit).toBe(0);
		expect(builds(f)).toBe(1);
		expect(fetches(f)).toBe(1);
	});

	test("a new bridge commit reuses the provider checkout", () => {
		const f = fixture();
		expect(f.run().exit).toBe(0);
		const provider = f.linkTarget("@plannotator/pi-extension");
		expect(builds(f)).toBe(1);

		const second = f.run({ FAKE_BRIDGE_SOURCE: f.bridgeB, FAKE_BRIDGE_SHA: BRIDGE_SHA_B });
		expect(second.exit).toBe(0);
		expect(builds(f)).toBe(1);
		expect(fetches(f)).toBe(2);
		expect(f.linkTarget("@plannotator/pi-extension")).toBe(provider);
		expect(f.linkTarget("omp-plannotator-native")).toBe(join(f.data, "bridges", BRIDGE_SHA_B));
	});

	test("provider failures leave the working links and cache in place", () => {
		const f = fixture();
		expect(f.run().exit).toBe(0);
		const provider = f.linkTarget("@plannotator/pi-extension");
		const bridge = f.linkTarget("omp-plannotator-native");
		const providers = (): string[] => readdirSync(join(f.data, "providers"));
		expect(providers()).toHaveLength(1);

		const injections: Record<string, string>[] = [
			{ FAKE_PROVIDER_SHA: "deadbeef" },
			{ FAKE_PATCH_FAIL: "1" },
			{ FAKE_BUILD_FAIL: "pi" },
			{ FAKE_REFERENCE: "{not json" },
		];
		for (const injection of injections) {
			// A changed patch means a cache miss: the new build must fail
			// before anything is published, while the old links keep working.
			const result = f.run({ FAKE_BRIDGE_SOURCE: f.bridgeC, FAKE_BRIDGE_SHA: BRIDGE_SHA_B, ...injection });
			expect(result.exit).not.toBe(0);
			expect(result.stdout).not.toContain("Installed.");
			expect(result.stderr).toContain("build-provider:");
			expect(f.linkTarget("@plannotator/pi-extension")).toBe(provider);
			expect(f.linkTarget("omp-plannotator-native")).toBe(bridge);
			expect(providers()).toHaveLength(1);
			expect(readdirSync(f.data).filter((name) => name.startsWith(".install"))).toEqual([]);
		}
	});

	test("a failed bridge preparation does not publish or relink it", () => {
		const f = fixture();
		expect(f.run().exit).toBe(0);
		const provider = f.linkTarget("@plannotator/pi-extension");
		const bridge = f.linkTarget("omp-plannotator-native");

		const result = f.run({
			FAKE_BRIDGE_SOURCE: f.bridgeB,
			FAKE_BRIDGE_SHA: BRIDGE_SHA_B,
			FAKE_SKILL_FETCH_FAIL: "1",
		});
		expect(result.exit).not.toBe(0);
		expect(result.stdout).not.toContain("Installed.");
		expect(f.linkTarget("@plannotator/pi-extension")).toBe(provider);
		expect(f.linkTarget("omp-plannotator-native")).toBe(bridge);
		expect(readdirSync(join(f.data, "bridges"))).toEqual([BRIDGE_SHA_A]);
	});

	test("refuses to replace a stock Pi extension", () => {
		const f = fixture();
		const stock = join(f.root, "omp state", "node_modules", "@plannotator", "pi-extension");
		mkdirSync(stock, { recursive: true });
		writeFileSync(
			join(stock, "package.json"),
			`${JSON.stringify({ name: "@plannotator/pi-extension", version: "0.29.29" })}\n`,
		);

		const result = f.run();
		expect(result.exit).not.toBe(0);
		expect(result.stderr).toContain("omp plugin uninstall @plannotator/pi-extension");
		expect(result.stdout).not.toContain("Installed.");
		expect(existsSync(join(stock, "package.json"))).toBe(true);
		expect(logLines(f, "git").filter((line) => line.startsWith("clone-"))).toEqual([]);
	});

	test("a failed bridge link keeps the provider link and is retried", () => {
		const f = fixture();
		const first = f.run({ FAKE_LINK_FAIL: "bridge" });
		expect(first.exit).not.toBe(0);
		expect(first.stdout).not.toContain("Installed.");
		expect(first.stderr).toContain("rerun the install command");

		const provider = f.linkTarget("@plannotator/pi-extension");
		expect(provider).toBeDefined();
		expect(existsSync(provider!)).toBe(true);
		expect(f.linkTarget("omp-plannotator-native")).toBeUndefined();
		const bridgeTarget = join(f.data, "bridges", BRIDGE_SHA_A);
		expect(existsSync(bridgeTarget)).toBe(true);
		const built = builds(f);

		const second = f.run();
		expect(second.exit).toBe(0);
		expect(second.stdout).toContain("Installed. Restart OMP or run /restart.");
		expect(builds(f)).toBe(built);
		expect(f.linkTarget("omp-plannotator-native")).toBe(bridgeTarget);
	});

	test.skipIf(!REAL_NODE)("provider builds give Node room and keep the caller's options", () => {
		const cases = [
			{ options: "", heap: [4096, 4352] as const, stack: 10 },
			{ options: "--stack-trace-limit=17", heap: [4096, 4352] as const, stack: 17 },
			{ options: "--max-old-space-size=3072 --stack-trace-limit=17", heap: [3072, 3328] as const, stack: 17 },
		];
		for (const { options, heap, stack } of cases) {
			const f = fixture();
			const result = f.run({ NODE_OPTIONS: options, FAKE_NODE: REAL_NODE! });
			expect(result.exit).toBe(0);
			expect(result.stdout).toContain("Installed. Restart OMP or run /restart.");
			const probes = logLines(f, "node").map((line) => {
				const [stage, report] = line.split("\t");
				return { stage, ...(JSON.parse(report) as { heapMiB: number; stack: number }) };
			});
			expect(probes.map((probe) => probe.stage)).toEqual(["viewer", "build-pi"]);
			for (const probe of probes) {
				expect(probe.heapMiB).toBeGreaterThanOrEqual(heap[0]);
				expect(probe.heapMiB).toBeLessThan(heap[1]);
				expect(probe.stack).toBe(stack);
			}
			expect(f.linkTarget("@plannotator/pi-extension")).toBeDefined();
			expect(f.linkTarget("omp-plannotator-native")).toBe(join(f.data, "bridges", BRIDGE_SHA_A));
		}
	});

	test("refuses to run beside another install", () => {
		const f = fixture();
		mkdirSync(join(f.data, ".install-lock"), { recursive: true });

		const result = f.run();
		expect(result.exit).not.toBe(0);
		expect(result.stderr).toContain("another install is running");
		expect(result.stderr).toContain("rmdir");
		expect(existsSync(join(f.data, ".install-lock"))).toBe(true);
		expect(f.linkTarget("@plannotator/pi-extension")).toBeUndefined();
	});
});
