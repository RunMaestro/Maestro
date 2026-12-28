import { ipcMain } from 'electron';
import fs from 'fs/promises';
import { logger } from '../../../utils/logger';
import { createSafeSend } from '../../../utils/safe-send';
import { createIpcHandler } from '../../../utils/ipcHandler';
import { execFileNoThrow } from '../../../utils/execFile';
import { getExpandedEnv } from '../../../agents/path-prober';
import { resolveGhPath } from '../../../utils/cliDetection';
import { captureException } from '../../../utils/sentry';
import { formatCount } from '../../../../shared/formatters';
import type {
	ActiveContribution,
	CompletedContribution,
	ContributionStatus,
	CompleteContributionResponse,
} from '../../../../shared/symphony-types';
import {
	LOG_CONTEXT,
	handlerOpts,
	readState,
	updateState,
	broadcastSymphonyUpdate,
	isContributionClone,
	recordCompletedContributionStats,
	SymphonyHandlerDependencies,
} from './shared';

/**
 * Mark PR as ready for review.
 *
 * Only `complete` (below) calls this - it was originally placed near
 * createDraftPR in the source file but a call-site check showed it's never
 * used by the PR-creation handlers, only by the completion flow.
 */
async function markPRReady(
	repoPath: string,
	prNumber: number,
	upstreamSlug?: string
): Promise<{ success: boolean; error?: string }> {
	const ghCommand = await resolveGhPath();
	const args = ['pr', 'ready', String(prNumber)];
	if (upstreamSlug) {
		args.push('--repo', upstreamSlug);
	}
	const result = await execFileNoThrow(ghCommand, args, repoPath, getExpandedEnv());

	if (result.exitCode !== 0) {
		return { success: false, error: result.stderr };
	}

	return { success: true };
}

/**
 * Post a comment to a PR with Symphony contribution stats.
 *
 * Only `complete` (below) calls this - same call-site correction as
 * markPRReady above.
 */
async function postPRComment(
	repoPath: string,
	prNumber: number,
	stats: {
		inputTokens: number;
		outputTokens: number;
		estimatedCost: number;
		timeSpentMs: number;
		documentsProcessed: number;
		tasksCompleted: number;
	},
	upstreamSlug?: string
): Promise<{ success: boolean; error?: string }> {
	// Format time spent
	const hours = Math.floor(stats.timeSpentMs / 3600000);
	const minutes = Math.floor((stats.timeSpentMs % 3600000) / 60000);
	const seconds = Math.floor((stats.timeSpentMs % 60000) / 1000);
	const timeStr =
		hours > 0
			? `${hours}h ${minutes}m ${seconds}s`
			: minutes > 0
				? `${minutes}m ${seconds}s`
				: `${seconds}s`;

	// Build the comment body
	const commentBody = `## Symphony Contribution Summary

This pull request was created using [Maestro Symphony](https://runmaestro.ai/symphony) - connecting AI-powered contributors with open source projects.

### Contribution Stats
| Metric | Value |
|--------|-------|
| Input Tokens | ${formatCount(stats.inputTokens)} |
| Output Tokens | ${formatCount(stats.outputTokens)} |
| Total Tokens | ${formatCount(stats.inputTokens + stats.outputTokens)} |
| Estimated Cost | $${stats.estimatedCost.toFixed(2)} |
| Time Spent | ${timeStr} |
| Documents Processed | ${stats.documentsProcessed} |
| Tasks Completed | ${stats.tasksCompleted} |

---
*Powered by [Maestro](https://runmaestro.ai) • [Learn about Symphony](https://docs.runmaestro.ai/symphony)*`;

	const ghCommand = await resolveGhPath();
	const commentArgs = ['pr', 'comment', String(prNumber), '--body', commentBody];
	if (upstreamSlug) {
		commentArgs.push('--repo', upstreamSlug);
	}
	const result = await execFileNoThrow(ghCommand, commentArgs, repoPath, getExpandedEnv());

	if (result.exitCode !== 0) {
		return { success: false, error: result.stderr };
	}

	return { success: true };
}

/**
 * Register contribution lifecycle Symphony IPC handlers: registerActive,
 * updateStatus, complete, cancel.
 */
