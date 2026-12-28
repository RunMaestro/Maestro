import { isDurableCueEvent, authorizePluginCueEvent } from './triggers/cue-plugin-trigger-source';
import * as crypto from 'crypto';
import type { MainLogLevel } from '../../shared/logger-types';
import type {
	CueAutoRunConfig,
	CueCommand,
	CueEvent,
	CueNotifyConfig,
	CueSettings,
	CueSubscription,
} from './cue-types';
import { recordTriggerFired } from './cue-telemetry';
import { cueTurnSettingsOf, type CueTurnSettings } from '../../shared/cue/turn-settings';
import type { CueLogPayload } from '../../shared/cue-log-types';
import {
	resolveCueGateDecision,
	withCueGateRecord,
	type CueGateCheck,
	type CueGateEvaluator,
	type CueGateRecord,
} from '../../shared/cue/gate';
import {
	allowedCueInjectionRecord,
	collectCueInjectionTargets,
	isCueInjectionSettled,
	ownTextCueInjectionRecord,
	resolveCueInjectionDecision,
	resolveCueInjectionScreen,
	screenCueInjectionTargets,
	withCueInjectionOwnText,
	withCueInjectionRecord,
	type CueInjectionCheck,
	type CueInjectionOwnText,
	type CueInjectionRecord,
	type CueInjectionScorer,
	type CueInjectionScreenPlan,
	type CueInjectionTarget,
} from '../../shared/cue/injection-screen';
import type { CueSecondOpinion } from '../../shared/cue/injection-second-opinion';
import { isStartedByCue } from '../../shared/cue/battery-hold';
import {
	cueOutsideScoredText,
	gitHubItemHost,
	isCueGitHubEventType,
	splitGitHubOutsideTexts,
} from '../../shared/cue/outside-text';
import { createKeyedWriteQueue } from '../../shared/keyedWriteQueue';
import { captureException } from '../utils/sentry';
import { hashInjectionTargets, type CueInjectionQuarantine } from './cue-injection-quarantine';
import { buildCueTemplateContext } from './cue-template-context-builder';
import { resolveSourceOutputMaxChars } from './cue-output-filter';
import type { CueDispatchPolicyContext } from './cue-queue-persistence';
import { resolveFanOutTargets } from '../../shared/cue/fan-out-targets';
import type { CueBatteryRelease, CueHoldableDispatch } from './cue-battery-hold';

export type { CueDispatchPolicyContext };

/** A dispatch a subscription's `gate` skipped. Nothing was spawned for it. */
export interface CueGatedDispatch {
	ownerSessionId: string;
	subscription: CueSubscription;
	/** The event, carrying the gate record (see `withCueGateRecord`). */
	event: CueEvent;
	record: CueGateRecord;
	/** When the gate check began, so the recorded event spans the check. */
	startedAt: number;
	chainRootId?: string;
	parentEventId?: string;
}

/** A dispatch the prompt-injection screen refused. Nothing was spawned for it. */
export interface CueBlockedDispatch {
	ownerSessionId: string;
	subscription: CueSubscription;
	/** The event, carrying the screen record (see `withCueInjectionRecord`). */
	event: CueEvent;
	record: CueInjectionRecord;
	/** The user already knows about this exact text, so it needs no new notice. */
	repeat: boolean;
	/** When the checks began, so the recorded event spans them. */
	startedAt: number;
	chainRootId?: string;
	parentEventId?: string;
}

/** What one event has to be screened for: the plan, and the values it filled. */
interface CueInjectionScreenWork {
	plan: CueInjectionScreenPlan;
	targets: CueInjectionTarget[];
	/** What a user's decision about this event is bound to. */
	contentHash: string;
	/** What was left out of `targets`, once the author was looked up. */
	own?: CueInjectionOwnText;
}

/** An outside event whose screen has not answered yet. */
interface CueUnansweredScreen {
	ownerSessionId: string;
	subscriptionName: string;
	event: CueEvent;
	work: CueInjectionScreenWork;
}

/**
 * The user read a quarantined event and let it run. Passed beside the event,
 * never on its payload: a payload is written by whoever sent it.
 */
export interface CueDispatchApproval {
	/** The hash of the text they read. Other text is screened as usual. */
	injectionContentHash: string;
}

export interface CueDispatchSession {
	id: string;
	name: string;
	projectRoot?: string;
}

