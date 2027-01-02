/**
 * The one path an event takes from a webhook or the GitHub poller to the run
 * manager: enabled check, filter, SusFactor, emit. It reports how the event
 * ended, so the source writes its "already handled" record (the webhook
 * delivery claim, the `cue_github_seen` row) only AFTER the event has reached
 * the run manager or was deliberately dropped, never before.
 *
 * Outcomes:
 *  - `emitted`: handed to the run manager, which has started the run (its
 *    `cue_events` row is written before the first await) or queued and
 *    persisted it. Durable either way.
 *  - `filtered`: the subscription's filter rejected it (logged).
 *  - `blocked`: SusFactor dropped it (recorded in `cue_susfactor_blocks`).
 *  - `escalated`: SusFactor gave no verdict and the item waits for the user.
 *  - `not-running`: Cue was off when it arrived, or was switched off (or
 *    stopping) while it was being scored.
 *  - `dispatch-failed`: the dispatch threw.
 *  - `retry-later`: SusFactor gave no verdict on a GitHub item. Nobody has to
 *    decide anything: the poller finds the item again and scores it then.
 *  The last three are not final: nothing reached the run manager, so nothing
 *  may be recorded as handled. A webhook answers 503 or 500 and the poller
 *  finds the item again.
 *
 * An event delivered without a score (SusFactor is not connected, or it gave no
 * verdict under `susfactor_fail_mode: open`) carries
 * `payload.susfactorUnscreened: <reason>`, so its `cue_events` row says so.
 *
 * When no scoring can run, the event is dispatched and `onOutcome` called in
 * the same synchronous step. Scoring makes it asynchronous; every event in
 * that state is tracked, and `settle()` resolves once all of them (and their
 * `onOutcome`) are done, which is what the engine's drain waits on.
 */

import type { MainLogLevel } from '../../../shared/logger-types';
import type { CueSusFactorFailMode } from '../../../shared/cue/policy-contracts';
import {
	extractGitHubScorableText,
	extractWebhookScorableText,
} from '../../../shared/cue/outside-text';
import {
	alignEventPayloadForSusFactor,
	currentSusFactorScanRequirement,
	noteSusFactorUnconfigured,
	resolveSusFactorMaxChars,
	wouldScoreText,
	type GuardGitHubEventParams,
	type SusFactorEscalationNotice,
	type SusFactorScanRequirement,
	type SusFactorUnavailableReason,
} from '../cue-susfactor';
import {
	getActiveCueEscalationGate,
	getDesktopCuePolicyService,
} from '../policy/cue-policy-runtime';
import { buildRuntimeEscalationViolation } from '../policy/cue-escalation-gate';
import { DEFAULT_CUE_SETTINGS, type CueEvent } from '../cue-types';
import { captureException } from '../../utils/sentry';
import { passesFilter } from './cue-trigger-filter';
import type { CueTriggerSourceContext } from './cue-trigger-source';

export type CueEmitOutcome =
	| 'emitted'
	| 'filtered'
	| 'blocked'
	| 'escalated'
	| 'not-running'
	| 'dispatch-failed'
	| 'retry-later';

const NON_FINAL_OUTCOMES: ReadonlySet<CueEmitOutcome> = new Set([
	'not-running',
	'dispatch-failed',
	'retry-later',
]);

/** True for an outcome after which the event must not be fired again. */
export function isFinalEmitOutcome(outcome: CueEmitOutcome): boolean {
	return !NON_FINAL_OUTCOMES.has(outcome);
}

export interface CueGuardedEmitOptions {
	/** Short description for the "triggered" log line, e.g. `github.issue`. */
	label: string;
	/** The attacker-controllable text SusFactor would score; empty skips scoring. */
	scorableText: string;
	/** The SusFactor guard for this kind of event. Must not reject. */
	guard: (params: GuardGitHubEventParams) => Promise<boolean>;
	/**
	 * Called exactly once with the outcome, inside the tracked work, so a drain
	 * that waits on `settle()` also waits for what this writes.
	 */
	onOutcome?: (outcome: CueEmitOutcome) => void;
}

