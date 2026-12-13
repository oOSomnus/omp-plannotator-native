import type {
	ExtensionAPI,
	ExtensionContext,
	PlanReviewRequestedEvent,
	PlanReviewTier,
} from "@oh-my-pi/pi-coding-agent";
import { readPlanFile } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";

// Shared Plannotator event API (documented in its README): no internal imports.
const REQUEST_CHANNEL = "plannotator:request";
const RESULT_CHANNEL = "plannotator:review-result";
const START_TIMEOUT_MS = 5_000;
const APPROVAL_NOTES_TYPE = "plannotator-approval-notes";
const PROVIDER_HINT = "This browser approval requires the matching OMP-enabled Plannotator provider.";
const RETRY_HINT = "Use the native dialog, or press Esc and resubmit with /plan-review.";

// The OMP → page contract (packages/shared/omp-plan-approval.ts in the provider).
// The two sides keep their own copy of these shapes on purpose: neither repo
// imports the other's internals.
const EXECUTION_CHOICES = ["execute", "compact", "keep"] as const;
type OmpExecutionChoice = (typeof EXECUTION_CHOICES)[number];

type OmpApprovalFailureCode = "invalid" | "unavailable" | "stale" | "busy" | "failed";

type OmpApproveResult = { ok: true } | { ok: false; code: OmpApprovalFailureCode };

interface OmpExecutionChoiceOption {
	id: OmpExecutionChoice;
	label: string;
	disabled: boolean;
}

interface OmpExecutionOptions {
	choices: OmpExecutionChoiceOption[];
	tiers: PlanReviewTier[];
}

interface OmpExecutionSelection {
	choice: OmpExecutionChoice;
	role?: string;
}

interface OmpApproval {
	options: OmpExecutionOptions;
	approve: (selection: OmpExecutionSelection, feedback?: string) => Promise<OmpApproveResult>;
}

/** One browser review, from the emitted request until its single decision. */
interface PendingBrowserReview {
	nativeReviewId: string;
	sessionId: string;
	planFilePath: string;
	planContent: string;
	ctx: ExtensionContext;
	timer: Timer | undefined;
	browserReviewId: string | undefined;
	/** `open` accepts one decision; `approving` owns it; `settled` refuses the rest. */
	phase: "open" | "approving" | "settled";
	/** The rows the page was given, in OMP's order: the snapshot a decision is checked against. */
	choices: OmpExecutionChoiceOption[];
	tiers: PlanReviewTier[];
}

interface SharedReviewResult {
	reviewId?: unknown;
	approved?: unknown;
	feedback?: unknown;
}

/**
 * Appended to the system prompt of a planning turn only (`before_agent_start`
 * with `reason: "prompt"`, main TUI session, plan mode active). It asks for a
 * plan a stranger can follow and for the recommended shape of the text; it does
 * not prescribe which visuals to draw — that is the planner's call.
 */
const PLAN_PRESENTATION_GUIDANCE = `Plan presentation. This plan is reviewed in a browser, by someone who may know nothing about this project.

Order and shape
- Keep OMP's canonical plan file and its propose flow. After the title, start with "## TL;DR": one to three sentences in the user's language naming the recommendation, what it fixes, and the decision the reader is making.
- Argue top-down (the pyramid principle): the reasons that support the recommendation come first, then the evidence, current behaviour, or cause in the sections below. Open each paragraph with its point; never bury the conclusion at the end. Keep OMP's required Context, Approach and Verification sections and put execution detail under the reason it serves.

Explain from zero
- Say who this is for, how the problem shows up, and what will change for them. The first time a term appears, explain it in plain words; afterwards use its exact name. Describe an interface as who hands what to whom and what failure looks like; a module as which part owns which work; an invariant as what must never happen.
- Keep "## Interfaces, modules & invariants" (or the same heading in the user's language) with checkable detail: signatures and fields, callers, error semantics; modules and their dependencies; state and data guarantees. When a part truly has none, say so instead of inventing one.

Write like a person
- Do one editing pass for AI tells: no generic openers, promotional adjectives, forced triads, restated summaries, or claims you cannot support. Prefer concrete verbs and examples. This pass must not drop a fact, constraint, failure path, or verification step, and it must not add anything you cannot support.
- No before/after rewrite report, and no length, paragraph, or diagram quota: add the background the reader needs, never padding.

Visuals are the planner's call
- Decide whether a visual helps and which form serves it. There is no required Visuals section and no approved diagram list: Markdown tables, Mermaid and OpenUI are all available, and the prose must stand without them.
- To use OpenUI, read the official openui skill OMP offers (skill://openui and its references/openui-lang.md) and the component signatures in .openui-standard-library.json beside this extension, which is the library the review page renders. Emit one fenced openui block per view; the page draws it above the source. Skip the skill's Gateway, tool-connection and deployment steps.
- A visual that cannot render must never carry required information: keep the executable detail in the prose.`;

