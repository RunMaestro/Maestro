/**
 * Claude Session IPC Handlers
 *
 * This module handles IPC calls for Claude Code session management:
 * - Get project stats (with progressive updates)
 * - Session origins tracking (Maestro vs CLI)
 * - Get available slash commands and skills
 *
 * Extracted from main/index.ts to improve code organization.
 */

import { ipcMain, BrowserWindow } from 'electron';
import type { ClaudeSessionOriginsData } from '../../stores/types';
import { setClaudeSessionOrigin } from '../../storage/claude-session-origins';
import { discoverClaudeSkills } from '../../../shared/maestro-lib/agents/claude-skills';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import Store from 'electron-store';
import { logger } from '../../utils/logger';
import { withIpcErrorLogging } from '../../utils/ipcHandler';
import { createSafeSend } from '../../utils/safe-send';
import {
	beginDerivationUpgrade,
	encodeClaudeProjectPath,
	finishDerivationUpgrade,
	isDerivationStale,
	isUnchangedPricingSample,
	loadStatsCache,
	recordUpgradeBaseline,
	saveStatsCache,
	shouldFinalizeDerivationUpgrade,
	statsCacheScope,
	type PerProjectSessionStats,
	type ProjectTokenSplit,
	SessionStatsCache,
	STATS_CACHE_VERSION,
} from '../../utils/statsCache';
import { createCacheCheckpointer } from '../../utils/cache-checkpointer';
import { mapWithConcurrency, LOCAL_SESSION_PARSE_CONCURRENCY } from '../../utils/concurrency';
import { runTranscriptParse } from '../../transcript-parse/transcript-parse-pool';
import { withStatsIndexing } from '../../stats/stats-indexing';
import { captureException } from '../../utils/sentry';
import { isExpectedSessionReadError } from '../../utils/session-read-errors';
import {
	snapshotStarredTranscript,
	releaseTranscriptMirror,
} from '../../storage/starred-transcript-mirror';
import { resolveAgentAccountDir } from '../../agents/provider-account-dirs';

const LOG_CONTEXT = '[ClaudeSessions]';
const ORIGINS_LOG_CONTEXT = '[ClaudeSessionOrigins]';
const COMMANDS_LOG_CONTEXT = '[ClaudeCommands]';

/**
 * Helper function to create consistent handler options
 */
function handlerOpts(operation: string, context: string = LOG_CONTEXT) {
	return { context, operation, logSuccess: false };
}

// ClaudeSessionOriginInfo and ClaudeSessionOriginsData imported from stores/types

/**
 * Dependencies required for Claude handlers
 */
export interface ClaudeHandlerDependencies {
	claudeSessionOriginsStore: Store<ClaudeSessionOriginsData>;
	getMainWindow: () => BrowserWindow | null;
}

/**
 * Per-project fields a derivation upgrade rescales on archived sessions, whose
 * transcripts are gone and cannot be re-parsed.
 */
const PROJECT_STATS_UPGRADE_FIELDS = ['costUsd', 'tokens', 'messages'] as const;

/** Minimum gap between streamed project-stats updates while a scan runs. */
const PROJECT_STATS_UPDATE_INTERVAL_MS = 250;

/**
 * Register all Claude-related IPC handlers.
 */
