/**
 * The goal-driven Auto Run engine: loop a fresh agent at a goal until it is met, deadlocked,
 * stalled, or out of iterations, and yield events.
 *
 * The CLI's goal runner moved into the library (`Plans/maestro-tui-autorun-engine.md`, AE1). It
 * drives the same pure goal rules the desktop's `useGoalRunner` hook does (`src/shared/goalDriven/`):
 * each iteration runs a fresh agent with the `autorun-goal` prompt (goal, exit criteria, and
 * iteration number substituted in), parses the agent's self-reported progress markers, records
 * the iteration, and asks the exit evaluator whether to continue. This file supplies the loop and
 * the ports it runs on; the decisions are shared so the surfaces behave alike.
 */

import { getErrorTitleForType } from '../../agentErrorTitles';
import { hasCapability } from '../providers/capabilities';
import type { GoalExitReason, GoalIterationRecord, GoalRunConfig } from '../../goalDriven/types';
import {
	evaluateGoalExit,
	goalSafetyCapDecision,
	isSuccessfulGoalExit,
	resolveGoalIterationProgress,
} from '../../goalDriven/goalExitEvaluator';
import {
	formatGoalPersistenceBrief,
	goalPersistUntil,
	resolveGoalPersistence,
} from '../../goalDriven/goalPersistence';
import {
	capUnverifiedProgress,
	formatGoalVerification,
	goalClaimNeedsCheck,
	goalVerifyCommand,
	goalVerifyCommandField,
	goalVerifyHistoryEntry,
	goalVerifyPassed,
	withGoalVerificationPlaceholder,
} from '../../goalDriven/goalVerification';
import {
	GOAL_SYNOPSIS_REQUEST_PROMPT,
	formatPredecessorHandoff,
	sanitizeHandoffBlurb,
} from '../../goalDriven/goalHandoff';
import { parseGoalMarkers, stripMaestroMarkers } from '../../goalDriven/goalMarkers';
import { formatGoalRunDocumentPath } from '../../goalDriven/goalRunLabel';
import { prependNewSessionMessage } from '../../newSessionMessage';
import { PROMPT_IDS } from '../../promptDefinitions';
import { substituteTemplateVariables, type TemplateContext } from '../../templateVariables';
import type { SessionInfo, UsageStats } from '../../types';
import type { RunOnTarget } from '../../local-models/run-on';
import { reportedInputTokens } from '../../modelUsage';
import type { AutoRunDeps, AutoRunEvent } from './engine-types';
import {
	buildErrorPauseEntry,
	buildGoalFinalEntry,
	buildGoalIterationEntry,
	buildGoalStartEntry,
	buildGoalVerifyEntry,
	summaryUsageStats,
} from './history-entries';
import { CLI_AUTORUN_POLICY } from './policy';
import { extractGoalSynopsis } from './synopsis';

export interface RunGoalOptions {
	/** Write per-iteration + summary entries to History. Default true. */
	writeHistory?: boolean;
	/** Emit a `verbose` event carrying the full per-iteration prompt. */
	verbose?: boolean;
	/**
	 * Run-scoped model override. Wins over `session.customModel` for every spawn
	 * this run makes; the stored session is never modified.
	 */
	model?: string;
	/** Run-scoped reasoning effort override (same contract as `model`). */
	effort?: string;
	/**
	 * Run-scoped model source, in place of the agent's own, for every
	 * iteration and handoff (same contract as `model`).
	 */
	runOn?: RunOnTarget;
	/**
	 * Stop the run. The iteration in flight is aborted and the run ends with
	 * `stopped-by-user` (never as a failed iteration).
	 */
	signal?: AbortSignal;
}

/**
 * Derive a short, marker-free synopsis from an iteration's agent output: the
 * first non-empty line of the response with Maestro control markers stripped.
 */
function iterationSynopsis(response: string | undefined, iteration: number): string {
	const cleaned = stripMaestroMarkers(response ?? '').trim();
	const firstLine = cleaned.split('\n').find((line) => line.trim().length > 0);
	return firstLine?.trim() || `Iteration ${iteration}`;
}