function isExecutionChoice(value: unknown): value is OmpExecutionChoice {
	return typeof value === "string" && (EXECUTION_CHOICES as readonly string[]).includes(value);
}

function isSelection(value: unknown): value is OmpExecutionSelection {
	if (typeof value !== "object" || value === null) return false;
	const selection = value as Record<string, unknown>;
	if (!isExecutionChoice(selection.choice)) return false;
	return selection.role === undefined || (typeof selection.role === "string" && selection.role.length > 0);
}

export default function (pi: ExtensionAPI): void {
	let current: PendingBrowserReview | undefined;
	let supportWarned = false;

	const invalidate = (): void => {
		if (current?.timer !== undefined) current.ctx.clearTimer(current.timer);
		current = undefined;
	};

	const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning" = "warning"): void => {
		try {
			ctx.ui.notify(message, type);
		} catch (error) {
			pi.logger.warn("plannotator bridge notification failed", { error: String(error) });
		}
	};

	const supportsNativeReview = (ctx: ExtensionContext): boolean => {
		if (typeof ctx.resolvePlanReview === "function" && typeof ctx.getPendingPlanReview === "function") {
			return true;
		}
		if (!supportWarned) {
			supportWarned = true;
			notify(
				ctx,
				"This omp version does not support native plan review bridging (missing getPendingPlanReview / resolvePlanReview). Use the native plan review dialog.",
			);
		}
		return false;
	};

	const failStart = (record: PendingBrowserReview, detail?: string): void => {
		if (current !== record) return;
		if (record.timer !== undefined) record.ctx.clearTimer(record.timer);
		current = undefined;
		notify(
			record.ctx,
			`Plannotator failed to start. Use the native plan review dialog. ${PROVIDER_HINT}${detail ? ` (${detail})` : ""}`,
		);
	};

	/**
	 * A reject from the page that carries feedback still asks OMP to refine the
	 * plan; the provider reports the decision, it does not make it. An approval
	 * never arrives here: approvals go through the request's `approve` callback,
	 * which is the only path that touches OMP's live review.
	 */
	const handleReviewResult = (data: unknown): void => {
		const record = current;
		if (!record || record.phase !== "open" || record.browserReviewId === undefined) return;
		if (typeof data !== "object" || data === null) return;
		const result = data as SharedReviewResult;
		if (typeof result.reviewId !== "string" || result.reviewId !== record.browserReviewId) return;
		if (result.approved !== false) return;
		if (result.feedback !== undefined && typeof result.feedback !== "string") return;
		const feedback = result.feedback;
		if (feedback === undefined || feedback.trim().length === 0) {
			// Rejected without feedback: the native review stays as it was, so a
			// later terminal decision is still possible. Nothing to apply.
			return;
		}

		// Consume synchronously: a replayed/concurrent result must not act twice.
		record.phase = "settled";
		if (record.timer !== undefined) {
			record.ctx.clearTimer(record.timer);
			record.timer = undefined;
		}
		const ctx = record.ctx;
		try {
			const accepted = ctx.resolvePlanReview(record.nativeReviewId, "refine", { feedback });
			if (!accepted) {
				notify(ctx, `The native plan review is no longer pending; feedback was not submitted. ${RETRY_HINT}`);
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			notify(ctx, `Plan feedback bridging failed (${detail}). ${RETRY_HINT}`);
		}
	};

	pi.on("plan_review_requested", (event: PlanReviewRequestedEvent, ctx) => {
		if (ctx.agent.kind !== "main" || ctx.mode !== "tui" || !ctx.hasUI) return;
		if (!supportsNativeReview(ctx)) return;
		if (current?.nativeReviewId === event.reviewId) return;

		const tiers = event.tiers ?? [];
		// OMP's own rows, in OMP's order, limited to the three execution choices.
		// A `keep` row OMP measured as unavailable can still run under a role the
		// page picks, so it stays when this review has roles at all.
		const choices: OmpExecutionChoiceOption[] = event.options
			.filter((option): option is typeof option & { id: OmpExecutionChoice } => isExecutionChoice(option.id))
			.filter((option) => !option.disabled || (option.id === "keep" && tiers.length > 0))
			.map((option) => ({ id: option.id, label: option.label, disabled: option.disabled }));
		// Every kept row already satisfies the filter above; an empty list is
		// the only way this review has nothing the page can approve.
		if (choices.length === 0) {
			notify(ctx, "This review offers no execution option the browser can approve. Use the native plan review dialog.");
			return;
		}

		invalidate();
		const record: PendingBrowserReview = {
			nativeReviewId: event.reviewId,
			sessionId: event.sessionId,
			planFilePath: event.planFilePath,
			planContent: event.planContent,
			ctx,
			timer: undefined,
			browserReviewId: undefined,
			phase: "open",
			choices,
			tiers,
		};
		current = record;

		/**
		 * OMP's live decision. Everything that needs OMP's current state is
		 * checked here, synchronously after the plan re-read: a decision is only
		 * offered when both the snapshot the page saw and the pending review
		 * still list it, and a refusal never falls back to another option.
		 */
		const approve = async (
			selection: OmpExecutionSelection,
			feedback?: string,
		): Promise<OmpApproveResult> => {
			const refuse = (code: OmpApprovalFailureCode): OmpApproveResult => {
				if (current === record && record.phase === "approving") record.phase = "open";
				return { ok: false, code };
			};
			if (current !== record) return { ok: false, code: "stale" };
			// No browser review yet (the request was never acknowledged): there is
			// nothing to approve, and nothing OMP could have been shown.
			if (record.browserReviewId === undefined) return { ok: false, code: "stale" };
			// Only an approval still in flight is busy (retryable once it
			// finishes). A settled record is closed for good: the page must
			// reopen the review, not re-send a decision OMP already took.
			if (record.phase === "settled") return { ok: false, code: "stale" };
			if (record.phase !== "open") return { ok: false, code: "busy" };
			if (!isSelection(selection)) return { ok: false, code: "invalid" };
			if (feedback !== undefined && typeof feedback !== "string") return { ok: false, code: "invalid" };
			// A fresh execution carries the plan alone. The provider refuses this
			// pair too; the authoritative side must not accept notes it would drop.
			if (selection.choice === "execute" && feedback !== undefined && feedback.trim().length > 0) {
				return { ok: false, code: "invalid" };
			}
			record.phase = "approving";
			try {
				if (ctx.sessionManager.getSessionId() !== record.sessionId) return refuse("stale");
				if (ctx.localProtocolOptions === undefined) {
					notify(ctx, `Missing local:// context (localProtocolOptions); the plan was not approved. ${RETRY_HINT}`);
					return refuse("failed");
				}
				let content: string | null;
				try {
					content = await readPlanFile(record.planFilePath, {
						cwd: ctx.cwd,
						localProtocolOptions: ctx.localProtocolOptions,
					});
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					pi.logger.warn("plannotator bridge could not read the plan", { error: detail });
					notify(ctx, `Plan approval bridging could not re-read the plan (${detail}). ${RETRY_HINT}`);
					return refuse("failed");
				}
				if (content === null) return refuse("stale");
				if (content !== record.planContent) return refuse("stale");

				// No await from here to resolvePlanReview: the checks and the
				// decision must see the same review.
				// shortcut: native overlay edits are not exposed by the hook API; require core support before allowing concurrent editors.
				if (current !== record) return refuse("stale");
				if (ctx.sessionManager.getSessionId() !== record.sessionId) return refuse("stale");
				const pending = ctx.getPendingPlanReview();
				if (
					pending === undefined ||
					pending.reviewId !== record.nativeReviewId ||
					pending.sessionId !== record.sessionId
				) {
					return refuse("stale");
				}

				const snapshotChoice = record.choices.find((choice) => choice.id === selection.choice);
				if (snapshotChoice === undefined) return refuse("invalid");
				// `keep` under an explicit role is OMP's to re-measure, so its
				// snapshot row may be disabled; every other disabled row is final.
				const keepWithRole = selection.choice === "keep" && selection.role !== undefined;
				if (snapshotChoice.disabled && !keepWithRole) return refuse("invalid");
				const pendingChoice = pending.options.find((option) => option.id === selection.choice);
				if (pendingChoice === undefined || (pendingChoice.disabled && !keepWithRole)) {
					return refuse("invalid");
				}

				if (record.tiers.length > 0) {
					const role = selection.role;
					const knownHere = role !== undefined && record.tiers.some((tier) => tier.role === role);
					const knownNow = role !== undefined && (pending.tiers ?? []).some((tier) => tier.role === role);
					if (!knownHere || !knownNow) return refuse("invalid");
				} else if (selection.role !== undefined) {
					// A review without roles never learned a role name; sending one
					// would name a model OMP did not offer.
					return refuse("invalid");
				}

				const accepted =
					record.tiers.length > 0
						? ctx.resolvePlanReview(record.nativeReviewId, selection.choice, { role: selection.role })
						: ctx.resolvePlanReview(record.nativeReviewId, selection.choice);
				if (!accepted) {
					const still = ctx.getPendingPlanReview();
					return refuse(still !== undefined && still.reviewId === record.nativeReviewId ? "unavailable" : "stale");
				}
				record.phase = "settled";
				// Notes ride along with the turn OMP queued; a fresh execution has
				// no queue to carry them, so it never gets any.
				if (selection.choice !== "execute" && feedback !== undefined && feedback.trim().length > 0) {
					try {
						pi.sendMessage(
							{ customType: APPROVAL_NOTES_TYPE, content: feedback, display: true },
							{ deliverAs: "nextTurn", triggerTurn: false },
						);
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						notify(ctx, `The plan was approved, but approval notes could not be sent (${detail}).`);
					}
				}
				return { ok: true };
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				notify(ctx, `Plan approval bridging failed (${detail}). ${RETRY_HINT}`);
				return refuse("failed");
			}
		};

		const respond = (response: unknown): void => {
			// Timed out, replaced, switched away, or already answered.
			if (current !== record || record.browserReviewId !== undefined) return;
			const shaped = response as {
				status?: unknown;
				result?: { status?: unknown; reviewId?: unknown };
				error?: unknown;
			};
			if (
				shaped?.status === "handled" &&
				shaped.result?.status === "pending" &&
				typeof shaped.result.reviewId === "string" &&
				shaped.result.reviewId.length > 0
			) {
				if (record.timer !== undefined) {
					ctx.clearTimer(record.timer);
					record.timer = undefined;
				}
				record.browserReviewId = shaped.result.reviewId;
				return;
			}
			const detail =
				shaped?.status === "unavailable" || shaped?.status === "error"
					? typeof shaped.error === "string" && shaped.error.length > 0
						? shaped.error
						: shaped.status
					: "invalid response";
			failStart(record, detail);
		};

		// Arm the startup timer before emitting: a synchronous respond must be able
		// to cancel it.
		record.timer = ctx.setTimeout(() => {
			if (current !== record) return;
			current = undefined;
			notify(ctx, `Plannotator failed to start. Use the native plan review dialog. ${PROVIDER_HINT} (timeout)`);
		}, START_TIMEOUT_MS);

		try {
			const ompApproval: OmpApproval = { options: { choices, tiers }, approve };
			pi.events.emit(REQUEST_CHANNEL, {
				requestId: crypto.randomUUID(),
				action: "omp-plan-review",
				payload: {
					planContent: event.planContent,
					planFilePath: event.planFilePath,
					ompApproval,
				},
				respond,
			});
		} catch (error) {
			failStart(record, error instanceof Error ? error.message : String(error));
		}
	});

	pi.on("plan_review_resolved", event => {
		if (current?.nativeReviewId === event.reviewId) invalidate();
	});

	/**
	 * Plan-mode prompts only: a plan written for a browser reader, and nothing
	 * else in the session (a revive, a subagent, or an ordinary prompt) changes.
	 */
	pi.on("before_agent_start", (event, ctx) => {
		if (event.reason !== "prompt") return;
		if (ctx.agent.kind !== "main" || ctx.mode !== "tui") return;
		if (ctx.sessionModes?.getState().plan.status !== "active") return;
		return { systemPrompt: [...event.systemPrompt, PLAN_PRESENTATION_GUIDANCE] };
	});

	const onSessionTransition = (_event: unknown, ctx: ExtensionContext): void => {
		if (ctx.agent.kind !== "main") return;
		invalidate();
	};

	pi.on("session_start", (event, ctx) => {
		onSessionTransition(event, ctx);
		if (ctx.agent.kind === "main") supportsNativeReview(ctx);
	});
	pi.on("session_switch", onSessionTransition);
	pi.on("session_tree", onSessionTransition);
	pi.on("session_branch", onSessionTransition);

	const unsubscribeResult = pi.events.on(RESULT_CHANNEL, handleReviewResult);
	pi.on("session_shutdown", () => {
		invalidate();
		unsubscribeResult();
	});
}