export interface CueDispatchServiceDeps {
	getSessions: () => CueDispatchSession[];
	getSessionSettings?: (sessionId: string) => CueSettings | undefined;
	executeRun: (
		sessionId: string,
		prompt: string,
		event: CueEvent,
		subscriptionName: string,
		pipelineName: string | undefined,
		outputPrompt?: string,
		chainDepth?: number,
		cliOutput?: { target: string },
		action?: CueSubscription['action'],
		command?: CueCommand,
		chainRootId?: string,
		parentEventId?: string,
		notify?: CueNotifyConfig,
		autoRun?: CueAutoRunConfig,
		turnSettings?: CueTurnSettings,
		dispatchPolicy?: CueDispatchPolicyContext
	) => void | boolean;
	onLog: (level: MainLogLevel, message: string, data?: unknown) => void;
	/**
	 * Optional metadata-only hook fired once per subscription dispatch, carrying
	 * the source event TYPE only (never prompt text). Used to surface `cue.fired`
	 * to subscribed plugins; best-effort and must never throw into dispatch.
	 */
	onTriggerFired?: (eventType: string) => void;
	/**
	 * Answers a subscription's `gate` condition against the event. Injected so
	 * this module never imports the model stack: the desktop engine passes the
	 * Local Models evaluator, and the standalone runner passes nothing. Absent
	 * means no gate can be checked in this process, which is the `unavailable`
	 * case, not "no gate": the subscription's policy still decides.
	 */
	evaluateGate?: CueGateEvaluator;
	/**
	 * Called when a gate skipped a dispatch, so the owner of `cue_events` and
	 * the activity log can record the event and the reason.
	 */
	onGated?: (gated: CueGatedDispatch) => void;
	/**
	 * Scores one untrusted value for prompt injection (the `injection-screen`
	 * Local Models task). Injected for the same reason as `evaluateGate`.
	 * Absent means this process has no screen at all, which is the `off` case:
	 * a subscription that asked for screening by name still fails closed on a
	 * command, and one that only got the default keeps running.
	 */
	scoreInjection?: CueInjectionScorer;
	/**
	 * Reviews a local classifier's hit before it stops a run. Injected like
	 * `scoreInjection`. Absent is the same as switched off: the hit stands.
	 */
	secondOpinion?: (request: {
		text: string;
		event: CueEvent;
		stopsRun: boolean;
		agentId?: string;
	}) => Promise<CueSecondOpinion>;
	/**
	 * The login `gh` is signed in as on a GitHub host, or null when it cannot be
	 * told. The screen leaves out what that account wrote. Absent or null means
	 * everything is scored.
	 */
	lookupGitHubLogin?: (host: string) => Promise<string | null>;
	/**
	 * Called when the screen refused a dispatch, so the owner of `cue_events`
	 * and the activity log can record the event, the variable, and the score.
	 */
	onInjectionBlocked?: (blocked: CueBlockedDispatch) => void;
	/**
	 * Keeps what the screen stopped, and what the user decided about it. Absent
	 * means a stopped event is recorded but cannot be released.
	 */
	injectionQuarantine?: CueInjectionQuarantine;
	/**
	 * Keep an event for later when its subscription waits for power (see
	 * `cue-battery-hold.ts`). Returns whether it was kept. Asked before the gate
	 * and the screen, so a held event loads no model on battery, and once: a
	 * released event comes back with a {@link CueBatteryRelease}.
	 */
	holdOnBattery?: (dispatch: CueHoldableDispatch) => boolean;
	/**
	 * Whether the engine is still running. A check is awaited, and the engine
	 * can stop while one is in flight; the dispatch is dropped then rather
	 * than starting a run on a stopped engine.
	 */
	isActive?: () => boolean;
}