/**
 * Resume a just-finished iteration's session and ask it for a short handoff note
 * for the next iteration (which starts with a fresh context window). Best-effort:
 * any failure resolves to an empty blurb so the loop simply carries the previous
 * note (or none) forward. Returns the note plus the resume call's usage so the
 * run's cumulative token/cost accounting stays accurate.
 */
async function requestHandoffBlurb(
	session: SessionInfo,
	agentSessionId: string,
	deps: AutoRunDeps,
	runOverrides: { model?: string; effort?: string; runOn?: RunOnTarget; signal?: AbortSignal } = {}
): Promise<{ blurb: string; usageStats?: UsageStats }> {
	try {
		const result = await deps.turns.run({
			purpose: 'goal-handoff',
			prompt: GOAL_SYNOPSIS_REQUEST_PROMPT,
			resumeSessionId: agentSessionId,
			model: runOverrides.model ?? session.customModel,
			effort: runOverrides.effort ?? session.customEffort,
			...(runOverrides.runOn ? { runOn: runOverrides.runOn } : {}),
			signal: runOverrides.signal,
		});
		if (result.success) {
			return { blurb: sanitizeHandoffBlurb(result.response), usageStats: result.usageStats };
		}
	} catch (err) {
		deps.log.warn('[GoalRunner] Handoff synopsis request failed', undefined, err);
	}
	return { blurb: '' };
}

/**
 * Run a Goal-Driven Auto Run for an agent, yielding events.
 *
 * Each iteration runs a FRESH agent (no session resume) so it approaches the
 * goal with clean context, exactly like the desktop runner. SSH and per-agent
 * overrides (model/effort/args/env) are the turn runner's to thread into every
 * spawn.
 */
