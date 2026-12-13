/**
 * The native plan bridge: OMP's review options and the failure paths that keep
 * the browser from deciding something OMP did not accept.
 *
 * The decision itself is OMP's. The page picks a choice and role, and the
 * bridge's `approve` callback is the only path that touches
 * `resolvePlanReview`; a browser "approved" event never is. What regresses if
 * this fails:
 *  - the page approves an option or role OMP never offered, or a plan file that
 *    changed under it;
 *  - two decisions reach OMP for one review, or one approval is recorded twice;
 *  - a review OMP already closed is answered as if it were still open;
 *  - notes sent with an approval are dropped, or sent with a fresh execution
 *    that cannot carry them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, PlanReviewRequestedEvent } from "@oh-my-pi/pi-coding-agent";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import extension from "./index";

interface FakeTimer {
	cleared: boolean;
	fire(): void;
}

type PendingReview = Pick<PlanReviewRequestedEvent, "reviewId" | "sessionId" | "options" | "tiers">;

interface ApprovalChoice {
	id: string;
	label: string;
	disabled: boolean;
}

interface OmpApproveResult {
	ok: boolean;
	code?: string;
}

interface CapturedApproval {
	options: { choices: ApprovalChoice[]; tiers: Array<{ role: string }> };
	approve: (
		selection: { choice: string; role?: string },
		feedback?: string,
	) => Promise<OmpApproveResult>;
}

interface CapturedRequest {
	action?: unknown;
	payload?: { planContent?: unknown; planFilePath?: unknown; ompApproval?: CapturedApproval };
	respond: (response: unknown) => void;
}

interface FakeContext {
	mode: "tui";
	hasUI: boolean;
	cwd: string;
	agent: { kind: "main" | "sub"; id: string };
	localProtocolOptions: { getSessionId: () => string } | undefined;
	sessionManager: { getSessionId: () => string };
	ui: { notify: (message: string, type?: string) => void };
	setTimeout: (callback: () => void) => FakeTimer;
	clearTimer: (timer: FakeTimer) => void;
	getPendingPlanReview: () => PendingReview | undefined;
	resolvePlanReview: (
		reviewId: string,
		choice: string,
		input?: { feedback?: string; role?: string },
	) => boolean;
	sessionModes?: { getState: () => { plan: { status: "inactive" | "active" } } };
}

type Handler = (event: unknown, ctx: FakeContext) => unknown;

const COMPACT_OPTIONS: ApprovalChoice[] = [
	{ id: "execute", label: "Approve and execute", disabled: false },
	{ id: "compact", label: "Approve and compact context", disabled: false },
	{ id: "refine", label: "Refine plan", disabled: false },
];

const REVIEW_TIERS = [
	{ role: "slow", provider: "test", model: "slow-model" },
	{ role: "default", provider: "test", model: "default-model" },
];

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
	tempDirs.length = 0;
});

async function makePlan(content = "PLAN") {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plannotator-bridge-"));
	tempDirs.push(dir);
	const file = path.join(dir, "plan.md");
	await fs.writeFile(file, content);
	return { dir, file };
}

function createHarness(cwd: string) {
	const bus = new EventBus();
	const handlers = new Map<string, Handler[]>();
	const notifications: { message: string; type?: string }[] = [];
	const messages: { message: unknown; options: unknown }[] = [];
	const timers: FakeTimer[] = [];
	const resolutions: { reviewId: string; choice: string; input?: { feedback?: string; role?: string } }[] = [];
	const session = { id: "session-1" };
	let pending: PendingReview | undefined;
	let resolveResult = true;
	let beforeResolve: (() => void) | undefined;
	let replyOnStartup = true;
	let startupResponse: unknown = { status: "handled", result: { status: "pending", reviewId: "browser-1" } };
	const requests: CapturedRequest[] = [];

	const ctx: FakeContext = {
		mode: "tui",
		hasUI: true,
		cwd,
		agent: { kind: "main", id: "Main" },
		localProtocolOptions: { getSessionId: () => session.id },
		sessionManager: { getSessionId: () => session.id },
		ui: {
			notify: (message, type) => {
				notifications.push({ message, type });
			},
		},
		setTimeout: callback => {
			const timer: FakeTimer = {
				cleared: false,
				fire() {
					if (this.cleared) return;
					this.cleared = true;
					callback();
				},
			};
			timers.push(timer);
			return timer;
		},
		clearTimer: timer => {
			timer.cleared = true;
		},
		getPendingPlanReview: () => pending,
		resolvePlanReview: (reviewId, choice, input) => {
			resolutions.push({ reviewId, choice, ...(input === undefined ? {} : { input }) });
			beforeResolve?.();
			return resolveResult;
		},
		sessionModes: { getState: () => ({ plan: { status: "inactive" } }) },
	};

	const api = {
		events: bus,
		on: (type: string, handler: Handler) => {
			const list = handlers.get(type) ?? [];
			list.push(handler);
			handlers.set(type, list);
		},
		sendMessage: (message: unknown, options: unknown) => {
			messages.push({ message, options });
		},
		logger: { warn: () => {} },
	};

	// Test double implements only the ExtensionAPI surface the bridge uses.
	extension(api as unknown as ExtensionAPI);

	// The provider half: answer every review request like the plan server does,
	// and keep what the bridge handed it.
	bus.on("plannotator:request", (data: unknown) => {
		const request = data as CapturedRequest;
		requests.push(request);
		if (replyOnStartup) request.respond(startupResponse);
	});

	const fire = (type: string, event: unknown, context: FakeContext = ctx): unknown[] => {
		const results: unknown[] = [];
		for (const handler of handlers.get(type) ?? []) results.push(handler(event, context));
		return results;
	};

	const request = (
		nativeReviewId: string,
		file: string,
		content: string,
		options: ApprovalChoice[] = COMPACT_OPTIONS,
	): void => {
		fire("plan_review_requested", {
			type: "plan_review_requested",
			reviewId: nativeReviewId,
			sessionId: session.id,
			title: "Plan",
			planFilePath: file,
			planContent: content,
			options,
			...(pending?.tiers === undefined ? {} : { tiers: pending.tiers }),
		});
	};

	const result = (reviewId: string, approved: boolean, feedback?: string): void => {
		bus.emit("plannotator:review-result", {
			reviewId,
			approved,
			...(feedback === undefined ? {} : { feedback }),
		});
	};

	return {
		bus,
		ctx,
		notifications,
		messages,
		timers,
		resolutions,
		requests,
		session,
		fire,
		request,
		result,
		/** The approval the bridge handed the page for the most recent request. */
		approval(): CapturedApproval {
			const request_ = requests.at(-1);
			const approval = request_?.payload?.ompApproval;
			if (approval === undefined) throw new Error("the request carried no ompApproval");
			return approval;
		},
		setPending: (
			reviewId: string | undefined,
			meta: Partial<PendingReview> = { tiers: REVIEW_TIERS, options: COMPACT_OPTIONS },
		) => {
			pending = reviewId === undefined ? undefined : { reviewId, sessionId: session.id, ...meta } as PendingReview;
		},
		setResolveResult: (value: boolean) => {
			resolveResult = value;
		},
		/** Run just before the fake OMP answers, to model it changing state as it does. */
		setBeforeResolve: (run: () => void) => {
			beforeResolve = run;
		},
		/** Answer nothing at all: the bridge's startup timer is the only way out. */
		setNoReply: () => {
			replyOnStartup = false;
		},
		setStartupResponse: (value: unknown) => {
			startupResponse = value;
		},
		setProtocolOptions: (value: FakeContext["localProtocolOptions"]) => {
			ctx.localProtocolOptions = value;
		},
	};
}

