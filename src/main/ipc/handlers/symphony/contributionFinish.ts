import { ipcMain } from 'electron';
import fs from 'fs/promises';
import path from 'path';
import { logger } from '../../../utils/logger';
import { createSafeSend } from '../../../utils/safe-send';
import { createIpcHandler } from '../../../utils/ipcHandler';
import { execFileNoThrow } from '../../../utils/execFile';
import { captureException } from '../../../utils/sentry';
import { fetchWithTimeout } from '../../../utils/fetchWithTimeout';
import type { CompletedContribution } from '../../../../shared/symphony-types';
import {
	LOG_CONTEXT,
	handlerOpts,
	updateState,
	broadcastSymphonyUpdate,
	getSymphonyDir,
	checkGhAuthentication,
	getDefaultBranch,
	createSymphonyWipDraftPR,
	recordCompletedContributionStats,
	validateContributionId,
	SymphonyHandlerDependencies,
	SYMPHONY_DOCUMENT_FETCH_TIMEOUT_MS,
} from './shared';

/**
 * Register contribution-finish Symphony IPC handlers: createDraftPR,
 * fetchDocumentContent, manualCredit. Handlers that wrap up or credit a
 * contribution, as opposed to contributionStart.ts which begins one.
 */
export function registerContributionFinishHandlers({
	app,
	getMainWindow,
}: SymphonyHandlerDependencies): void {
	const safeSend = createSafeSend(getMainWindow);

	/**
	 * Create draft PR for a contribution (called on first commit).
	 * Reads metadata from the contribution folder, pushes branch, and creates draft PR.
	 */
	ipcMain.handle(
		'symphony:createDraftPR',
		createIpcHandler(
			handlerOpts('createDraftPR'),
			async (params: {
				contributionId: string;
			}): Promise<{
				success: boolean;
				draftPrNumber?: number;
				draftPrUrl?: string;
				error?: string;
			}> => {
				const { contributionId } = params;

				const idValidation = validateContributionId(contributionId);
				if (!idValidation.valid) {
					return { success: false, error: idValidation.error };
				}

				// Read contribution metadata
				const metadataPath = path.join(
					getSymphonyDir(app),
					'contributions',
					contributionId,
					'metadata.json'
				);
				let metadata: {
					contributionId: string;
					sessionId: string;
					repoSlug: string;
					issueNumber: number;
					issueTitle: string;
					branchName: string;
					localPath: string;
					prCreated: boolean;
					draftPrNumber?: number;
					draftPrUrl?: string;
					upstreamDefaultBranch?: string;
					isFork?: boolean;
					forkSlug?: string;
					upstreamSlug?: string;
				};

				try {
					const content = await fs.readFile(metadataPath, 'utf-8');
					metadata = JSON.parse(content);
				} catch (e) {
					void captureException(e);
					logger.error('Failed to read contribution metadata', LOG_CONTEXT, {
						contributionId,
						error: e,
					});
					return { success: false, error: 'Contribution metadata not found' };
				}

				// Check if PR already created
				if (metadata.prCreated && metadata.draftPrUrl) {
					logger.info('Draft PR already exists', LOG_CONTEXT, {
						contributionId,
						prUrl: metadata.draftPrUrl,
					});
					return {
						success: true,
						draftPrNumber: metadata.draftPrNumber,
						draftPrUrl: metadata.draftPrUrl,
					};
				}

				// Check gh CLI authentication
				const authCheck = await checkGhAuthentication();
				if (!authCheck.authenticated) {
					return { success: false, error: authCheck.error };
				}

				const { localPath, issueNumber, issueTitle, sessionId } = metadata;

				// Check if there are any commits on this branch
				// Use rev-list to count commits not in the default branch
				// Prefer persisted upstream default branch (fork setup may have reconfigured origin)
				const baseBranch = metadata.upstreamDefaultBranch ?? (await getDefaultBranch(localPath));
				const commitCheckResult = await execFileNoThrow(
					'git',
					['rev-list', '--count', `${baseBranch}..HEAD`],
					localPath
				);

				if (commitCheckResult.exitCode !== 0) {
					logger.error('Failed to count commits ahead of base branch', LOG_CONTEXT, {
						contributionId,
						baseBranch,
						error: commitCheckResult.stderr,
					});
					return { success: false, error: `Failed to check commits: ${commitCheckResult.stderr}` };
				}

				const commitCount = parseInt(commitCheckResult.stdout.trim(), 10) || 0;
				if (commitCount === 0) {
					// No commits yet - return success but indicate no PR created
					logger.info('No commits yet, skipping PR creation', LOG_CONTEXT, { contributionId });
					return {
						success: true,
						// No PR fields - caller should know PR wasn't created yet
					};
				}

				logger.info('Found commits, creating draft PR', LOG_CONTEXT, {
					contributionId,
					commitCount,
				});

				// Create draft PR (this also pushes the branch)
				const prResult = await createSymphonyWipDraftPR({
					localPath,
					baseBranch,
					issueNumber,
					issueTitle,
					branchName: metadata.branchName,
					isFork: metadata.isFork,
					forkSlug: metadata.forkSlug,
					upstreamSlug: metadata.upstreamSlug,
				});
				if (!prResult.success) {
					logger.error('Failed to create draft PR', LOG_CONTEXT, {
						contributionId,
						error: prResult.error,
					});
					return { success: false, error: prResult.error };
				}

				// Update metadata with PR info
				metadata.prCreated = true;
				metadata.draftPrNumber = prResult.prNumber;
				metadata.draftPrUrl = prResult.prUrl;
				await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2));

				// Also update the active contribution in state with PR info
				// This is critical for checkPRStatuses to find the PR
				await updateState(app, (state) => {
					const activeContrib = state.active.find((c) => c.id === contributionId);
					if (activeContrib) {
						activeContrib.draftPrNumber = prResult.prNumber;
						activeContrib.draftPrUrl = prResult.prUrl;
					}
					return { changed: !!activeContrib, result: undefined };
				});

				// Broadcast PR creation event
				safeSend('symphony:prCreated', {
					contributionId,
					sessionId,
					draftPrNumber: prResult.prNumber,
					draftPrUrl: prResult.prUrl,
				});

				logger.info('Draft PR created for Symphony contribution', LOG_CONTEXT, {
					contributionId,
					prNumber: prResult.prNumber,
					prUrl: prResult.prUrl,
				});

				return {
					success: true,
					draftPrNumber: prResult.prNumber,
					draftPrUrl: prResult.prUrl,
				};
			}
		)
	);

	// Handler for fetching document content (from main process to avoid CORS)
	ipcMain.handle(
		'symphony:fetchDocumentContent',
		createIpcHandler(
			handlerOpts('fetchDocumentContent'),
			async (params: {
				url: string;
			}): Promise<{ success: boolean; content?: string; error?: string }> => {
				const { url } = params;

				// Validate URL - only allow GitHub URLs
				try {
					const parsed = new URL(url);
					if (
						!['github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com'].some(
							(host) => parsed.hostname === host || parsed.hostname.endsWith('.' + host)
						)
					) {
						return { success: false, error: 'Only GitHub URLs are allowed' };
					}
					if (parsed.protocol !== 'https:') {
						return { success: false, error: 'Only HTTPS URLs are allowed' };
					}
				} catch {
					return { success: false, error: 'Invalid URL' };
				}

				try {
					logger.info('Fetching document content', LOG_CONTEXT, { url });
					const response = await fetchWithTimeout(url, {}, SYMPHONY_DOCUMENT_FETCH_TIMEOUT_MS);
					if (!response.ok) {
						return { success: false, error: `HTTP ${response.status}: ${response.statusText}` };
					}
					const content = await response.text();
					return { success: true, content };
				} catch (error) {
					logger.error('Failed to fetch document content', LOG_CONTEXT, { url, error });
					return {
						success: false,
						error: error instanceof Error ? error.message : 'Failed to fetch document',
					};
				}
			}
		)
	);

	/**
	 * Manually credit a contribution (for contributions made outside Symphony workflow).
	 * This allows crediting a user for work done on a PR that wasn't tracked through Symphony.
	 */
	ipcMain.handle(
		'symphony:manualCredit',
		createIpcHandler(
			handlerOpts('manualCredit'),
			async (params: {
				repoSlug: string;
				repoName: string;
				issueNumber: number;
				issueTitle: string;
				prNumber: number;
				prUrl: string;
				startedAt?: string;
				completedAt?: string;
				wasMerged?: boolean;
				mergedAt?: string;
				tokenUsage?: {
					inputTokens?: number;
					outputTokens?: number;
					totalCost?: number;
				};
				timeSpent?: number;
				documentsProcessed?: number;
				tasksCompleted?: number;
			}): Promise<{ contributionId?: string; error?: string }> => {
				const {
					repoSlug,
					repoName,
					issueNumber,
					issueTitle,
					prNumber,
					prUrl,
					startedAt,
					completedAt,
					wasMerged,
					mergedAt,
					tokenUsage,
					timeSpent,
					documentsProcessed,
					tasksCompleted,
				} = params;

				// Validate required fields
				if (!repoSlug || !repoName || !issueNumber || !prNumber || !prUrl) {
					return {
						error: 'Missing required fields: repoSlug, repoName, issueNumber, prNumber, prUrl',
					};
				}
				if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
					return { error: 'Invalid issue number' };
				}
				if (!Number.isInteger(prNumber) || prNumber <= 0) {
					return { error: 'Invalid PR number' };
				}

				const now = new Date().toISOString();
				const contributionId = `manual_${issueNumber}_${Date.now()}`;

				const completed: CompletedContribution = {
					id: contributionId,
					repoSlug,
					repoName,
					issueNumber,
					issueTitle: issueTitle || `Issue #${issueNumber}`,
					startedAt: startedAt || now,
					completedAt: completedAt || now,
					prUrl,
					prNumber,
					tokenUsage: {
						inputTokens: tokenUsage?.inputTokens ?? 0,
						outputTokens: tokenUsage?.outputTokens ?? 0,
						totalCost: tokenUsage?.totalCost ?? 0,
					},
					timeSpent: timeSpent ?? 0,
					documentsProcessed: documentsProcessed ?? 0,
					tasksCompleted: tasksCompleted ?? 1,
					wasMerged: wasMerged ?? false,
					mergedAt: mergedAt,
				};

				const creditedAs = await updateState(app, (state) => {
					// Check if this PR is already credited
					const existing = state.history.find(
						(c) => c.repoSlug === repoSlug && c.prNumber === prNumber
					);
					if (existing) return { changed: false, result: existing.id };
					recordCompletedContributionStats(state, completed);
					return { changed: true, result: null };
				});
				if (creditedAs !== null) {
					return {
						error: `PR #${prNumber} is already credited (contribution: ${creditedAs})`,
					};
				}

				logger.info('Manual contribution credited', LOG_CONTEXT, {
					contributionId,
					repoSlug,
					prNumber,
					prUrl,
				});

				broadcastSymphonyUpdate(safeSend);

				return { contributionId };
			}
		)
	);
}