export function registerClaudeHandlers(deps: ClaudeHandlerDependencies): void {
	const { claudeSessionOriginsStore, getMainWindow } = deps;
	const safeSend = createSafeSend(getMainWindow);
	// In-flight `claude:getProjectStats` scans, by transcript folder.
	const projectStatsScans = new Map<string, Promise<Record<string, unknown>>>();

	// ============ Get Project Stats ============

	ipcMain.handle(
		'claude:getProjectStats',
		withIpcErrorLogging(
			handlerOpts('getProjectStats'),
			async (projectPath: string, ownerAgentId?: string) => {
				// Helper to send progressive updates to renderer
				const sendUpdate = (stats: {
					totalSessions: number;
					totalMessages: number;
					totalCostUsd: number;
					totalSizeBytes: number;
					totalTokens: number;
					tokenSplit?: ProjectTokenSplit;
					unsplitTokens?: number;
					oldestTimestamp: string | null;
					processedCount?: number;
					isComplete: boolean;
				}) => {
					safeSend('claude:projectStatsUpdate', { projectPath, ...stats });
				};

				// Total the pool of the account the browsing agent runs under; without
				// an owner (older callers) this is the default account, as before.
				const encodedPath = encodeClaudeProjectPath(projectPath);
				const defaultProjectDir = path.join(os.homedir(), '.claude', 'projects', encodedPath);
				const configDir = ownerAgentId ? resolveAgentAccountDir(ownerAgentId) : undefined;
				const projectDir = configDir
					? path.join(configDir, 'projects', encodedPath)
					: defaultProjectDir;
				const cacheScope = await statsCacheScope(projectDir, defaultProjectDir);

				// Check if the directory exists
				try {
					await fs.access(projectDir);
				} catch {
					return {
						totalSessions: 0,
						totalMessages: 0,
						totalCostUsd: 0,
						totalSizeBytes: 0,
						totalTokens: 0,
						oldestTimestamp: null,
					};
				}

				// One scan per project folder: the browser re-requests on every reopen,
				// and a second scan would parse every transcript again and race the
				// first writing the same cache file.
				const existingScan = projectStatsScans.get(projectDir);
				if (existingScan) return existingScan;
				const scan = (async () => {
					// Load existing cache. An older-but-compatible cache was derived by an
					// earlier parser, so every live session is re-parsed and the archived
					// ones are rescaled once the re-parse is done. Staleness is per entry
					// so the upgrade can be checkpointed and resumed (`DerivationUpgrade`).
					const cache = await loadStatsCache(projectPath, cacheScope);
					const loadedVersion = cache?.version ?? STATS_CACHE_VERSION;
					const isStale = (entry: { derivedVersion?: number }) =>
						isDerivationStale(entry, loadedVersion, STATS_CACHE_VERSION);
					const upgrade = beginDerivationUpgrade(cache, STATS_CACHE_VERSION);

					// List all .jsonl files
					const files = await fs.readdir(projectDir);
					const sessionFiles = files.filter((f) => f.endsWith('.jsonl'));

					// Track which sessions need processing
					const sessionsToProcess: {
						sessionId: string;
						filename: string;
						filePath: string;
						mtimeMs: number;
						sizeBytes: number;
					}[] = [];
					const currentSessionIds = new Set<string>();

					for (const filename of sessionFiles) {
						const sessionId = filename.replace('.jsonl', '');
						const filePath = path.join(projectDir, filename);

						try {
							const fileStat = await fs.stat(filePath);
							// Skip 0-byte sessions (created but abandoned before any content was written)
							if (fileStat.size === 0) continue;

							currentSessionIds.add(sessionId);
							const cachedSession = cache?.sessions[sessionId];

							if (
								!cachedSession ||
								cachedSession.fileMtimeMs < fileStat.mtimeMs ||
								isStale(cachedSession)
							) {
								sessionsToProcess.push({
									sessionId,
									filename,
									filePath,
									mtimeMs: fileStat.mtimeMs,
									sizeBytes: fileStat.size,
								});
							}
						} catch {
							// Skip files we can't stat
						}
					}

					// Build new cache. It keeps the loaded version until the upgrade is
					// done, so a checkpoint saved part way never claims to be upgraded.
					const newCache: SessionStatsCache = {
						version: loadedVersion,
						upgrade,
						sessions: {},
						totals: {
							totalSessions: 0,
							totalMessages: 0,
							totalCostUsd: 0,
							totalSizeBytes: 0,
							totalTokens: 0,
							oldestTimestamp: null,
						},
						lastUpdated: Date.now(),
					};

					// ============================================================================
					// Archive Preservation Pattern
					// ============================================================================
					// IMPORTANT: When JSONL files are deleted, we MUST preserve session stats by
					// marking them as archived (not by dropping them). This ensures lifetime stats
					// (costs, messages, tokens, oldest timestamp) survive file cleanup.
					//
					// This pattern MUST match the global stats cache behavior in agentSessions.ts.
					// If you modify this logic, update both files and the corresponding tests.
					// ============================================================================

					if (cache) {
						for (const [sessionId, sessionStats] of Object.entries(cache.sessions)) {
							// Every cached session is carried over, including the ones about to
							// be re-parsed: a checkpoint saved before the re-parse reaches them
							// must still hold them, and a re-parse that fails keeps the old
							// numbers rather than dropping the session.
							newCache.sessions[sessionId] = {
								...sessionStats,
								// A file still on disk is live (and un-archived if it reappeared);
								// a DELETED one keeps its stats with the archived flag, so it still
								// counts toward lifetime totals. We must NOT drop deleted sessions.
								archived: !currentSessionIds.has(sessionId),
							};
						}
					}

					// Send immediate update with cached data (so UI shows something right away)
					if (Object.keys(newCache.sessions).length > 0) {
						const cachedTotals = calculateTotals(newCache);
						sendUpdate({ ...cachedTotals, isComplete: sessionsToProcess.length === 0 });
					}

					// Process new/modified sessions on the worker pool, checkpointing as it goes
					const checkpoint = createCacheCheckpointer(() => {
						newCache.lastUpdated = Date.now();
						return saveStatsCache(projectPath, newCache, cacheScope);
					});
					let processedCount = 0;
					let lastUpdateAt = 0;
					await withStatsIndexing(
						{
							id: 'project-stats',
							label: 'Session browser totals',
							reason: upgrade ? 'upgrade' : 'index',
						},
						async (progress) => {
							progress.addWork(
								sessionsToProcess.length,
								sessionsToProcess.reduce((sum, s) => sum + s.sizeBytes, 0)
							);
							await mapWithConcurrency(
								sessionsToProcess,
								LOCAL_SESSION_PARSE_CONCURRENCY,
								async ({ sessionId, filename, filePath, mtimeMs, sizeBytes }) => {
									try {
										const stats = await runTranscriptParse({
											kind: 'claude-project-stats',
											filePath,
											sizeBytes,
										});
										const previous = newCache.sessions[sessionId];
										const next: PerProjectSessionStats = {
											fileMtimeMs: mtimeMs,
											...stats,
											archived: false, // Explicitly mark as active (file exists)
											derivedVersion: STATS_CACHE_VERSION,
										};
										// Only an unchanged transcript is a pricing sample: one whose mtime
										// differs from the cache or whose mtime/size moved during the parse
										// mixes new spend into the ratio.
										if (
											upgrade &&
											previous &&
											isStale(previous) &&
											(await isUnchangedPricingSample({
												filePath,
												cachedMtimeMs: previous.fileMtimeMs,
												mtimeMs,
												sizeBytes,
											}))
										) {
											recordUpgradeBaseline(
												upgrade,
												previous,
												next,
												loadedVersion,
												PROJECT_STATS_UPGRADE_FIELDS
											);
										}
										newCache.sessions[sessionId] = next;
										processedCount++;

										// Totals walk every session, so stream them at a bounded rate
										// rather than once per file (quadratic on a large project).
										const now = Date.now();
										if (now - lastUpdateAt >= PROJECT_STATS_UPDATE_INTERVAL_MS) {
											lastUpdateAt = now;
											sendUpdate({
												...calculateTotals(newCache),
												processedCount,
												isComplete: false,
											});
										}
									} catch (error) {
										// A transcript we merely discovered under `~/.claude/projects` can be
										// unreadable or gone by the time we read it - environmental, not a
										// Maestro fault, so warn locally and keep it out of Sentry
										// (MAESTRO-YJ). Everything else still reports.
										if (isExpectedSessionReadError(error)) {
											logger.warn(`Session file not readable: ${filename}`, LOG_CONTEXT, { error });
										} else {
											void captureException(error);
											logger.error(`Error parsing session file: ${filename}`, LOG_CONTEXT, error);
										}
									} finally {
										progress.advance(1, sizeBytes);
										checkpoint.maybe();
									}
								}
							);
						}
					);
					await checkpoint.settle();

					if (upgrade) {
						if (
							shouldFinalizeDerivationUpgrade(
								newCache.sessions,
								loadedVersion,
								STATS_CACHE_VERSION,
								upgrade
							)
						) {
							finishDerivationUpgrade(
								newCache.sessions,
								loadedVersion,
								STATS_CACHE_VERSION,
								upgrade,
								PROJECT_STATS_UPGRADE_FIELDS,
								['costUsd']
							);
							delete newCache.upgrade;
							newCache.version = STATS_CACHE_VERSION;
						}
					} else {
						newCache.version = STATS_CACHE_VERSION;
					}
					newCache.lastUpdated = Date.now();

					// Calculate final totals
					const finalTotals = calculateTotals(newCache);

					// Save cache
					await saveStatsCache(projectPath, newCache, cacheScope);

					const cachedCount = Object.keys(newCache.sessions).length - sessionsToProcess.length;
					logger.info(
						`Project stats: ${sessionsToProcess.length} new/modified, ${cachedCount} cached, $${finalTotals.totalCostUsd.toFixed(2)}`,
						LOG_CONTEXT
					);

					sendUpdate({ ...finalTotals, processedCount, isComplete: true });
					return { ...finalTotals, isComplete: true };
				})().finally(() => {
					projectStatsScans.delete(projectDir);
				});
				projectStatsScans.set(projectDir, scan);
				return scan;
			}
		)
	);

	// ============ Get Commands ============

	ipcMain.handle(
		'claude:getCommands',
		withIpcErrorLogging(
			handlerOpts('getCommands', COMMANDS_LOG_CONTEXT),
			async (projectPath: string, configDir?: string) => {
				const accountDir = configDir || path.join(os.homedir(), '.claude');
				const commands: Array<{ command: string; description: string }> = [];

				const extractDescription = async (filePath: string): Promise<string> => {
					try {
						const content = await fs.readFile(filePath, 'utf-8');
						const lines = content.split('\n');
						let inFrontmatter = false;
						for (const line of lines) {
							const trimmed = line.trim();
							if (trimmed === '---') {
								inFrontmatter = !inFrontmatter;
								continue;
							}
							if (inFrontmatter) continue;
							if (trimmed.length > 0) {
								return trimmed.replace(/^#+\s*/, '').slice(0, 100);
							}
						}
						return 'No description';
					} catch {
						return 'No description';
					}
				};

				const scanCommandsDir = async (dir: string, prefix: string = '') => {
					try {
						const entries = await fs.readdir(dir, { withFileTypes: true });
						for (const entry of entries) {
							if (entry.isFile() && entry.name.endsWith('.md')) {
								const cmdName = entry.name.replace('.md', '');
								const cmdPath = path.join(dir, entry.name);
								const description = await extractDescription(cmdPath);
								const command = prefix ? `/${prefix}:${cmdName}` : `/${cmdName}`;
								commands.push({ command, description });
							}
						}
					} catch {
						// Directory doesn't exist or isn't readable
					}
				};

				// 1. User-defined commands
				const userCommandsDir = path.join(accountDir, 'commands');
				await scanCommandsDir(userCommandsDir);

				// 2. Project-level commands
				const projectCommandsDir = path.join(projectPath, '.claude', 'commands');
				await scanCommandsDir(projectCommandsDir);

				// 3. Enabled plugins' commands
				const settingsPath = path.join(accountDir, 'settings.json');
				try {
					const settingsContent = await fs.readFile(settingsPath, 'utf-8');
					const settings = JSON.parse(settingsContent);
					const enabledPlugins = settings.enabledPlugins || {};

					const installedPluginsPath = path.join(accountDir, 'plugins', 'installed_plugins.json');
					const installedContent = await fs.readFile(installedPluginsPath, 'utf-8');
					const installedPlugins = JSON.parse(installedContent);

					for (const pluginId of Object.keys(enabledPlugins)) {
						if (!enabledPlugins[pluginId]) continue;

						const pluginInfo = installedPlugins.plugins?.[pluginId];
						if (!pluginInfo?.installPath) continue;

						const pluginCommandsDir = path.join(pluginInfo.installPath, 'commands');
						const pluginName = pluginId.split('@')[0];
						await scanCommandsDir(pluginCommandsDir, pluginName);
					}
				} catch {
					// Settings or installed plugins not readable
				}

				logger.info(
					`Found ${commands.length} Claude commands for project: ${projectPath}`,
					COMMANDS_LOG_CONTEXT
				);
				return commands;
			}
		)
	);

	// ============ Get Skills ============

	const SKILLS_LOG_CONTEXT = '[ClaudeSkills]';

	ipcMain.handle(
		'claude:getSkills',
		withIpcErrorLogging(
			handlerOpts('getSkills', SKILLS_LOG_CONTEXT),
			async (projectPath: string) => {
				// The same reader a headless host's `/skills` uses (`discoverClaudeSkills`).
				const skills = await discoverClaudeSkills(projectPath, os.homedir());

				logger.info(
					`Found ${skills.length} Claude skills for project: ${projectPath}`,
					SKILLS_LOG_CONTEXT
				);
				return skills;
			}
		)
	);

	// ============ Session Origins ============

	ipcMain.handle(
		'claude:registerSessionOrigin',
		withIpcErrorLogging(
			handlerOpts('registerSessionOrigin', ORIGINS_LOG_CONTEXT),
			async (
				projectPath: string,
				agentSessionId: string,
				origin: 'user' | 'auto',
				sessionName?: string
			) => {
				// Called on every turn, so it must merge: replacing the record wipes
				// the tab name and star other paths wrote.
				setClaudeSessionOrigin(
					claudeSessionOriginsStore,
					projectPath,
					agentSessionId,
					sessionName ? { origin, sessionName } : { origin }
				);
				logger.debug(
					`Registered Claude session origin: ${agentSessionId} = ${origin}${sessionName ? ` (name: ${sessionName})` : ''}`,
					ORIGINS_LOG_CONTEXT,
					{ projectPath }
				);
				return true;
			}
		)
	);

	ipcMain.handle(
		'claude:updateSessionName',
		withIpcErrorLogging(
			handlerOpts('updateSessionName', ORIGINS_LOG_CONTEXT),
			async (projectPath: string, agentSessionId: string, sessionName: string) => {
				setClaudeSessionOrigin(claudeSessionOriginsStore, projectPath, agentSessionId, {
					sessionName,
				});
				logger.debug(
					`Updated Claude session name: ${agentSessionId} = ${sessionName}`,
					ORIGINS_LOG_CONTEXT,
					{ projectPath }
				);
				return true;
			}
		)
	);

	ipcMain.handle(
		'claude:updateSessionStarred',
		withIpcErrorLogging(
			handlerOpts('updateSessionStarred', ORIGINS_LOG_CONTEXT),
			async (projectPath: string, agentSessionId: string, starred: boolean) => {
				const starEntry = setClaudeSessionOrigin(
					claudeSessionOriginsStore,
					projectPath,
					agentSessionId,
					{ starred }
				);
				logger.debug(
					`Updated Claude session starred: ${agentSessionId} = ${starred}`,
					ORIGINS_LOG_CONTEXT,
					{ projectPath }
				);

				// Mirror the transcript on star / drop it on unstar so the conversation
				// survives provider-side deletion. Fire-and-forget - see the generic
				// agentSessions:setSessionStarred handler for the rationale.
				const starSessionName = typeof starEntry === 'object' ? starEntry.sessionName : undefined;
				if (starred) {
					void snapshotStarredTranscript({
						agentId: 'claude-code',
						projectPath,
						sessionId: agentSessionId,
						sessionName: starSessionName,
					});
				} else {
					void releaseTranscriptMirror({ agentId: 'claude-code', sessionId: agentSessionId });
				}
				return true;
			}
		)
	);

	ipcMain.handle(
		'claude:updateSessionContextUsage',
		withIpcErrorLogging(
			handlerOpts('updateSessionContextUsage', ORIGINS_LOG_CONTEXT),
			async (projectPath: string, agentSessionId: string, contextUsage: number) => {
				setClaudeSessionOrigin(claudeSessionOriginsStore, projectPath, agentSessionId, {
					contextUsage,
				});
				// Don't log - this updates frequently and would spam logs
				return true;
			}
		)
	);

	ipcMain.handle(
		'claude:getSessionOrigins',
		withIpcErrorLogging(
			handlerOpts('getSessionOrigins', ORIGINS_LOG_CONTEXT),
			async (projectPath: string) => {
				const origins = claudeSessionOriginsStore.get('origins', {});
				return origins[projectPath] || {};
			}
		)
	);
}

/**
 * Helper to calculate totals from session stats cache.
 *
 * IMPORTANT: This function intentionally includes ALL sessions (both active and archived)
 * in the totals. Archived sessions (where JSONL files have been deleted) MUST still count
 * toward lifetime statistics. This preserves historical cost tracking and session counts.
 *
 * Do NOT add filtering for `archived` flag here - that would break lifetime stats.
 */
function calculateTotals(cache: SessionStatsCache) {
	let totalSessions = 0;
	let totalMessages = 0;
	let totalCostUsd = 0;
	let totalSizeBytes = 0;
	let totalTokens = 0;
	const tokenSplit: ProjectTokenSplit = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
	};
	// Tokens of archived sessions cached before the split existed: counted in the
	// total, but nothing says which kind they were.
	let unsplitTokens = 0;
	let oldestTimestamp: string | null = null;

	// Include ALL sessions (active + archived) for lifetime totals
	for (const stats of Object.values(cache.sessions)) {
		totalSessions++;
		totalMessages += stats.messages;
		totalCostUsd += stats.costUsd;
		totalSizeBytes += stats.sizeBytes;
		totalTokens += stats.tokens;
		if (stats.tokenSplit) {
			tokenSplit.inputTokens += stats.tokenSplit.inputTokens;
			tokenSplit.outputTokens += stats.tokenSplit.outputTokens;
			tokenSplit.cacheReadTokens += stats.tokenSplit.cacheReadTokens;
			tokenSplit.cacheCreationTokens += stats.tokenSplit.cacheCreationTokens;
		} else {
			unsplitTokens += stats.tokens;
		}

		if (stats.oldestTimestamp) {
			if (!oldestTimestamp || new Date(stats.oldestTimestamp) < new Date(oldestTimestamp)) {
				oldestTimestamp = stats.oldestTimestamp;
			}
		}
	}

	return {
		totalSessions,
		totalMessages,
		totalCostUsd,
		totalSizeBytes,
		totalTokens,
		tokenSplit,
		unsplitTokens,
		oldestTimestamp,
	};
}