type Harness = ReturnType<typeof createHarness>;

function hasWarning(harness: Harness): boolean {
	return harness.notifications.some(item => item.type === "warning");
}

describe("native plan bridge: request", () => {
	test("ignores non-main, non-TUI and reviews with nothing approvable", () => {
		return (async () => {
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);

			harness.fire(
				"plan_review_requested",
				{
					type: "plan_review_requested",
					reviewId: "native-sub",
					sessionId: harness.session.id,
					title: "Plan",
					planFilePath: file,
					planContent: "PLAN",
					options: COMPACT_OPTIONS,
				},
				{ ...harness.ctx, agent: { kind: "sub", id: "0-Explore" } },
			);
			expect(harness.requests).toHaveLength(0);

			// Nothing but refine/excute rows OMP already disabled.
			harness.request("native-none", file, "PLAN", [
				{ id: "execute", label: "Approve and execute", disabled: true },
				{ id: "refine", label: "Refine plan", disabled: false },
			]);
			expect(harness.requests).toHaveLength(0);
			expect(hasWarning(harness)).toBe(true);
		})();
	});

	test("sends OMP's rows in OMP's order and forwards the roles", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");

		expect(harness.requests).toHaveLength(1);
		expect(harness.requests[0]?.action).toBe("omp-plan-review");
		const approval = harness.approval();
		expect(approval.options.choices.map(choice => choice.id)).toEqual(["execute", "compact"]);
		expect(approval.options.tiers).toEqual(REVIEW_TIERS);
		expect(harness.timers[0]?.cleared).toBe(true);
	});

	test("keeps a disabled keep row when the review has roles", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN", [
			{ id: "execute", label: "Approve and execute", disabled: false },
			{ id: "keep", label: "Approve and keep context", disabled: true },
		]);
		expect(harness.approval().options.choices.map(choice => choice.id)).toEqual(["execute", "keep"]);
	});
});