export function registerLifecycleHandlers({
	app,
	getMainWindow,
}: SymphonyHandlerDependencies): void {
	const safeSend = createSafeSend(getMainWindow);

	/**
	 * Register an active contribution (called when Symphony session is created).
	 * Creates an entry in the persistent state for tracking in the Active tab.
	 */
	ipcMain.handle(
		'symphony:registerActive',
		createIpcHandler(
			handlerOpts('registerActive'),
			async (params: {
				contributionId: string;
				sessionId: string;
				repoSlug: string;
				repoName: string;
				issueNumber: number;
				issueTitle: string;
				localPath: string;
				branchName: string;
				totalDocuments: number;
				agentType: string;
				draftPrNumber?: number;
				draftPrUrl?: string;
			}): Promise<{ success: boolean; error?: string }> => {
				const {
					contributionId,
					sessionId,
					repoSlug,
					repoName,
					issueNumber,
					issueTitle,
					localPath,
					branchName,
					totalDocuments,
					agentType,
					draftPrNumber,
					draftPrUrl,
				} = params;

				// Create active contribution entry
				const contribution: ActiveContribution = {
					id: contributionId,
					repoSlug,
					repoName,
					issueNumber,
					issueTitle,
					localPath,
					branchName,
					draftPrNumber,
					draftPrUrl,
					startedAt: new Date().toISOString(),
					status: 'running',
					progress: {
						totalDocuments,
						completedDocuments: 0,
						totalTasks: 0,
						completedTasks: 0,
					},
					tokenUsage: {
						inputTokens: 0,
						outputTokens: 0,
						estimatedCost: 0,
					},
					timeSpent: 0,
					sessionId,
					agentType,
				};

				const added = await updateState(app, (state) => {
					const existing = state.active.some((c) => c.id === contributionId);
					if (!existing) state.active.push(contribution);
					return { changed: !existing, result: !existing };
				});
				if (!added) {
					logger.debug('Contribution already registered', LOG_CONTEXT, { contributionId });
					return { success: true };
				}

				logger.info('Active contribution registered', LOG_CONTEXT, {
					contributionId,
					sessionId,
					repoSlug,
					issueNumber,
				});

				broadcastSymphonyUpdate(safeSend);
				return { success: true };
			}
		)
	);

	/**
	 * Update contribution status.
	 */
	ipcMain.handle(
		'symphony:updateStatus',
		createIpcHandler(
			handlerOpts('updateStatus', false),
			async (params: {
				contributionId: string;
				status?: ContributionStatus;
				progress?: Partial<ActiveContribution['progress']>;
				tokenUsage?: Partial<ActiveContribution['tokenUsage']>;
				timeSpent?: number;
				draftPrNumber?: number;
				draftPrUrl?: string;
				error?: string;
			}): Promise<{ updated: boolean }> => {
				const {
					contributionId,
					status,
					progress,
					tokenUsage,
					timeSpent,
					draftPrNumber,
					draftPrUrl,
					error,
				} = params;
				const updated = await updateState(app, (state) => {
					const contribution = state.active.find((c) => c.id === contributionId);
					if (!contribution) return { changed: false, result: false };

					if (status) contribution.status = status;
					if (progress) contribution.progress = { ...contribution.progress, ...progress };
					if (tokenUsage) contribution.tokenUsage = { ...contribution.tokenUsage, ...tokenUsage };
					if (timeSpent !== undefined) contribution.timeSpent = timeSpent;
					if (draftPrNumber !== undefined) contribution.draftPrNumber = draftPrNumber;
					if (draftPrUrl !== undefined) contribution.draftPrUrl = draftPrUrl;
					if (error) contribution.error = error;
					return { changed: true, result: true };
				});

				if (updated) broadcastSymphonyUpdate(safeSend);
				return { updated };
			}
		)
	);

	/**
	 * Complete a contribution (mark PR as ready).
	 * Accepts optional stats from the frontend which override stored values.
	 */
	ipcMain.handle(
		'symphony:complete',
		createIpcHandler(
			handlerOpts('complete'),
			async (params: {
				contributionId: string;
				prBody?: string;
				stats?: {
					inputTokens: number;
					outputTokens: number;
					estimatedCost: number;
					timeSpentMs: number;
					documentsProcessed: number;
					tasksCompleted: number;
				};
			}): Promise<Omit<CompleteContributionResponse, 'success'>> => {
				const { contributionId, stats } = params;
				const claimed = await updateState<{
					error?: string;
					contribution?: ActiveContribution & { draftPrNumber: number; draftPrUrl: string };
				}>(app, (state) => {
					const found = state.active.find((c) => c.id === contributionId);
					if (!found) return { changed: false, result: { error: 'Contribution not found' } };

					// Can't complete if there's no draft PR yet
					const { draftPrNumber, draftPrUrl } = found;
					if (!draftPrNumber || !draftPrUrl) {
						return {
							changed: false,
							result: {
								error: 'No draft PR exists yet. Make a commit to create the PR first.',
							},
						};
					}

					found.status = 'completing';
					return {
						changed: true,
						result: { contribution: { ...found, draftPrNumber, draftPrUrl } },
					};
				});
				if (!claimed.contribution) return { error: claimed.error };
				const { contribution } = claimed;

				// Mark PR as ready (use upstreamSlug for fork contributions)
				const upstreamSlug =
					contribution.isFork && contribution.upstreamSlug ? contribution.upstreamSlug : undefined;
				const readyResult = await markPRReady(
					contribution.localPath,
					contribution.draftPrNumber,
					upstreamSlug
				);
				if (!readyResult.success) {
					await updateState(app, (state) => {
						const failed = state.active.find((c) => c.id === contributionId);
						if (failed) {
							failed.status = 'failed';
							failed.error = readyResult.error;
						}
						return { changed: !!failed, result: undefined };
					});
					return { error: readyResult.error };
				}

				// Post PR comment with stats (use provided stats or fall back to stored values)
				const commentStats = stats || {
					inputTokens: contribution.tokenUsage.inputTokens,
					outputTokens: contribution.tokenUsage.outputTokens,
					estimatedCost: contribution.tokenUsage.estimatedCost,
					timeSpentMs: contribution.timeSpent,
					documentsProcessed: contribution.progress.completedDocuments,
					tasksCompleted: contribution.progress.completedTasks,
				};

				const commentResult = await postPRComment(
					contribution.localPath,
					contribution.draftPrNumber,
					commentStats,
					upstreamSlug
				);

				if (!commentResult.success) {
					// Log but don't fail - the PR is already ready, comment is just bonus
					logger.warn('Failed to post PR comment', LOG_CONTEXT, {
						contributionId,
						error: commentResult.error,
					});
				}

				// Use provided stats for the completed record if available
				const finalInputTokens = stats?.inputTokens ?? contribution.tokenUsage.inputTokens;
				const finalOutputTokens = stats?.outputTokens ?? contribution.tokenUsage.outputTokens;
				const finalCost = stats?.estimatedCost ?? contribution.tokenUsage.estimatedCost;
				const finalTimeSpent = stats?.timeSpentMs ?? contribution.timeSpent;
				const finalDocsProcessed =
					stats?.documentsProcessed ?? contribution.progress.completedDocuments;
				const finalTasksCompleted = stats?.tasksCompleted ?? contribution.progress.completedTasks;

				// Move to completed
				const completed: CompletedContribution = {
					id: contribution.id,
					repoSlug: contribution.repoSlug,
					repoName: contribution.repoName,
					issueNumber: contribution.issueNumber,
					issueTitle: contribution.issueTitle,
					startedAt: contribution.startedAt,
					completedAt: new Date().toISOString(),
					prUrl: contribution.draftPrUrl,
					prNumber: contribution.draftPrNumber,
					tokenUsage: {
						inputTokens: finalInputTokens,
						outputTokens: finalOutputTokens,
						totalCost: finalCost,
					},
					timeSpent: finalTimeSpent,
					documentsProcessed: finalDocsProcessed,
					tasksCompleted: finalTasksCompleted,
				};

				// Update state. An overlapping call may have moved it to history already;
				// it is credited once.
				await updateState(app, (state) => {
					state.active = state.active.filter((c) => c.id !== contributionId);
					if (!state.history.some((c) => c.id === contributionId)) {
						recordCompletedContributionStats(state, completed);
					}
					return { changed: true, result: undefined };
				});

				logger.info('Contribution completed', LOG_CONTEXT, {
					contributionId,
					prUrl: completed.prUrl,
				});

				broadcastSymphonyUpdate(safeSend);

				return {
					prUrl: completed.prUrl,
					prNumber: completed.prNumber,
				};
			}
		)
	);

	/**
	 * Cancel an active contribution.
	 */
	ipcMain.handle(
		'symphony:cancel',
		createIpcHandler(
			handlerOpts('cancel'),
			async (contributionId: string, cleanup?: boolean): Promise<{ cancelled: boolean }> => {
				const contribution = (await readState(app)).active.find((c) => c.id === contributionId);
				if (!contribution) {
					return { cancelled: false };
				}

				// Optionally cleanup local files. localPath is renderer-supplied and a
				// user may legitimately choose any working directory, so confirm the
				// directory is this contribution's clone before removing it
				// recursively rather than trusting the stored path.
				if (cleanup && contribution.localPath) {
					if (await isContributionClone(contribution.localPath, contribution.repoSlug)) {
						try {
							await fs.rm(contribution.localPath, { recursive: true, force: true });
						} catch (e) {
							void captureException(e);
							logger.warn('Failed to cleanup contribution directory', LOG_CONTEXT, { error: e });
						}
					} else {
						logger.warn("Skipping cleanup, path is not this contribution's clone", LOG_CONTEXT, {
							contributionId,
							localPath: contribution.localPath,
						});
					}
				}

				// Remove from active
				await updateState(app, (state) => {
					state.active = state.active.filter((c) => c.id !== contributionId);
					return { changed: true, result: undefined };
				});

				logger.info('Contribution cancelled', LOG_CONTEXT, { contributionId });

				broadcastSymphonyUpdate(safeSend);

				return { cancelled: true };
			}
		)
	);
}
