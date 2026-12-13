/**
 * The skill installer's decision paths (scripts/install-openui-skill.sh):
 * "fail before touching what is installed".
 *
 * A fake `git` on PATH supplies the pinned download and its revision, so the
 * tests need no network. What regresses if this fails:
 *  - an empty or truncated provider artifact replaces a working reference;
 *  - a differing installed skill is overwritten, or the reason is hidden;
 *  - a failed fetch aborts with no guidance;
 *  - temporary files or download directories survive a failure;
 *  - a mismatch in the pinned revision is installed anyway.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const INSTALLER = join(REPO_ROOT, "scripts/install-openui-skill.sh");
const revision = (readFileSync(INSTALLER, "utf8").match(/^REVISION=([0-9a-f]+)$/m) ?? [])[1];
if (revision === undefined) throw new Error("the installer has no REVISION pin");

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const write = (file: string, content: string): void => {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, content);
};

interface Fixture {
	root: string;
	bridge: string;
	provider: string;
	reference: string;
	skill: string;
	run: (options?: { provider?: boolean; sha?: string; gitFailure?: "fetch" }) => { exit: number; stdout: string; stderr: string };
}

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "omp-openui-install-"));
	tempRoots.push(root);
	const bridge = join(root, "bridge");
	const provider = join(root, "provider");
	const bin = join(root, "bin");
	const source = join(root, "source", "skills", "openui");
	const reference = join(bridge, ".openui-standard-library.json");
	const skill = join(bridge, "skills", "openui");

	mkdirSync(join(bridge, "scripts"), { recursive: true });
	writeFileSync(join(bridge, "scripts", "install-openui-skill.sh"), readFileSync(INSTALLER));
	write(join(source, "SKILL.md"), "# OpenUI skill\n");
	write(join(source, "references", "openui-lang.md"), "# OpenUI Lang\n");
	write(join(provider, "apps/hook/.openui-preview/official-library.json"), '{"components":["Text"]}\n');

	mkdirSync(bin, { recursive: true });
	const fakeGit = join(bin, "git");
	writeFileSync(fakeGit, `#!/usr/bin/env bash
set -euo pipefail
cmd=""
dir=""
while [ $# -gt 0 ]; do
	case "$1" in
		-C) dir="$2"; shift 2 ;;
		*) if [ -z "$cmd" ]; then cmd="$1"; fi; shift ;;
	esac
done
case "$cmd" in
	init|checkout) exit 0 ;;
	fetch)
		if [ "\${FAKE_GIT_FAIL:-}" = "fetch" ]; then
			printf 'fatal: not our ref\\n' >&2
			exit 128
		fi
		mkdir -p "$dir/skills"
		cp -R "$FAKE_SOURCE" "$dir/skills/openui"
		;;
	rev-parse) printf '%s\\n' "\${FAKE_GIT_SHA:?}" ;;
	*) exit 0 ;;
esac
`);
	chmodSync(fakeGit, 0o755);

	return {
		root,
		bridge,
		provider,
		reference,
		skill,
		run: (options = {}) => {
			const env = {
				...process.env,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				FAKE_SOURCE: source,
				FAKE_GIT_SHA: options.sha ?? revision,
				...(options.gitFailure === undefined ? {} : { FAKE_GIT_FAIL: options.gitFailure }),
			};
			const result = Bun.spawnSync({
				cmd: ["bash", join(bridge, "scripts", "install-openui-skill.sh"), ...(options.provider === false ? [] : [provider])],
				cwd: bridge,
				env,
				stdout: "pipe",
				stderr: "pipe",
			});
			return { exit: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
		},
	};
}

function leftovers(directory: string): string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory).filter((name) => name.startsWith(".openui-skill-download.") || name.includes(".openui-standard-library.json.tmp."));
}

describe("install-openui-skill", () => {
	test("refuses to run without a provider checkout", () => {
		const f = fixture();
		const result = f.run({ provider: false });
		expect(result.exit).toBe(1);
		expect(result.stderr).toContain("usage: scripts/install-openui-skill.sh");
		expect(existsSync(f.skill)).toBe(false);
	});

	test("stops before installing when the provider build is missing", () => {
		const f = fixture();
		rmSync(join(f.provider, "apps/hook/.openui-preview/official-library.json"));
		const result = f.run();
		expect(result.exit).toBe(1);
		expect(result.stderr).toContain("missing");
		expect(existsSync(f.skill)).toBe(false);
		expect(existsSync(f.reference)).toBe(false);
	});

	test("rejects a downloaded revision that is not the pin", () => {
		const f = fixture();
		const result = f.run({ sha: "deadbeef" });
		expect(result.exit).toBe(1);
		expect(result.stderr).toContain("downloaded deadbeef");
		expect(existsSync(f.skill)).toBe(false);
		expect(leftovers(f.bridge)).toEqual([]);
	});

	test("keeps a differing installed skill and prints what differs", () => {
		const f = fixture();
		write(join(f.skill, "SKILL.md"), "# the user's copy\n");
		const result = f.run();
		expect(result.exit).toBe(1);
		expect(result.stderr).toContain("skills/openui exists and differs");
		expect(result.stderr).toContain("SKILL.md");
		expect(readFileSync(join(f.skill, "SKILL.md"), "utf8")).toBe("# the user's copy\n");
		expect(existsSync(f.reference)).toBe(false);
		expect(leftovers(f.bridge)).toEqual([]);
	});

	test("rejects an empty or malformed provider artifact without replacing the reference", () => {
		const f = fixture();
		const artifact = join(f.provider, "apps/hook/.openui-preview/official-library.json");
		write(f.reference, '{"previously":"working"}\n');

		write(artifact, "");
		const empty = f.run();
		expect(empty.exit).toBe(1);
		expect(empty.stderr).toContain("is empty");
		expect(readFileSync(f.reference, "utf8")).toBe('{"previously":"working"}\n');

		write(artifact, "{not json");
		const malformed = f.run();
		expect(malformed.exit).toBe(1);
		expect(malformed.stderr).toContain("is not valid JSON");
		expect(readFileSync(f.reference, "utf8")).toBe('{"previously":"working"}\n');
		expect(leftovers(f.bridge)).toEqual([]);
	});

	test("reports a fetch failure with guidance instead of a bare git error", () => {
		const f = fixture();
		const result = f.run({ gitFailure: "fetch" });
		expect(result.exit).toBe(1);
		expect(result.stderr).toContain("could not fetch");
		expect(result.stderr).toContain("pinned revision");
		expect(existsSync(f.skill)).toBe(false);
		expect(leftovers(f.bridge)).toEqual([]);
	});

	test("installs the pinned skill and the provider reference", () => {
		const f = fixture();
		const artifact = readFileSync(join(f.provider, "apps/hook/.openui-preview/official-library.json"), "utf8");
		const result = f.run();
		expect(result.exit).toBe(0);
		expect(readFileSync(join(f.skill, "SKILL.md"), "utf8")).toBe("# OpenUI skill\n");
		expect(existsSync(join(f.skill, "references", "openui-lang.md"))).toBe(true);
		expect(readFileSync(f.reference, "utf8")).toBe(artifact);
		expect(leftovers(f.bridge)).toEqual([]);
	});
});