describe("native plan bridge: approve", () => {
	test("approves through OMP with the chosen role and carries the notes", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");

		const outcome = await harness.approval().approve({ choice: "compact", role: "slow" }, "keep the changelog");
		expect(outcome).toEqual({ ok: true });
		expect(harness.resolutions).toEqual([
			{ reviewId: "native-1", choice: "compact", input: { role: "slow" } },
		]);
		expect(harness.messages).toEqual([
			{
				message: { customType: "plannotator-approval-notes", content: "keep the changelog", display: true },
				options: { deliverAs: "nextTurn", triggerTurn: false },
			},
		]);
	});

	test("a fresh execution refuses notes, and a settled review is stale", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");

		// The provider refuses this pair too; accepting it here would drop the
		// notes after OMP already took the decision.
		expect(await harness.approval().approve({ choice: "execute", role: "slow" }, "ignored")).toEqual({
			ok: false,
			code: "invalid",
		});
		expect(harness.resolutions).toEqual([]);
		expect(await harness.approval().approve({ choice: "execute", role: "slow" })).toEqual({ ok: true });
		expect(harness.messages).toEqual([]);
		// The record settled; another POST is closed for good, not retryable.
		expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
		expect(harness.resolutions).toHaveLength(1);
	});

	test("one decision per review even from a replayed callback", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");

		const approve = harness.approval().approve;
		const [first, second] = await Promise.all([approve({ choice: "compact", role: "slow" }), approve({ choice: "compact", role: "slow" })]);
		expect([first, second].filter(result_ => result_.ok)).toHaveLength(1);
		expect(harness.resolutions).toHaveLength(1);
	});

	test("a role-less review takes no role, and an unknown role is invalid", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1", { tiers: [], options: COMPACT_OPTIONS });
		harness.request("native-1", file, "PLAN");

		expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "invalid" });
		expect(await harness.approval().approve({ choice: "compact" })).toEqual({ ok: true });
		expect(harness.resolutions).toEqual([{ reviewId: "native-1", choice: "compact" }]);
	});

	test("refuses an option OMP disabled, an unknown option and an unknown role", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN", [
			{ id: "execute", label: "Approve and execute", disabled: false },
			{ id: "keep", label: "Approve and keep context", disabled: true },
		]);

		expect(await harness.approval().approve({ choice: "keep" })).toEqual({ ok: false, code: "invalid" });
		expect(await harness.approval().approve({ choice: "refine" as never })).toEqual({ ok: false, code: "invalid" });
		expect(await harness.approval().approve({ choice: "execute", role: "fast" })).toEqual({ ok: false, code: "invalid" });
		expect(harness.resolutions).toEqual([]);
	});

	test("keep under a role is OMP's call, so its disabled row may be sent", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		const keepRows = [
			{ id: "execute", label: "Approve and execute", disabled: false },
			{ id: "keep", label: "Approve and keep context", disabled: true },
		];
		harness.setPending("native-1", { tiers: REVIEW_TIERS, options: keepRows });
		harness.request("native-1", file, "PLAN", keepRows);

		expect(await harness.approval().approve({ choice: "keep", role: "default" })).toEqual({ ok: true });
		expect(harness.resolutions).toEqual([
			{ reviewId: "native-1", choice: "keep", input: { role: "default" } },
		]);
	});

	test("an option the pending review no longer offers is invalid", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");
		// OMP re-measured: keep disappeared while the page still shows it.
		harness.setPending("native-1", {
			tiers: REVIEW_TIERS,
			options: [{ id: "execute", label: "Approve and execute", disabled: false }],
		});

		expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "invalid" });
	});

	test("refuses when the plan bytes changed, the file is gone, or it cannot be read", async () => {
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			await fs.writeFile(file, "CHANGED");
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
		}
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			await fs.unlink(file);
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
		}
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", path.join(file, "nested.md"), "PLAN");
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "failed" });
			expect(hasWarning(harness)).toBe(true);
			expect(harness.notifications.some(item => item.message.includes("could not re-read the plan"))).toBe(true);
		}
	});

	test("refuses without local protocol options, a pending review, or the same session", async () => {
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			harness.setProtocolOptions(undefined);
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "failed" });
		}
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			harness.setPending(undefined);
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
		}
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			harness.fire("session_switch", { type: "session_switch", reason: "new", previousSessionFile: undefined });
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
		}
	});

	test("maps OMP's refusal: unavailable while it still waits, stale once it is gone", async () => {
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			harness.setResolveResult(false);
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({
				ok: false,
				code: "unavailable",
			});
			// Refused, not settled: another selection can still decide.
			harness.setResolveResult(true);
			expect(await harness.approval().approve({ choice: "execute", role: "slow" })).toEqual({ ok: true });
		}
		{
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");
			harness.setResolveResult(false);
			// OMP drops the review as it refuses: the answer is stale, and a
			// post-resolution `unavailable` would misreport it as retryable.
			harness.setBeforeResolve(() => harness.setPending(undefined));
			expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
			expect(harness.resolutions).toHaveLength(1);
		}
	});

	test("a closed review invalidates the page, and approvals stop", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");
		harness.fire("plan_review_resolved", {
			type: "plan_review_resolved",
			reviewId: "native-1",
			sessionId: harness.session.id,
			choice: "execute",
			by: "local",
		});
		expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({ ok: false, code: "stale" });
		expect(harness.resolutions).toEqual([]);
	});

	test("keeps the native review untouched when startup errors, times out, or returns a bad shape", () => {
		return (async () => {
			for (const response of [
				{ status: "error", error: "boom" },
				{ status: "unavailable" },
				{ status: "handled", result: { status: "pending", reviewId: "" } },
			]) {
				const { dir, file } = await makePlan();
				const harness = createHarness(dir);
				harness.setPending("native-1");
				harness.setStartupResponse(response);
				harness.request("native-1", file, "PLAN");
				expect(harness.requests).toHaveLength(1);
				expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({
					ok: false,
					code: "stale",
				});
				expect(harness.resolutions).toEqual([]);
				expect(hasWarning(harness)).toBe(true);
			}

			// A provider that never answers: the startup timer is the only way out.
			{
				const { dir, file } = await makePlan();
				const harness = createHarness(dir);
				harness.setPending("native-1");
				harness.setNoReply();
				harness.request("native-1", file, "PLAN");
				expect(harness.timers).toHaveLength(1);
				expect(harness.timers[0]!.cleared).toBe(false);
				harness.timers[0]!.fire();
				const warning = harness.notifications.at(-1)?.message ?? "";
				expect(warning).toContain("(timeout)");
				expect(warning).toContain("This browser approval requires the matching OMP-enabled Plannotator provider.");
				// A late acknowledgement arrives after the bridge gave up.
				harness.requests[0]!.respond({ status: "handled", result: { status: "pending", reviewId: "browser-1" } });
				expect(await harness.approval().approve({ choice: "compact", role: "slow" })).toEqual({
					ok: false,
					code: "stale",
				});
				expect(harness.resolutions).toEqual([]);
			}

			// A reply that is no answer at all cancels the wait instead of timing out.
			{
				const { dir, file } = await makePlan();
				const harness = createHarness(dir);
				harness.setPending("native-1");
				harness.setStartupResponse(undefined);
				harness.request("native-1", file, "PLAN");
				expect(harness.timers).toHaveLength(1);
				expect(harness.timers[0]!.cleared).toBe(true);
				harness.timers[0]!.fire();
				expect(harness.resolutions).toEqual([]);
				expect(harness.notifications.at(-1)?.message).toContain(
					"This browser approval requires the matching OMP-enabled Plannotator provider.",
				);
			}
		})();
	});
});