export async function* runGoal(
	session: SessionInfo,
	launchGoalConfig: GoalRunConfig,
	options: RunGoalOptions,
	deps: AutoRunDeps
): AsyncGenerator<AutoRunEvent> {
	const {
		writeHistory = true,
		verbose = false,
		model: runModel,
		effort: runEffort,
		runOn: runRunOn,
		signal,
	} = options;
	const { clock, log, controller } = deps;
	const policy = deps.policy ?? CLI_AUTORUN_POLICY;
	const pauseOnError = policy.onAgentError === 'pause' && controller !== undefined;
	const runStartTime = clock.now();
	// Persistence fixes its deadline once, at the start (a no-op without it).
	const goalConfig = resolveGoalPersistence(launchGoalConfig, runStartTime);

	const gitBranch = await deps.environment.gitBranch(session.cwd);
	const isGit = await deps.environment.isGitRepo(session.cwd);
	const groupName = await deps.environment.groupName(session.groupId);

	// Surface this run to the desktop app and other processes as busy.
	deps.activity.begin({
		agentId: session.id,
		playbookId: 'goal-run',
		playbookName: formatGoalRunDocumentPath(goalConfig.goal),
		startedAt: runStartTime,
	});

	try {
		const verifyCommand = goalVerifyCommand(goalConfig);
		if (verifyCommand && !deps.verify) {
			throw new Error('This host cannot run a verify command, so the goal run did not start.');
		}
		const goalPromptTemplate = withGoalVerificationPlaceholder(
			await deps.prompts.get(PROMPT_IDS.AUTORUN_GOAL),
			goalConfig
		);
		await deps.turns.prepare?.();

		yield {
			type: 'goal_start',
			timestamp: runStartTime,
			goal: goalConfig.goal,
			exitCriteria: goalConfig.exitCriteria,
			...goalVerifyCommandField(goalConfig.verifyCommand),
			maxIterations: goalConfig.maxIterations,
			persistUntil: goalPersistUntil(goalConfig),
			session: { id: session.id, name: session.name, cwd: session.cwd },
		};

		// Immediate start marker (mirrors the desktop start-of-run History entry):
		// captures the driving prompts up front, even if the run is killed early.
		if (writeHistory) {
			await deps.history.append(buildGoalStartEntry(session, runStartTime, goalConfig));
		}

		// Usage Dashboard bookkeeping. A goal run shows as `Goal: <goal>`, progress on the 0 to 100 task scale.
		let statsRunId: string | null = null;
		if (deps.stats) {
			try {
				statsRunId = await deps.stats.startRun({
					agentType: session.toolType,
					documentPath: formatGoalRunDocumentPath(goalConfig.goal),
					startTime: runStartTime,
					tasksTotal: 100,
					projectPath: session.cwd,
					kind: 'goal-driven',
				});
			} catch (statsError) {
				log.warn('Failed to start Auto Run stats tracking', session.name, {
					error: String(statsError),
				});
			}
		}

		const history: GoalIterationRecord[] = [];
		let iteration = 0;
		// Handoff note carried from the previous iteration's session into the next
		// (fresh-context) iteration's prompt. Empty for the first iteration.
		let predecessorBlurb = '';
		let finalProgress = 0;
		let totalInputTokens = 0;
		let totalOutputTokens = 0;
		let totalCost = 0;
		let exitReason: GoalExitReason = 'stopped-by-user';
		let exitDetail = 'Stopped before any iteration completed.';

		while (true) {
			// Absolute safety bound for infinite runs (matches the desktop cap). A
			// persistence window is bounded by its deadline instead.
			const safetyStop = goalSafetyCapDecision(goalConfig, iteration);
			if (safetyStop?.action === 'stop') {
				exitReason = safetyStop.reason;
				exitDetail = safetyStop.detail;
				break;
			}

			// The operator stopped the run between iterations.
			if (signal?.aborted || controller?.stopRequested()) {
				exitReason = 'stopped-by-user';
				if (iteration > 0) exitDetail = `Stopped by the operator after iteration ${iteration}.`;
				break;
			}

			iteration++;

			const templateContext: TemplateContext = {
				session,
				gitBranch: isGit ? gitBranch : undefined,
				groupName,
				groupId: session.groupId,
				autoRunFolder: session.autoRunFolderPath,
				loopNumber: iteration,
				goal: goalConfig.goal,
				goalExitCriteria: goalConfig.exitCriteria,
				predecessorHandoff: formatPredecessorHandoff(predecessorBlurb),
				goalPersistence: formatGoalPersistenceBrief(goalConfig, clock.now()),
				goalVerification: formatGoalVerification(goalConfig, history, clock.now()),
			};
			// Each goal iteration spawns a fresh provider session, so prefix the
			// agent's New Session Message onto every spawn (matches interactive behavior).
			const prompt = prependNewSessionMessage(
				substituteTemplateVariables(goalPromptTemplate, templateContext),
				session.newSessionMessage
			);

			if (verbose) {
				yield {
					type: 'verbose',
					timestamp: clock.now(),
					category: 'prompt',
					iteration,
					prompt,
				};
			}

			yield { type: 'goal_iteration_start', timestamp: clock.now(), iteration };

			const iterationStart = clock.now();
			const result = await deps.turns.run({
				purpose: 'goal-iteration',
				prompt,
				model: runModel ?? session.customModel,
				effort: runEffort ?? session.customEffort,
				...(runRunOn ? { runOn: runRunOn } : {}),
				signal,
			});
			const elapsedMs = clock.now() - iterationStart;

			if (result.usageStats) {
				totalInputTokens += reportedInputTokens(result.usageStats);
				totalOutputTokens += result.usageStats.outputTokens || 0;
				totalCost += result.usageStats.totalCostUsd || 0;
			}

			// Interrupted mid-iteration: there is no self-report to parse, and
			// recording "Iteration N failed" would misdescribe a deliberate stop.
			if (result.outcome === 'interrupted') {
				exitReason = 'stopped-by-user';
				exitDetail = `Stopped by the operator during iteration ${iteration}.`;
				break;
			}

			// A classified agent error parks a run that has someone to answer it. The iteration is
			// neither recorded nor counted: it never produced a self-report, and a retry must be
			// the same iteration number, not the next one. This applies to every classified error,
			// where the desktop only waited on a limit error and let the loop go on under a paused
			// banner for the rest (`Plans/maestro-tui-autorun-engine.md`, F5).
			if (pauseOnError && result.agentError) {
				const agentError = result.agentError;
				const title = getErrorTitleForType(agentError.type);
				log.autorun(`Goal-Driven Auto Run paused on an agent error: ${title}`, session.name, {
					iteration,
					errorType: agentError.type,
				});
				if (writeHistory) {
					await deps.history.append(
						buildErrorPauseEntry(session, clock.now(), {
							title,
							where: `goal iteration ${iteration}`,
							message: agentError.message,
						})
					);
				}
				yield {
					type: 'paused',
					timestamp: clock.now(),
					kind: 'error',
					iteration,
					agentError,
				};
				const { resolution, auto } = await controller!.awaitResolution({
					kind: 'error',
					iteration,
					agentError,
				});
				yield { type: 'resumed', timestamp: clock.now(), resolution, auto };

				if (resolution === 'resume') {
					iteration--;
					continue;
				}
				exitReason = 'stopped-by-user';
				exitDetail = `Stopped by the operator after an agent error in iteration ${iteration}.`;
				break;
			}

			// Parse the agent's self-report. Displayed progress is a whole-number,
			// monotonic high-water mark; the exit evaluator below uses the RAW value
			// at full precision so neither a single dip nor a sub-1% gain reads as a
			// stall.
			const markers = parseGoalMarkers(result.response ?? '');
			const { reported: reportedProgress, display: claimedProgress } = resolveGoalIterationProgress(
				markers,
				history,
				finalProgress
			);
			// With a verify command, 100 waits for the check to pass.
			const displayProgress = capUnverifiedProgress(claimedProgress, goalConfig, history);
			finalProgress = displayProgress;

			const record: GoalIterationRecord = {
				iteration,
				progress: capUnverifiedProgress(reportedProgress, goalConfig, history),
				rationale: markers.rationale,
				complete: markers.complete,
				deadlock: markers.deadlock,
				deadlockReason: markers.deadlockReason,
			};
			history.push(record);

			const synopsis = result.success
				? policy.synopsis === 'from-response'
					? extractGoalSynopsis(result.response, iteration)
					: iterationSynopsis(result.response, iteration)
				: result.error || `Iteration ${iteration} failed`;
			const rationaleText = markers.rationale?.trim();
			const iterationSummary = `Goal progress: ${displayProgress}% - ${rationaleText || synopsis}`;

			if (writeHistory) {
				await deps.history.append(
					buildGoalIterationEntry(session, {
						now: clock.now(),
						summary: iterationSummary,
						// Strip internal `<!-- maestro:... -->` control markers before storing
						// so they never enter history or leak into any render surface.
						fullResponse: stripMaestroMarkers(
							result.success
								? result.response || synopsis
								: result.error || result.response || synopsis
						),
						agentSessionId: result.agentSessionId,
						success: result.success,
						usageStats: result.usageStats,
						elapsedMs,
					})
				);
			}

			// Checkpoint each iteration so every increment of work is a recoverable commit. Best effort: a
			// clean tree is a quiet no-op, and a failed commit never stops the run.
			if (policy.checkpointCommits && deps.environment.commitAll && isGit) {
				const commitMessage = `Maestro Auto Run (goal) iteration ${iteration} - ${
					markers.rationale?.trim() || `progress ${displayProgress}%`
				}`;
				try {
					const commit = await deps.environment.commitAll(session.cwd, commitMessage);
					if (commit.committed) {
						log.autorun(
							`Goal iteration ${iteration} committed ${commit.commitHash ?? ''}`.trim(),
							session.name,
							{ iteration, commitHash: commit.commitHash }
						);
					} else if (commit.error) {
						log.warn(`Goal iteration ${iteration} auto-commit failed`, session.name, commit.error);
					}
				} catch (commitError) {
					log.warn(`Goal iteration ${iteration} auto-commit threw`, session.name, commitError);
				}
			}

			yield {
				type: 'goal_iteration_complete',
				timestamp: clock.now(),
				iteration,
				progress: displayProgress,
				reportedProgress,
				rationale: markers.rationale ?? undefined,
				complete: markers.complete,
				deadlock: markers.deadlock,
				success: result.success,
				summary: iterationSummary,
				elapsedMs,
				usageStats: result.usageStats,
			};

			// The agent says it is done: check it. Also inside a persistence window, where
			// the result goes to the next iteration instead of ending the run, and also when
			// the window closes meanwhile: a check that has started finishes and counts.
			if (verifyCommand && deps.verify && goalClaimNeedsCheck(markers, goalConfig)) {
				yield {
					type: 'goal_verify_start',
					timestamp: clock.now(),
					iteration,
					command: verifyCommand,
				};

				// A stop asked for while the iteration ran must not start the command.
				const stopped = signal?.aborted || controller?.stopRequested();
				const verification = stopped
					? null
					: await deps.verify.run(session, verifyCommand, { signal });
				if (!verification) {
					exitReason = 'stopped-by-user';
					exitDetail = 'Stopped while the verify command was running.';
					break;
				}

				record.verification = verification;
				record.progress = capUnverifiedProgress(reportedProgress, goalConfig, history);
				finalProgress = capUnverifiedProgress(claimedProgress, goalConfig, history);

				const entry = goalVerifyHistoryEntry(verification);
				if (writeHistory) {
					await deps.history.append(
						buildGoalVerifyEntry(session, clock.now(), verification.durationMs, entry)
					);
				}

				yield {
					type: 'goal_verify_complete',
					timestamp: clock.now(),
					iteration,
					progress: finalProgress,
					command: verifyCommand,
					passed: goalVerifyPassed(verification),
					status: verification.status,
					exitCode: verification.exitCode,
					durationMs: verification.durationMs,
					output: verification.output,
					error: verification.error,
					summary: entry.summary,
				};
			}

			// Pure decision: persistence / completion / verification / deadlock / max-iterations / stall.
			const decision = evaluateGoalExit(history, goalConfig, { now: clock.now() });
			if (decision.action === 'stop') {
				exitReason = decision.reason;
				exitDetail = decision.detail;
				break;
			}

			// Continuing: resume this iteration's session to capture a handoff note
			// for the next (fresh-context) iteration. Gated on the agent supporting
			// resume - without it the resumed "session" has no context and the note
			// would be worthless, so we'd rather carry nothing forward. A successful
			// iteration with no session id (shouldn't happen for resumable agents)
			// also skips it.
			if (
				result.success &&
				result.agentSessionId &&
				hasCapability(session.toolType, 'supportsResume')
			) {
				if (verbose) {
					yield {
						type: 'verbose',
						timestamp: clock.now(),
						category: 'handoff-prompt',
						iteration,
						prompt: GOAL_SYNOPSIS_REQUEST_PROMPT,
					};
				}
				const handoff = await requestHandoffBlurb(session, result.agentSessionId, deps, {
					model: runModel,
					effort: runEffort,
					// Resume where the iteration ran.
					runOn: runRunOn,
					signal,
				});
				if (handoff.usageStats) {
					totalInputTokens += reportedInputTokens(handoff.usageStats);
					totalOutputTokens += handoff.usageStats.outputTokens || 0;
					totalCost += handoff.usageStats.totalCostUsd || 0;
				}
				// Only overwrite when we got something usable; otherwise keep the
				// previous note rather than blanking the next iteration's handoff.
				if (handoff.blurb) {
					predecessorBlurb = handoff.blurb;
				}
			}
		}

		// Paused time is waiting on a person, not work (AE10).
		const totalElapsedMs = clock.now() - runStartTime - (controller?.pausedMs() ?? 0);
		const isSuccess = isSuccessfulGoalExit(exitReason);
		if (statsRunId && deps.stats) {
			try {
				await deps.stats.endRun(statsRunId, totalElapsedMs, finalProgress);
			} catch (statsError) {
				log.warn('Failed to end Auto Run stats tracking', session.name, {
					error: String(statsError),
				});
			}
		}
		const usageStats = summaryUsageStats(totalInputTokens, totalOutputTokens, totalCost);

		if (writeHistory) {
			await deps.history.append(
				buildGoalFinalEntry(session, clock.now(), {
					exitReason,
					exitDetail,
					finalProgress,
					iterations: iteration,
					totalElapsedMs,
					goal: goalConfig.goal,
					verifyCommand,
					usageStats,
				})
			);
		}

		log.autorun(`Goal-Driven Auto Run finished: ${exitReason}`, session.name, {
			iterations: iteration,
			finalProgress,
			exitReason,
		});

		yield {
			type: 'goal_complete',
			timestamp: clock.now(),
			success: isSuccess,
			exitReason,
			exitDetail,
			finalProgress,
			iterations: iteration,
			totalElapsedMs,
			totalCost,
			usageStats,
		};
	} finally {
		deps.activity.end(session.id);
	}
}