export interface CueGuardedEmitter {
	/** Filter, score and emit one event; resolves with how it ended. Never rejects. */
	emit(event: CueEvent, options: CueGuardedEmitOptions): Promise<CueEmitOutcome>;
	/** Resolves once every event already accepted has reached its outcome. Never rejects. */
	settle(): Promise<void>;
}

function markUnscreened(event: CueEvent, reason: SusFactorUnavailableReason): CueEvent {
	return { ...event, payload: { ...event.payload, susfactorUnscreened: reason } };
}

export function createCueGuardedEmitter(ctx: CueTriggerSourceContext): CueGuardedEmitter {
	const pending = new Set<Promise<CueEmitOutcome>>();
	const log = (level: MainLogLevel, message: string) => ctx.onLog(level, message);

	function finish(outcome: CueEmitOutcome, options: CueGuardedEmitOptions): CueEmitOutcome {
		try {
			options.onOutcome?.(outcome);
		} catch (err) {
			ctx.onLog(
				'error',
				`[CUE] "${ctx.subscription.name}" could not record a handled event: ${err instanceof Error ? err.message : String(err)}`
			);
			void captureException(err, { operation: 'cue:guardedEmit:onOutcome' });
		}
		return outcome;
	}

	function dispatch(event: CueEvent, options: CueGuardedEmitOptions): CueEmitOutcome {
		// Cue may have been switched off while the score was in flight.
		if (!ctx.enabled()) return finish('not-running', options);
		ctx.onLog('cue', `[CUE] "${ctx.subscription.name}" triggered (${options.label})`);
		try {
			ctx.emit(event);
		} catch (err) {
			ctx.onLog(
				'error',
				`[CUE] "${ctx.subscription.name}" dispatch failed: ${err instanceof Error ? err.message : String(err)}`
			);
			void captureException(err, { operation: 'cue:guardedEmit:dispatch' });
			return finish('dispatch-failed', options);
		}
		return finish('emitted', options);
	}

	return {
		emit(event, options) {
			if (!ctx.enabled()) return Promise.resolve(finish('not-running', options));
			if (!passesFilter(ctx.subscription, event, log)) {
				return Promise.resolve(finish('filtered', options));
			}

			const settings = ctx.registry.get(ctx.session.id)?.config.settings;
			const enabled = settings?.susfactor_enabled === true;
			const maxScoredChars = resolveSusFactorMaxChars(settings?.susfactor_max_chars);

			const policyService = getDesktopCuePolicyService();
			let failMode: CueSusFactorFailMode;
			let requirement: SusFactorScanRequirement = currentSusFactorScanRequirement();
			if (policyService) {
				const resolved = policyService.resolveSusFactorFailMode(settings?.susfactor_fail_mode);
				failMode = resolved.failMode;
				if (resolved.required) requirement = 'required';
			} else {
				failMode =
					requirement === 'required' ? 'closed' : (settings?.susfactor_fail_mode ?? 'open');
			}

			// Close the >20K truncation bypass (F-04): when SusFactor is active,
			// align the event payload to `maxScoredChars` BEFORE both scoring and
			// emitting so the agent never receives unscanned tail bytes.
			let eventToEmit = event;
			let scorableText = options.scorableText;
			if (enabled || requirement === 'required') {
				const aligned = alignEventPayloadForSusFactor(event, maxScoredChars);
				if (aligned.truncated) {
					eventToEmit = aligned.event;
					if (eventToEmit.type === 'webhook.received') {
						scorableText = extractWebhookScorableText(eventToEmit.payload);
					} else if (
						eventToEmit.type === 'github.pull_request' ||
						eventToEmit.type === 'github.issue' ||
						eventToEmit.type === 'github.label'
					) {
						scorableText = extractGitHubScorableText(eventToEmit.payload);
					} else if (scorableText.length > maxScoredChars) {
						scorableText = scorableText.slice(0, maxScoredChars);
					}
				}
			}

			if (!wouldScoreText(enabled, scorableText, { failMode, requirement })) {
				if (enabled && scorableText.trim() !== '') {
					// Enabled, third-party text, no token: say so once, then fail open.
					noteSusFactorUnconfigured({
						sessionId: ctx.session.id,
						subscriptionName: ctx.subscription.name,
						onLog: (level, message) => ctx.onLog(level as MainLogLevel, message),
					});
					eventToEmit = markUnscreened(eventToEmit, 'missing-token');
				}
				return Promise.resolve(dispatch(eventToEmit, options));
			}

			let escalatedNotice: SusFactorEscalationNotice | null = null;
			const work = options
				.guard({
					event: eventToEmit,
					sessionId: ctx.session.id,
					subscriptionId: `${ctx.session.id}:${ctx.subscription.name}`,
					subscriptionName: ctx.subscription.name,
					enabled,
					threshold:
						settings?.susfactor_threshold ?? DEFAULT_CUE_SETTINGS.susfactor_threshold ?? 0.95,
					failMode,
					requirement,
					maxScoredChars,
					onEscalate: (notice) => {
						escalatedNotice = notice;
					},
					onFailOpen: (notice) => {
						eventToEmit = markUnscreened(eventToEmit, notice.reason);
					},
					onLog: (level, message) => ctx.onLog(level as MainLogLevel, message),
				})
				.catch(() => failMode === 'open' && requirement !== 'required')
				.then(async (allowed): Promise<CueEmitOutcome> => {
					if (allowed) {
						return dispatch(eventToEmit, options);
					}
					if (escalatedNotice) {
						const gate = getActiveCueEscalationGate();
						if (gate && !gate.headless && eventToEmit.type.startsWith('github.')) {
							return finish('retry-later', options);
						}
						if (gate) {
							const notice = escalatedNotice;
							const violation = buildRuntimeEscalationViolation({
								policyId: 'cue.risk.susfactor-bypass',
								message: `SusFactor unavailable (${notice.reason}) for ${notice.itemRef}${notice.detail ? `: ${notice.detail}` : ''}`,
								subscriptionName: ctx.subscription.name,
								sessionName: ctx.session.name,
								triggerSource: eventToEmit.type,
								contentHash: notice.contentHash,
								remediationSummary:
									'Allow this delivery once, or send it again when SusFactor returns scores.',
							});
							try {
								const result = await gate.parkOrBlock({
									policyId: 'cue.risk.susfactor-bypass',
									tier: 2,
									chokePoint: 'trigger-admit',
									sessionId: ctx.session.id,
									sessionName: ctx.session.name,
									toolType: ctx.session.toolType,
									subscriptionName: ctx.subscription.name,
									pipelineName: ctx.subscription.pipeline_name,
									projectRoot: ctx.session.projectRoot,
									event: eventToEmit,
									dispatchContext: {
										prompt: ctx.subscription.prompt ?? '',
										outputPrompt: ctx.subscription.output_prompt,
										cliOutput: ctx.subscription.cli_output,
										action: ctx.subscription.action,
										command: ctx.subscription.command,
										notify: ctx.subscription.notify,
										autoRun: ctx.subscription.auto_run,
										projectRoot: ctx.session.projectRoot,
										guardKind: 'susfactor',
									},
									violation,
									contentHash: notice.contentHash,
									guardKind: 'susfactor',
								});
								return finish(result.outcome === 'escalated' ? 'escalated' : 'blocked', options);
							} catch (err) {
								ctx.onLog(
									'error',
									`[CUE] "${ctx.subscription.name}" failed to park SusFactor escalation: ${err instanceof Error ? err.message : String(err)}`
								);
								void captureException(err, {
									operation: 'cue:parkSusFactorEscalation',
									sessionId: ctx.session.id,
									subscriptionName: ctx.subscription.name,
									eventType: eventToEmit.type,
								});
								return finish('dispatch-failed', options);
							}
						}
					}
					return finish('blocked', options);
				})
				.finally(() => {
					pending.delete(work);
				});
			pending.add(work);
			return work;
		},

		async settle() {
			await Promise.allSettled([...pending]);
		},
	};
}