describe("native plan bridge: refusal", () => {
	test("a browser rejection with notes asks OMP to refine the plan", () => {
		return (async () => {
			const { dir, file } = await makePlan();
			const harness = createHarness(dir);
			harness.setPending("native-1");
			harness.request("native-1", file, "PLAN");

			harness.result("browser-1", false, "split this step");
			expect(harness.resolutions).toEqual([
				{ reviewId: "native-1", choice: "refine", input: { feedback: "split this step" } },
			]);
			// A replay does not refine twice.
			harness.result("browser-1", false, "split this step");
			expect(harness.resolutions).toHaveLength(1);
		})();
	});

	test("a rejection without notes leaves the native review alone", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");
		harness.result("browser-1", false);
		harness.result("browser-1", false, "   ");
		expect(harness.resolutions).toEqual([]);
	});

	test("a browser approval event never decides anything", async () => {
		const { dir, file } = await makePlan();
		const harness = createHarness(dir);
		harness.setPending("native-1");
		harness.request("native-1", file, "PLAN");
		harness.result("browser-1", true, "ship it");
		expect(harness.resolutions).toEqual([]);
		expect(harness.messages).toEqual([]);
	});
});

describe("plan presentation prompt", () => {
	const promptEvent = { type: "before_agent_start", reason: "prompt", prompt: "/plan do it", systemPrompt: ["base"] };

	test("a planning prompt in the main TUI session gets the guidance appended", () => {
		const harness = createHarness(process.cwd());
		harness.ctx.sessionModes = { getState: () => ({ plan: { status: "active" } }) };
		const [result_] = harness.fire("before_agent_start", promptEvent);
		expect(result_).toEqual({ systemPrompt: ["base", expect.stringContaining("## TL;DR")] });
		if (!result_ || typeof result_ !== "object" || !("systemPrompt" in result_)) {
			throw new Error("expected before_agent_start to return prompt guidance");
		}
		const { systemPrompt } = result_;
		if (!Array.isArray(systemPrompt) || typeof systemPrompt[1] !== "string") {
			throw new Error("expected the guidance to be the last system prompt entry");
		}
		const guidance = systemPrompt[1];
		for (const requirement of [
			"pyramid principle",
			"Interfaces, modules & invariants",
			"never seen this codebase",
			"shorten the time to understand",
			"keep in mind at once",
			"crosses a boundary between components",
		]) {
			expect(guidance).toContain(requirement);
		}

		const fence = guidance.match(/```openui\n([\s\S]*?)```/);
		expect(fence).not.toBeNull();
		const view = fence![1]!.trim();
		expect(view.startsWith("root = Stack([paths])")).toBe(true);
		for (const line of [
			'paths = Tabs([ready, blocked])',
			'ready = TabItem("ready", "Ready", [readyText])',
			'blocked = TabItem("blocked", "Blocked", [blockedText])',
			'readyText = TextContent(',
			'blockedText = TextContent(',
		]) {
			expect(view).toContain(line);
		}
		expect(guidance).toContain(
			JSON.stringify(fileURLToPath(new URL("./.openui-standard-library.json", import.meta.url))),
		);
	});

	test("leaves every other prompt alone", () => {
		const harness = createHarness(process.cwd());
		harness.ctx.sessionModes = { getState: () => ({ plan: { status: "active" } }) };
		expect(harness.fire("before_agent_start", { ...promptEvent, reason: "revive" })).toEqual([undefined]);
		expect(
			harness.fire("before_agent_start", promptEvent, { ...harness.ctx, agent: { kind: "sub", id: "0-Explore" } }),
		).toEqual([undefined]);
		harness.ctx.sessionModes = { getState: () => ({ plan: { status: "inactive" } }) };
		expect(harness.fire("before_agent_start", promptEvent)).toEqual([undefined]);
	});
});