function asPositiveFinite(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Resolve the toast body for an `action: notify` subscription using the
 * fallback chain: explicit `notify.message` → `label` → `prompt` → `name`.
 * `name` is guaranteed by the validator, so the return is always a non-empty
 * string for a well-formed subscription.
 */
function resolveNotifyMessage(sub: CueSubscription): string {
	return sub.notify?.message?.trim() || sub.label?.trim() || sub.prompt?.trim() || sub.name;
}

export interface CueDispatchService {
	/**
	 * Dispatches a subscription and returns the number of runs actually queued.
	 * Callers (e.g. manual-trigger) use the count to tell the user when a
	 * trigger silently accomplished nothing - e.g. all fan-out targets had
	 * empty prompts. Previously this returned void and the user had no way
	 * to distinguish "no-op" from "running in the background".
	 *
	 * `chainRootId` / `parentEventId` are Phase 01 lineage carriers: when
	 * dispatch results from a chained completion, callers pass the parent
	 * run's `chainRootId` (or `runId` if the parent was itself a root) and
	 * the parent's `runId` so the resulting run's `cue_events` row stamps
	 * the right tree position. Both undefined for fresh roots (manual
	 * triggers, schedule firings, app.startup, etc.).
	 */
	dispatchSubscription(
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		sourceSessionName: string,
		chainDepth?: number,
		promptOverride?: string,
		chainRootId?: string,
		parentEventId?: string,
		approval?: CueDispatchApproval,
		/** Not held: the event has waited for power already, or a person released it. */
		skipBatteryHold?: CueBatteryRelease | 'person'
	): number;
	/**
	 * Quarantine every outside event whose screen has not answered, because
	 * Cue is stopping. Its source already recorded it as handled, so without
	 * this it would be lost. Call it while the database is still open.
	 */
	holdUnansweredScreens(): void;
}

export function createCueDispatchService(deps: CueDispatchServiceDeps): CueDispatchService {
	// The gate and the injection screen are awaited, so two events for one
	// subscription could finish out of order and start their runs in the wrong
	// sequence. One chain per subscription keeps dispatch in arrival order;
	// different subscriptions still check concurrently.
	const checkQueue = createKeyedWriteQueue();
	const unanswered = new Set<CueUnansweredScreen>();

	/**
	 * Ask the evaluator. Never rejects: every way a check can fail to produce a
	 * verdict is `unavailable`, so the subscription's policy decides and no
	 * event is stranded by a throw.
	 */
	async function checkGate(
		condition: string,
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent
	): Promise<CueGateCheck> {
		if (!deps.evaluateGate) {
			return {
				status: 'unavailable',
				reason: 'This Cue runner does not load Local Models, so it cannot check a gate.',
			};
		}
		try {
			return await deps.evaluateGate({
				condition,
				event,
				subscriptionName: sub.name,
				...(sub.gate_on_unavailable ? { onUnavailable: sub.gate_on_unavailable } : {}),
				agentId: ownerSessionId,
			});
		} catch (error) {
			// An unclassified failure inside the model engine is a bug. Report
			// it, and let the policy decide what happens to the event.
			void captureException(error, { operation: 'cue:gate', subscriptionName: sub.name });
			return {
				status: 'unavailable',
				reason: `The gate check failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	/**
	 * Check the gate. Returns the event stamped with what the gate decided, or
	 * `null` when no run starts (the event was gated, or the engine stopped).
	 *
	 * Failure policy (see `src/shared/cue/gate.ts`): a gate whose model cannot
	 * answer fails OPEN with a visible warning, because a missing gate model
	 * must not silently stop the user's automation. `gate_on_unavailable: skip`
	 * is the opt-in to fail closed.
	 */
	async function applyGate(
		condition: string,
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		startedAt: number,
		chainRootId?: string,
		parentEventId?: string
	): Promise<CueEvent | null> {
		const check = await checkGate(condition, ownerSessionId, sub, event);
		const decision = resolveCueGateDecision(check, sub.gate_on_unavailable);

		if (deps.isActive && !deps.isActive()) {
			deps.onLog('cue', `[CUE] "${sub.name}" gate answered after the engine stopped - dropped`);
			return null;
		}

		if (decision.warn) {
			deps.onLog('warn', `[CUE] "${sub.name}" gate not checked: ${decision.record.reason}`, {
				type: 'gateUnavailable',
				sessionId: ownerSessionId,
				subscriptionName: sub.name,
				message: `"${sub.name}": ${decision.record.reason}`,
				ran: decision.run,
			} satisfies CueLogPayload);
		}

		const gatedEvent = withCueGateRecord(event, decision.record);
		if (!decision.run) {
			deps.onLog('cue', `[CUE] "${sub.name}" gated - no run started: ${decision.record.reason}`);
			deps.onGated?.({
				ownerSessionId,
				subscription: sub,
				event: gatedEvent,
				record: decision.record,
				startedAt,
				chainRootId,
				parentEventId,
			});
			return null;
		}

		if (decision.record.outcome === 'passed') {
			deps.onLog('cue', `[CUE] "${sub.name}" gate passed: ${decision.record.reason}`);
		}
		return gatedEvent;
	}

	/**
	 * What an event has to be screened for, or `null` when there is nothing to
	 * screen: the subscription is not screened, or the event carries no
	 * untrusted text that could reach the run. Decided before any model is
	 * asked, so an event with no outside text never waits on one and is never
	 * held by a screen that cannot run.
	 */
	function planInjectionScreen(
		sub: CueSubscription,
		event: CueEvent,
		promptOverride?: string
	): CueInjectionScreenWork | null {
		const plan = resolveCueInjectionScreen(sub, promptOverride, event.type);
		if (!plan.screen) return null;
		// Nobody asked and this process has no screen at all. A command still
		// goes through, so its run is marked as unscreened.
		if (!deps.scoreInjection && !plan.explicit && sub.action !== 'command') return null;
		// The run id is not known yet and no untrusted variable reads it. The
		// SusFactor budget is left out: with SusFactor off the run applies none,
		// and a screen that read less than the agent would vouch for the rest.
		const targets = collectCueInjectionTargets(
			plan,
			event,
			buildCueTemplateContext(event, sub, '', { susfactorEnabled: false })
		);
		return targets.length > 0
			? { plan, targets, contentHash: hashInjectionTargets(targets) }
			: null;
	}

	/**
	 * The work without the text the signed-in GitHub account wrote. The hash
	 * covers what is left, so a decision about somebody else's text is not lost
	 * when the user adds a comment. Never rejects: with no login, all of it is
	 * scored.
	 */
	async function leaveOutOwnText(
		work: CueInjectionScreenWork,
		sub: CueSubscription,
		event: CueEvent
	): Promise<CueInjectionScreenWork> {
		// Only a `github.*` event has author fields that can be trusted.
		if (!deps.lookupGitHubLogin || !isCueGitHubEventType(event.type)) return work;
		const host = gitHubItemHost(event.payload);
		if (!host) return work;
		let login: string | null;
		try {
			login = await deps.lookupGitHubLogin(host);
		} catch (error) {
			void captureException(error, {
				operation: 'cue:lookupGitHubLogin',
				subscriptionName: sub.name,
			});
			return work;
		}
		if (!login) return work;
		const { outside, own } = splitGitHubOutsideTexts(event.payload, login);
		if (own.length === 0) return work;
		return {
			plan: work.plan,
			targets: outside,
			contentHash: hashInjectionTargets(outside),
			own: { login, parts: own },
		};
	}

	/**
	 * Ask for the second opinion on one flagged value. Never rejects: a throw is
	 * no answer, so it clears nothing.
	 */
	async function reviewHit(
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		target: CueInjectionTarget
	): Promise<CueSecondOpinion> {
		if (!deps.secondOpinion) return { verdict: 'off' };
		try {
			return await deps.secondOpinion({
				text: cueOutsideScoredText(target),
				event,
				stopsRun: !target.reviewBot,
				agentId: ownerSessionId,
			});
		} catch (error) {
			void captureException(error, {
				operation: 'cue:secondOpinion',
				subscriptionName: sub.name,
			});
			return {
				verdict: 'none',
				reason: `The second opinion failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	/**
	 * Score the event's untrusted values. Never rejects: a scorer that throws
	 * is `unavailable`, so the policy decides and no event is stranded.
	 */
	async function checkInjection(
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		work: CueInjectionScreenWork
	): Promise<CueInjectionCheck> {
		const scorer = deps.scoreInjection;
		if (!scorer) {
			return {
				status: 'off',
				reason: 'This Cue runner does not load Local Models, so it cannot screen text.',
			};
		}
		try {
			return await screenCueInjectionTargets(
				work.targets,
				work.plan.threshold,
				(target) =>
					scorer({
						text: cueOutsideScoredText(target),
						variable: target.variable,
						subscriptionName: sub.name,
						agentId: ownerSessionId,
					}),
				(target) => reviewHit(ownerSessionId, sub, event, target)
			);
		} catch (error) {
			void captureException(error, {
				operation: 'cue:injectionScreen',
				subscriptionName: sub.name,
			});
			return {
				status: 'unavailable',
				reason: `The screen failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	/**
	 * Screen the event. Returns the event stamped with what the screen found,
	 * or `null` when no run starts (it was blocked or held, or the engine
	 * stopped). The failure policy is `resolveCueInjectionDecision`; an event
	 * that does not run is quarantined for the user to decide.
	 */
	async function applyInjectionScreen(
		whole: CueInjectionScreenWork,
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		startedAt: number,
		chainRootId?: string,
		parentEventId?: string,
		approval?: CueDispatchApproval
	): Promise<CueEvent | null> {
		const quarantine = deps.injectionQuarantine;
		const work = await leaveOutOwnText(whole, sub, event);
		const { own } = work;
		const nothingLeft = work.targets.length === 0;
		// An event kept before its author was looked up is under the whole hash.
		const hashes = new Set([work.contentHash, whole.contentHash]);
		const refFor = (contentHash: string) => ({
			sessionId: ownerSessionId,
			subscriptionName: sub.name,
			contentHash,
		});
		const ref = refFor(work.contentHash);
		const prior =
			approval && hashes.has(approval.injectionContentHash)
				? ({ verdict: 'allowed' } as const)
				: nothingLeft
					? null
					: ((await quarantine?.decide(ref)) ?? null);

		let run: boolean;
		let warn = false;
		let record: CueInjectionRecord;
		if (prior?.verdict === 'allowed') {
			run = true;
			record = allowedCueInjectionRecord();
		} else if (prior) {
			run = false;
			record = prior.record;
		} else if (own && nothingLeft) {
			run = true;
			record = ownTextCueInjectionRecord(own);
		} else {
			const check = await checkInjection(ownerSessionId, sub, event, work);
			({ run, warn, record } = resolveCueInjectionDecision(check, {
				action: sub.action,
				explicit: work.plan.explicit,
				outside: work.plan.outside,
				threshold: work.plan.threshold,
			}));
			if (own) record = withCueInjectionOwnText(record, own);
		}

		if (deps.isActive && !deps.isActive()) {
			deps.onLog(
				'cue',
				`[CUE] "${sub.name}" injection screen answered after the engine stopped - no run started`
			);
			return null;
		}

		if (own) {
			deps.onLog(
				'cue',
				`[CUE] "${sub.name}" injection screen left out text by @${own.login}: ${own.parts.join('; ')}`
			);
		}

		const screenedEvent = withCueInjectionRecord(event, record);
		if (!run) {
			deps.onLog(
				'warn',
				`[CUE] "${sub.name}" ${record.outcome} - no run started: ${record.reason}`
			);
			// The event as it arrived: a later run gets its own screen record.
			if (!prior) quarantine?.add(ref, event, record);
			deps.onInjectionBlocked?.({
				ownerSessionId,
				subscription: sub,
				event: screenedEvent,
				record,
				repeat: prior !== null,
				startedAt,
				chainRootId,
				parentEventId,
			});
			return null;
		}

		if (isCueInjectionSettled(record.outcome)) {
			for (const contentHash of hashes) quarantine?.settle(refFor(contentHash));
		}
		if (record.outcome === 'cleared' || record.outcome === 'squelched') {
			deps.onLog('cue', `[CUE] "${sub.name}" ${record.outcome}: ${record.reason}`);
		}
		if (record.outcome === 'ran-unscreened') {
			// Always logged. The payload, which is what raises the notice, is
			// attached only when the policy says the user has to be told.
			deps.onLog(
				'warn',
				`[CUE] "${sub.name}" not screened for prompt injection: ${record.reason}`,
				warn
					? ({
							type: 'injectionScreenUnavailable',
							sessionId: ownerSessionId,
							subscriptionName: sub.name,
							message: `"${sub.name}": ${record.reason}`,
						} satisfies CueLogPayload)
					: undefined
			);
		}
		return screenedEvent;
	}

	/**
	 * Run the checks a dispatch needs, in order, then start the run. The gate
	 * goes first: it is the cheap answer to "does this event need a run at
	 * all", and an event it skips needs no screen.
	 */
	async function dispatchThroughChecks(
		condition: string | undefined,
		screen: CueInjectionScreenWork | null,
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		sourceSessionName: string,
		chainDepth?: number,
		promptOverride?: string,
		chainRootId?: string,
		parentEventId?: string,
		approval?: CueDispatchApproval
	): Promise<void> {
		const startedAt = Date.now();
		let checked: CueEvent | null = event;
		if (condition) {
			checked = await applyGate(
				condition,
				ownerSessionId,
				sub,
				checked,
				startedAt,
				chainRootId,
				parentEventId
			);
			if (!checked) return;
		}
		if (screen) {
			checked = await applyInjectionScreen(
				screen,
				ownerSessionId,
				sub,
				checked,
				startedAt,
				chainRootId,
				parentEventId,
				approval
			);
			if (!checked) return;
		}
		dispatchNow(
			ownerSessionId,
			sub,
			checked,
			sourceSessionName,
			chainDepth,
			promptOverride,
			chainRootId,
			parentEventId
		);
	}

	return {
		dispatchSubscription(
			ownerSessionId: string,
			sub: CueSubscription,
			event: CueEvent,
			sourceSessionName: string,
			chainDepth?: number,
			promptOverride?: string,
			chainRootId?: string,
			parentEventId?: string,
			approval?: CueDispatchApproval,
			skipBatteryHold?: CueBatteryRelease | 'person'
		): number {
			if (!authorizePluginCueEvent(event, ownerSessionId, sub.name, false)) return 0;
			// Durable fan-out has no atomic admission contract in this API version.
			if (isDurableCueEvent(event) && sub.fan_out?.length) return 0;
			// A held event counts as accepted: its source may record it as
			// handled, and it runs (and is counted below) when power is back. A
			// manual run is a person asking, unless another Cue run fired it.
			if (
				!skipBatteryHold &&
				!approval &&
				(event.payload.manual !== true || isStartedByCue(event)) &&
				deps.holdOnBattery?.({
					sessionId: ownerSessionId,
					subscription: sub,
					event,
					sourceSessionName,
					chainDepth,
					promptOverride,
					chainRootId,
					parentEventId,
				})
			) {
				return 1;
			}
			// Telemetry: one `trigger_fired` per subscription dispatch (not per
			// fan-out target). Best-effort and gated on Encore flags inside the
			// telemetry module - never throws into the dispatch path.
			recordTriggerFired({
				eventType: event.type,
				subscriptionName: sub.name,
				pipelineName: sub.pipeline_name,
				triggerName: event.triggerName,
			});

			// Surface `cue.fired` to subscribed plugins (type only, no prompt text).
			deps.onTriggerFired?.(event.type);

			// A manual trigger (Play, `maestro-cli cue trigger`) is a person
			// asking for this run, and its synthetic payload has nothing for a
			// condition to judge. The gate is for events nobody is watching.
			let condition = sub.gate?.trim() || undefined;
			if (condition && event.payload.manual === true) {
				deps.onLog('cue', `[CUE] "${sub.name}" gate not applied to a manual trigger`);
				condition = undefined;
			}
			// The same goes for an event the user released from quarantine. It
			// passed the gate before it was screened.
			if (approval) condition = undefined;
			// The screen needs no such rule: a manual payload fills no
			// untrusted variable, so there is nothing for it to score.
			const screen = planInjectionScreen(sub, event, promptOverride);
			// A durable source may acknowledge only a synchronously admitted run.
			// Deferred checks cannot provide that receipt through this API.
			if (isDurableCueEvent(event) && (condition || screen)) return 0;

			if (!condition && !screen) {
				return dispatchNow(
					ownerSessionId,
					sub,
					event,
					sourceSessionName,
					chainDepth,
					promptOverride,
					chainRootId,
					parentEventId
				);
			}

			// The checks are awaited, so the count reports the dispatch as
			// accepted: its verdict (a run, or a `gated` or `blocked-injection`
			// event) follows.
			const release = typeof skipBatteryHold === 'object' ? skipBatteryHold : undefined;
			// A released event is still saved with the held work until its checks
			// answer, so a stop needs no second copy of it.
			const waiting: CueUnansweredScreen | null =
				screen?.plan.outside && !release
					? { ownerSessionId, subscriptionName: sub.name, event, work: screen }
					: null;
			if (waiting) unanswered.add(waiting);
			const checks = checkQueue
				.enqueue(`${ownerSessionId}\u0000${sub.name}`, () =>
					dispatchThroughChecks(
						condition,
						screen,
						ownerSessionId,
						sub,
						event,
						sourceSessionName,
						chainDepth,
						promptOverride,
						chainRootId,
						parentEventId,
						approval
					)
				)
				.finally(() => {
					if (waiting) unanswered.delete(waiting);
				})
				.catch((error) => {
					// Only a throw from the dispatch itself reaches here (the
					// checks cannot reject). Report it; the event is lost either
					// way, and an unhandled rejection would hide which one.
					void captureException(error, {
						operation: 'cue:checkedDispatch',
						subscriptionName: sub.name,
					});
					deps.onLog(
						'error',
						`[CUE] "${sub.name}" could not be dispatched after its checks: ${error instanceof Error ? error.message : String(error)}`
					);
				});
			release?.waitFor(checks);
			return 1;
		},
		holdUnansweredScreens(): void {
			for (const { ownerSessionId, subscriptionName, event, work } of unanswered) {
				deps.injectionQuarantine?.add(
					{ sessionId: ownerSessionId, subscriptionName, contentHash: work.contentHash },
					event,
					{
						outcome: 'held',
						reason: 'Cue stopped before the prompt-injection screen answered.',
						threshold: work.plan.threshold,
					}
				);
			}
			unanswered.clear();
		},
	};

	/** Start the run(s) for a subscription. The body of dispatch, after its checks. */
	function dispatchNow(
		ownerSessionId: string,
		sub: CueSubscription,
		event: CueEvent,
		sourceSessionName: string,
		chainDepth?: number,
		promptOverride?: string,
		chainRootId?: string,
		parentEventId?: string
	): number {
		// One model choice per subscription: every fan-out target shares it.
		const turnSettings = cueTurnSettingsOf(sub);

		// Capture the dispatching subscription's owning session identity and
		// explicit policy fields so fan-out targets (and restored queue rows)
		// resolve policy against the true dispatching subscription/project root.
		const allSessions = deps.getSessions();
		const ownerSession = allSessions.find((s) => s.id === ownerSessionId);
		const ownerSettings = deps.getSessionSettings?.(ownerSessionId);
		const effectiveMaxRunsPerHour =
			asPositiveFinite(sub.max_runs_per_hour) ?? asPositiveFinite(ownerSettings?.max_runs_per_hour);
		const hasExplicitSourceOutputMaxChars =
			sub.max_output_chars !== undefined || sub.source_output_max_chars !== undefined;
		const baseDispatchPolicy: CueDispatchPolicyContext = {
			sourceSessionId: ownerSessionId,
			...(ownerSession?.projectRoot ? { sourceProjectRoot: ownerSession.projectRoot } : {}),
			...(sub.permission_mode ? { permissionMode: sub.permission_mode } : {}),
			...(sub.webhook_body_max_chars !== undefined
				? { webhookBodyMaxChars: sub.webhook_body_max_chars }
				: {}),
			...(effectiveMaxRunsPerHour !== undefined ? { maxRunsPerHour: effectiveMaxRunsPerHour } : {}),
			...(hasExplicitSourceOutputMaxChars
				? { sourceOutputMaxChars: resolveSourceOutputMaxChars(sub) }
				: {}),
			...(sub.cli_send_timeout_ms !== undefined
				? { cliSendTimeoutMs: sub.cli_send_timeout_ms }
				: {}),
			...(ownerSettings?.susfactor_enabled !== undefined
				? { susfactorEnabled: ownerSettings.susfactor_enabled }
				: {}),
			...(ownerSettings?.susfactor_max_chars !== undefined
				? { susfactorMaxChars: ownerSettings.susfactor_max_chars }
				: {}),
		};
		const hasExplicitPolicy =
			baseDispatchPolicy.sourceProjectRoot !== undefined ||
			baseDispatchPolicy.permissionMode !== undefined ||
			baseDispatchPolicy.webhookBodyMaxChars !== undefined ||
			baseDispatchPolicy.maxRunsPerHour !== undefined ||
			baseDispatchPolicy.sourceOutputMaxChars !== undefined ||
			baseDispatchPolicy.cliSendTimeoutMs !== undefined ||
			baseDispatchPolicy.susfactorEnabled !== undefined ||
			baseDispatchPolicy.susfactorMaxChars !== undefined;

		if (sub.fan_out && sub.fan_out.length > 0) {
			const targetNames = sub.fan_out.join(', ');
			deps.onLog('cue', `[CUE] Fan-out: "${sub.name}" → ${targetNames}`);

			let dispatched = 0;
			const skippedTargets: string[] = [];
			// Prefer the stable id when present so a renamed agent still
			// resolves. Falls back to name-or-id match for legacy YAML
			// written before `fan_out_ids` existed.
			for (const { index: i, name: targetName, agent: targetSession } of resolveFanOutTargets(
				sub,
				allSessions
			)) {
				if (!targetSession) {
					deps.onLog('cue', `[CUE] Fan-out target not found: "${targetName}" - skipping`);
					skippedTargets.push(`${targetName} (not found)`);
					continue;
				}

				const fanOutEvent: CueEvent = {
					...event,
					id: crypto.randomUUID(),
					payload: {
						...event.payload,
						fanOutSource: sourceSessionName,
						fanOutIndex: i,
					},
				};
				// The normalizer (cue-config-normalizer.ts) resolves prompt_file → prompt
				// content at config load time. sub.prompt is always a string post-normalization.
				const perTargetPrompt = sub.fan_out_prompts?.[i];
				const prompt = promptOverride ?? perTargetPrompt ?? sub.prompt;
				if (!prompt) {
					deps.onLog(
						'warn',
						`[CUE] Fan-out target ${i} of "${sub.name}" has no prompt - skipping dispatch`
					);
					skippedTargets.push(`${targetName} (empty prompt)`);
					continue;
				}
				const accepted = deps.executeRun(
					targetSession.id,
					prompt,
					fanOutEvent,
					sub.name,
					sub.pipeline_name,
					sub.output_prompt,
					chainDepth,
					sub.cli_output,
					sub.action,
					sub.command,
					chainRootId,
					parentEventId,
					undefined, // notify: a fan-out branch is always a prompt run
					undefined, // autoRun: same
					turnSettings,
					baseDispatchPolicy
				);
				if (accepted !== false) dispatched++;
			}
			// If every fan-out target was skipped the user sees nothing happen -
			// surface a loud error so they can fix the broken prompts. This was
			// the primary cause of "manual trigger doesn't start with 2 agents"
			// reports: the debounce race wiped prompts so both targets got skipped.
			if (dispatched === 0 && skippedTargets.length > 0) {
				deps.onLog(
					'error',
					`[CUE] "${sub.name}": no fan-out targets ran (${skippedTargets.join('; ')}). Check that each agent has a prompt configured.`
				);
			}
			return dispatched;
		}

		// For `action: notify` the prompt slot carries the resolved toast
		// body - the validator allows empty `prompt` since the message comes
		// from the notify config + fallback chain.
		let prompt: string;
		let resolvedNotify: CueNotifyConfig | undefined;
		let resolvedAutoRun: CueAutoRunConfig | undefined;
		if (sub.action === 'notify') {
			const message = resolveNotifyMessage(sub);
			prompt = message;
			resolvedNotify = { ...(sub.notify ?? {}), message };
		} else if (sub.action === 'autorun') {
			// An autorun subscription's work is its document list, not a
			// prompt. Bail loudly rather than dispatching a run that would
			// reach the executor with nothing to launch - a scheduled run
			// fires when nobody is watching, so a silent no-op looks
			// exactly like a run that never fired at all.
			if (!sub.auto_run || sub.auto_run.documents.length === 0) {
				deps.onLog(
					'error',
					`[CUE] "${sub.name}" has action='autorun' but no documents - skipping dispatch`
				);
				return 0;
			}
			resolvedAutoRun = sub.auto_run;
			prompt = sub.prompt?.trim() || sub.auto_run.documents.join(', ');
		} else {
			prompt = promptOverride ?? sub.prompt;
			if (!prompt) {
				deps.onLog('warn', `[CUE] "${sub.name}" has no prompt - skipping dispatch`);
				return 0;
			}
		}
		const executeArgs: Parameters<CueDispatchServiceDeps['executeRun']> = [
			ownerSessionId,
			prompt,
			event,
			sub.name,
			sub.pipeline_name,
			sub.output_prompt,
			chainDepth,
			sub.cli_output,
			sub.action,
			sub.command,
			chainRootId,
			parentEventId,
			resolvedNotify,
			resolvedAutoRun,
			turnSettings,
		];
		if (hasExplicitPolicy) {
			executeArgs.push(baseDispatchPolicy);
		}
		const accepted = deps.executeRun(...executeArgs);
		return isDurableCueEvent(event) ? (accepted === true ? 1 : 0) : accepted === false ? 0 : 1;
	}
}
