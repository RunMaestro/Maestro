/**
 * Agent Sessions IPC Handlers
 *
 * This module provides generic IPC handlers for agent session management
 * that work with any agent supporting the AgentSessionStorage interface.
 *
 * This is the preferred API for new code. The window.maestro.claude.* API
 * remains for backwards compatibility but logs deprecation warnings.
 *
 * Usage:
 * - window.maestro.agentSessions.list(agentId, projectPath)
 * - window.maestro.agentSessions.read(agentId, projectPath, sessionId)
 * - window.maestro.agentSessions.search(agentId, projectPath, query, mode)
 * - window.maestro.agentSessions.getGlobalStats() - aggregates from all providers
 */

import type { SubagentDetail, SubagentRecord } from '../../../shared/subagents/types';
import { ipcMain, BrowserWindow } from 'electron';
import Store from 'electron-store';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { logger } from '../../utils/logger';
import { createHandlerOpts, withIpcErrorLogging } from '../../utils/ipcHandler';
import { createSafeSend } from '../../utils/safe-send';
import {
	getSessionStorage,
	hasSessionStorage,
	getAllSessionStorages,
	type DeleteMessagePairResult,
} from '../../agents';
import {
	getLiveSessions,
	getSshRemoteById,
	getProductionDataPath,
	getSettingsStore,
	getAgentConfigsStore,
} from '../../stores';
import { isInitialized } from '../../stores/instances';
import type { AgentSessionOriginsData, ClaudeSessionOriginsData } from '../../stores/types';
import { setClaudeSessionOrigin } from '../../storage/claude-session-origins';
import { normalizeMessagePins } from '../../../shared/messagePins';
import { sessionOriginStoreFor } from '../../../shared/sessionOriginStore';
import {
	getLifetimeUsage,
	setLifetimeUsageUpdateSink,
	startLifetimeUsageObservation,
} from '../../stats/lifetime-usage/lifetime-usage-service';
import type {
	AgentSessionInfo,
	AgentSessionStorage,
	PaginatedSessionsResult,
	SessionMessagesResult,
	SessionSearchResult,
	SessionSearchMode,
	SessionListOptions,
	SessionReadOptions,
} from '../../agents';
import type {
	GlobalAgentStats,
	ProviderStats,
	SshRemoteConfig,
	AgentSshRemoteConfig,
} from '../../../shared/types';
import { captureException } from '../../utils/sentry';
import { isExpectedSessionReadError } from '../../utils/session-read-errors';
import {
	snapshotStarredTranscript,
	releaseTranscriptMirror,
	releaseSnoozedTranscriptMirror,
	restoreStarredTranscript,
	listMirroredStarredSessions,
	type MirrorRetainReason,
} from '../../storage/starred-transcript-mirror';
import { getHistoryManager } from '../../history-manager';
import { resolveAgentAccountDir } from '../../agents/provider-account-dirs';
import { resolveSshLaunchTarget } from '../../utils/ssh-remote-resolver';
import { nativeAccountRef, resolveLocalGrokLaunchAccount } from '../../../shared/agentAccountDir';
import { buildAgentEnvironment } from '../../../shared/maestro-lib/launch/env';
import {
	grokLaunchArgsProblem,
	parseCustomArgs,
} from '../../../shared/maestro-lib/launch/agent-args';
import { GROK_COMPAT_ISOLATION_ENV_VARS } from '../../../shared/maestro-lib/providers/definitions';
import { canonicalJson } from '../../../shared/canonicalJson';
import { grokInstallationId } from '../../../shared/maestro-lib/grok/host-seams';
import type { NativeSessionBinding } from '../../../shared/maestro-lib/agents/providerSwap';
import { resolveAgentEnvironment } from '../../../shared/agentEnvironment';

// Re-export for backwards compatibility
export type { GlobalAgentStats, ProviderStats };

const LOG_CONTEXT = '[AgentSessions]';

/**
 * Re-exported so existing importers keep resolving from here. The definition
 * moved to `src/main/utils/session-read-errors.ts` because the sibling read
 * sites that hit the same boundary (`storage/claude-session-storage.ts`,
 * `ipc/handlers/claude.ts`) can't import from this module without a cycle.
 */
export { isExpectedSessionReadError };

/** Generic agent session origins data (one definition, in the stores module). */
export type { AgentSessionOriginsData } from '../../stores/types';

/**
 * Dependencies required for agent sessions handlers
 */
export interface AgentSessionsHandlerDependencies {
	getMainWindow: () => BrowserWindow | null;
	agentSessionOriginsStore?: Store<AgentSessionOriginsData>;
	/**
	 * The legacy Claude origins store. Claude Code and Codex keep their origin
	 * records there (see `sessionOriginStoreFor`), so a write for those
	 * providers has to land in it rather than in the generic store.
	 */
	claudeSessionOriginsStore?: Store<ClaudeSessionOriginsData>;
}

/**
 * Read a session from THIS machine when its SSH agent's host has no copy.
 *
 * An agent moved onto an SSH remote keeps the conversations it had before the
 * move on the local disk, and the Starred section and history still list them.
 * Reading only the remote returned nothing, so those conversations reported as
 * aged out while their transcripts sat intact here. Returns null when the
 * local disk has none either, so the caller keeps the remote's empty result.
 * Resuming such a session still runs on the remote, which has no transcript
 * for it.
 */
async function readLocalTranscriptFallback(
	storage: AgentSessionStorage,
	agentId: string,
	projectPath: string,
	sessionId: string,
	options?: SessionReadOptions
): Promise<SessionMessagesResult | null> {
	if (!options?.offset) {
		await restoreStarredTranscript({ agentId, projectPath, sessionId });
	}
	let local: SessionMessagesResult;
	try {
		local = await storage.readSessionMessages(projectPath, sessionId, options);
	} catch (error) {
		// A missing local file is the expected answer for a session that only
		// ever lived on the remote; anything else is worth reporting.
		if (!isExpectedSessionReadError(error)) void captureException(error);
		return null;
	}
	if (local.total === 0) return null;
	logger.info(
		`Read ${local.messages.length} messages for session ${sessionId} (agent: ${agentId}) from the local disk: the SSH remote has no copy`,
		LOG_CONTEXT
	);
	return local;
}

/** Resolve the selected owner before any native read or transcript restoration. */
function resolveHistoryScope(
	agentId: string,
	sshRemoteId?: string,
	ownerAgentId?: string,
	configDir?: string,
	requireLaunchScope = false
): {
	sshConfig?: SshRemoteConfig;
	configDir?: string;
	ownerProjectPath?: string;
	remoteAccountEnv?: Record<string, string>;
	selectionKey: string;
} {
	for (const [name, value] of [
		['ownerAgentId', ownerAgentId],
		['sshRemoteId', sshRemoteId],
	] as const) {
		if (
			value !== undefined &&
			(typeof value !== 'string' || !value.trim() || value.includes('\0'))
		) {
			throw new Error(`Invalid history ${name}.`);
		}
	}
	if (configDir !== undefined && (typeof configDir !== 'string' || configDir.includes('\0'))) {
		throw new Error('Invalid history account directory.');
	}

	let sessionSshConfig: AgentSshRemoteConfig | undefined =
		sshRemoteId === undefined ? undefined : { enabled: true, remoteId: sshRemoteId };
	let owner;
	if (ownerAgentId !== undefined) {
		owner = getLiveSessions().find((session) => session.id === ownerAgentId);
		if (!owner || owner.toolType !== agentId) {
			throw new Error(
				'History owner is unavailable or uses a different provider. Refresh the agent selection.'
			);
		}
		if (configDir !== undefined) {
			throw new Error('An owned history read cannot override its account directory.');
		}
		// Prefer the current configured target; retain legacy observed SSH routing
		// only when no configuration exists. Never expand its home on this host.
		sessionSshConfig =
			owner.sessionSshRemoteConfig ??
			(owner.sshRemoteId ? { enabled: true, remoteId: owner.sshRemoteId } : undefined);
		if (
			sessionSshConfig !== undefined &&
			(typeof sessionSshConfig !== 'object' ||
				sessionSshConfig === null ||
				Array.isArray(sessionSshConfig) ||
				typeof sessionSshConfig.enabled !== 'boolean')
		) {
			throw new Error('History owner has invalid SSH configuration.');
		}
		const ownerRemoteId = sessionSshConfig?.enabled ? sessionSshConfig.remoteId : undefined;
		if (sshRemoteId !== undefined && sshRemoteId !== ownerRemoteId) {
			throw new Error('History SSH target does not match its owner. Refresh the agent selection.');
		}
	}
	const target = resolveSshLaunchTarget(
		{
			getSshRemotes: () => {
				const id = sessionSshConfig?.remoteId;
				const remote = typeof id === 'string' && id.trim() ? getSshRemoteById(id) : undefined;
				return remote ? [remote] : [];
			},
		},
		sessionSshConfig
	);
	if (target.kind === 'unresolved') {
		throw new Error(
			`History SSH target unavailable (${target.reason}). Select an enabled SSH remote.`
		);
	}
	if (owner) {
		if (requireLaunchScope && agentId === 'grok' && target.kind === 'local') {
			const providerConfig = isInitialized()
				? getAgentConfigsStore().get('configs', {}).grok
				: undefined;
			const args = parseCustomArgs(owner.customArgs ?? providerConfig?.customArgs, true);
			if (grokLaunchArgsProblem(args, undefined, owner.cwd)) {
				throw new Error('History owner uses incompatible Grok launch arguments.');
			}
			const env = buildAgentEnvironment({
				surface: 'desktop',
				defaultEnvVars: GROK_COMPAT_ISOLATION_ENV_VARS,
				sessionCustomEnvVars: owner.customEnvVars,
				agentCustomEnvVars: providerConfig?.customEnvVars,
				globalShellEnvVars: isInitialized()
					? getSettingsStore().get('shellEnvVars', {})
					: undefined,
			});
			configDir =
				owner.cwd && path.isAbsolute(owner.cwd)
					? resolveLocalGrokLaunchAccount(owner.cwd, env, os.homedir)
					: undefined;
		} else {
			configDir = resolveAgentAccountDir(owner.id, {
				sessions: [{ ...owner, sessionSshRemoteConfig: sessionSshConfig }],
			});
		}
		// Grok's remote default remains undefined (the adapter uses ~/.grok).
		// A missing local account resolution must never revive the host default.
		if (agentId === 'grok' && target.kind === 'local' && configDir === undefined) {
			throw new Error('History owner account could not be resolved.');
		}
	}
	const sshConfig = target.kind === 'remote' ? structuredClone(target.remote) : undefined;
	const ownerProjectPath = owner
		? sshConfig
			? owner.remoteCwd || sessionSshConfig?.workingDirOverride || owner.projectRoot
			: requireLaunchScope
				? owner.cwd
				: owner.projectRoot
		: undefined;
	// Capture only account-affecting remote launch configuration, without ever
	// reading the desktop's process.env or expanding a remote home locally.
	const remoteAccountEnv =
		agentId === 'grok' && sshConfig && owner
			? Object.fromEntries(
					resolveAgentEnvironment({
						global: {
							...sshConfig.remoteEnv,
							...(isInitialized() ? getSettingsStore().get('shellEnvVars', {}) : {}),
						},
						agent: isInitialized()
							? getAgentConfigsStore().get('configs', {}).grok?.customEnvVars
							: undefined,
						session: owner.customEnvVars,
					})
						.filter(({ key }) => key === 'HOME' || key === 'GROK_HOME')
						.map(({ key, value }) => [key, value])
				)
			: undefined;
	return {
		sshConfig,
		configDir,
		ownerProjectPath,
		remoteAccountEnv,
		// Capture values, not references to mutable store objects. This fence is
		// private to this read; it may contain env values and must never be logged.
		selectionKey: canonicalJson({
			owner: owner && {
				id: owner.id,
				provider: owner.toolType,
				cwd: owner.cwd,
				projectRoot: owner.projectRoot,
				remoteCwd: owner.remoteCwd,
				ssh: sessionSshConfig,
				customPath: owner.customPath,
				customArgs: owner.customArgs,
				customEnvVars: owner.customEnvVars,
			},
			sshConfig,
			configDir,
			remoteAccountEnv,
		}),
	};
}

/** Capture a read's physical scope. This is not yet a native-source receipt:
 * the adapter must confirm which transcript it actually opened, then we recheck.
 * SSH needs an observed endpoint identity; a config is not one, and no host here
 * attests a remote installation, so a remote read stays unbound (unavailable).
 */
async function observeGrokHistoryScope(
	scope: ReturnType<typeof resolveHistoryScope>,
	projectPath: string,
	sessionId: string
): Promise<{
	binding: NativeSessionBinding;
	configDir?: string;
	unavailableReason?: string;
}> {
	if (scope.sshConfig) {
		const unavailable = (reason: string) => ({
			binding: { version: 1, state: 'unknown', reason: 'unobserved' } as const,
			unavailableReason: reason,
		});
		// The selected-account resolver does not fold every launch env layer into
		// its default, so never attest an ambiguous default/tilde root.
		if (
			(scope.configDir === undefined && scope.remoteAccountEnv?.GROK_HOME !== undefined) ||
			((scope.configDir === undefined || scope.configDir.startsWith('~')) &&
				scope.remoteAccountEnv?.HOME !== undefined)
		) {
			return unavailable('history-remote-account-environment-unresolved');
		}
		// An SSH alias/hostname or this desktop's identity cannot stand in for
		// the remote endpoint's own installation identity.
		return unavailable('history-remote-endpoint-unqualified');
	}
	if (
		!scope.configDir ||
		!scope.ownerProjectPath ||
		![projectPath, scope.ownerProjectPath, scope.configDir].every(
			(value) => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value)
		)
	) {
		throw new Error('History requires an absolute owner project and selected account.');
	}
	try {
		const [cwd, ownerCwd, configDir] = await Promise.all([
			fs.realpath(projectPath),
			fs.realpath(scope.ownerProjectPath),
			fs.realpath(scope.configDir),
		]);
		if (cwd !== ownerCwd) throw new Error('History project does not match its owner.');
		return {
			configDir,
			binding: {
				version: 1,
				state: 'bound',
				provider: 'grok',
				nativeSessionId: sessionId,
				accountRef: nativeAccountRef('grok', configDir),
				cwd,
				host: {
					kind: 'local',
					identity: grokInstallationId({
						hostname: os.hostname(),
						productionDataDir: getProductionDataPath(),
					}),
				},
			},
		};
	} catch (error) {
		if (!isExpectedSessionReadError(error)) throw error;
		return { binding: { version: 1, state: 'unknown', reason: 'unobserved' } };
	}
}

/**
 * Helper function to create consistent handler options
 */
const handlerOpts = createHandlerOpts(LOG_CONTEXT, false);

/** A read result with every message's `toolUse` left out (`SessionReadOptions.omitToolUse`). */
function withoutToolUse(result: SessionMessagesResult): SessionMessagesResult {
	return {
		...result,
		messages: result.messages.map(({ toolUse: _toolUse, ...message }) => message),
	};
}

/**
 * Read messages for a provider session using the canonical history ownership,
 * account directory, SSH remote, and Grok `nativeSessionBinding` checks shared
 * by `agentSessions:read` and host-side external session refresh.
 */
export async function readOwnedAgentSessionMessages(
	agentId: string,
	projectPath: string,
	sessionId: string,
	options?: SessionReadOptions & { ownerAgentId?: string },
	sshRemoteId?: string
): Promise<SessionMessagesResult> {
	const retained = options?.nativeSessionBinding;
	if (
		retained !== undefined &&
		(retained?.version !== 1 ||
			retained.state !== 'bound' ||
			retained.provider !== agentId ||
			retained.nativeSessionId !== sessionId ||
			!options?.ownerAgentId ||
			agentId !== 'grok')
	) {
		throw new Error('History ownership is unknown, mismatched or unsupported.');
	}
	const retainedKey = retained === undefined ? undefined : canonicalJson(retained);
	const storage = getSessionStorage(agentId);
	if (!storage) {
		logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
		return { messages: [], total: 0, hasMore: false };
	}

	const scope = resolveHistoryScope(
		agentId,
		sshRemoteId,
		options?.ownerAgentId,
		options?.configDir,
		retained !== undefined
	);
	const { sshConfig } = scope;
	let configDir = scope.configDir;
	let readProjectPath = projectPath;
	// A retained Grok binding names the launch directory. A saved project
	// root can stay fixed when the agent's working directory changes.
	const requestedCwd = retained ? (scope.ownerProjectPath ?? projectPath) : projectPath;
	let observed: Awaited<ReturnType<typeof observeGrokHistoryScope>> | undefined;
	const assertCurrentSelection = () => {
		if (
			resolveHistoryScope(
				agentId,
				sshRemoteId,
				options?.ownerAgentId,
				options?.configDir,
				retained !== undefined
			).selectionKey !== scope.selectionKey
		) {
			throw new Error('History owner settings changed during the read. Refresh the selection.');
		}
	};
	if (agentId === 'grok' && options?.ownerAgentId !== undefined) {
		observed = await observeGrokHistoryScope(scope, requestedCwd, sessionId);
		assertCurrentSelection();
		if (observed.binding.state !== 'bound') {
			return {
				messages: [],
				total: 0,
				hasMore: false,
				nativeSessionBinding: observed.binding,
				source: {
					provider: 'grok',
					status: 'unavailable',
					reason: observed.unavailableReason ?? 'history-scope-unobserved',
				},
			};
		}
		if (retainedKey !== undefined && retainedKey !== canonicalJson(observed.binding)) {
			throw new Error('History ownership does not match the selected account, host or cwd.');
		}
		configDir = observed.configDir;
		readProjectPath = observed.binding.cwd;
	}

	// Rehydrate an aged-out starred session: on the initial load of a LOCAL
	// session, if the provider transcript is gone but we hold a mirror, copy
	// it back to the provider's path so the read below (and a later native
	// --resume) finds it. No-op/cheap when the provider file still exists.
	// Mirrors have no account/host identity and cannot restore Grok's
	// multi-file native state. Scoped reads must never rewrite another pool.
	if (
		agentId !== 'grok' &&
		!sshConfig &&
		options?.ownerAgentId === undefined &&
		configDir === undefined &&
		!options?.offset
	) {
		await restoreStarredTranscript({ agentId, projectPath, sessionId });
	}

	const read = await storage.readSessionMessages(
		readProjectPath,
		sessionId,
		options?.ownerAgentId === undefined
			? // Forward only the read window and the validated account selection;
				// a renderer never supplies native ingestion options of its own.
				options && {
					offset: options.offset,
					limit: options.limit,
					includeNativeRecords: options.includeNativeRecords,
					configDir: options.configDir,
				}
			: {
					offset: options.offset,
					limit: options.limit,
					includeNativeRecords: options.includeNativeRecords,
					configDir,
					...(observed ? { nativeSessionBinding: structuredClone(observed.binding) } : {}),
				},
		sshConfig
	);
	// Stripped here, before the result crosses IPC: the adapters still build
	// `toolUse`, but a text-only caller never receives it.
	const result = options?.omitToolUse ? withoutToolUse(read) : read;
	if (observed) {
		assertCurrentSelection();
		const rechecked = await observeGrokHistoryScope(scope, requestedCwd, sessionId);
		assertCurrentSelection();
		if (canonicalJson(rechecked) !== canonicalJson(observed)) {
			throw new Error('History account, host or cwd changed during the read.');
		}
		if (result.nativeSessionBinding?.state === 'bound') {
			if (canonicalJson(result.nativeSessionBinding) !== canonicalJson(observed.binding)) {
				throw new Error('The native transcript does not match the observed history scope.');
			}
		} else {
			// A requested scope is not evidence of the source the adapter read.
			return {
				...result,
				nativeSessionBinding: { version: 1, state: 'unknown', reason: 'unobserved' },
			};
		}
	}
	// An SSH agent's pre-move conversations stay on this disk. Same scope rule as
	// the starred restore above: an owner- or account-scoped read never falls back.
	if (
		sshConfig &&
		result.total === 0 &&
		agentId !== 'grok' &&
		options?.ownerAgentId === undefined &&
		configDir === undefined
	) {
		const local = await readLocalTranscriptFallback(
			storage,
			agentId,
			projectPath,
			sessionId,
			options && {
				offset: options.offset,
				limit: options.limit,
				includeNativeRecords: options.includeNativeRecords,
			}
		);
		// A second read, so it gets the same text-only treatment as the first.
		if (local) return options?.omitToolUse ? withoutToolUse(local) : local;
	}
	logger.info(
		`Read ${result.messages.length} messages for session ${sessionId} (agent: ${agentId})${sshRemoteId ? ' (remote via SSH)' : ''}`,
		LOG_CONTEXT
	);
	return agentId === 'grok'
		? {
				...result,
				nativeSessionBinding: observed?.binding ?? {
					version: 1,
					state: 'unknown',
					reason: 'legacy',
				},
			}
		: result;
}

/**
 * Register all agent sessions IPC handlers.
 */
export function registerAgentSessionsHandlers(deps?: AgentSessionsHandlerDependencies): void {
	const getMainWindow = deps?.getMainWindow;
	const safeSend = createSafeSend(getMainWindow ?? (() => null));

	// ============ List Sessions ============

	ipcMain.handle(
		'agentSessions:list',
		withIpcErrorLogging(
			handlerOpts('list'),
			async (
				agentId: string,
				projectPath: string,
				sshRemoteId?: string,
				ownerAgentId?: string
			): Promise<AgentSessionInfo[]> => {
				const storage = getSessionStorage(agentId);
				if (!storage) {
					logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
					return [];
				}

				const { sshConfig, configDir } = resolveHistoryScope(agentId, sshRemoteId, ownerAgentId);
				const sessions = await storage.listSessions(
					projectPath,
					sshConfig,
					...(ownerAgentId === undefined ? [] : [configDir])
				);
				logger.info(
					`Listed ${sessions.length} sessions for agent ${agentId} at ${projectPath}${sshRemoteId ? ' (remote via SSH)' : ''}`,
					LOG_CONTEXT
				);
				return sessions;
			}
		)
	);

	// ============ List Sessions Paginated ============

	ipcMain.handle(
		'agentSessions:listPaginated',
		withIpcErrorLogging(
			handlerOpts('listPaginated'),
			async (
				agentId: string,
				projectPath: string,
				options?: { cursor?: string; limit?: number; ownerAgentId?: string },
				sshRemoteId?: string
			): Promise<PaginatedSessionsResult> => {
				const storage = getSessionStorage(agentId);
				if (!storage) {
					logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
					return { sessions: [], hasMore: false, totalCount: 0, nextCursor: null };
				}

				const { sshConfig, configDir } = resolveHistoryScope(
					agentId,
					sshRemoteId,
					options?.ownerAgentId
				);

				// List the pool of the account this agent actually runs under: its
				// provider only resumes sessions from that config dir.
				const listOptions: SessionListOptions = {
					cursor: options?.cursor,
					limit: options?.limit,
					configDir,
				};
				const result = await storage.listSessionsPaginated(projectPath, listOptions, sshConfig);
				logger.info(
					`Listed paginated sessions for agent ${agentId}: ${result.sessions.length} of ${result.totalCount}${sshRemoteId ? ' (remote via SSH)' : ''}`,
					LOG_CONTEXT
				);
				return result;
			}
		)
	);

	// ============ Read Session Messages ============

	ipcMain.handle(
		'agentSessions:read',
		withIpcErrorLogging(
			handlerOpts('read'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				options?: SessionReadOptions & { ownerAgentId?: string },
				sshRemoteId?: string
			): Promise<SessionMessagesResult> =>
				readOwnedAgentSessionMessages(agentId, projectPath, sessionId, options, sshRemoteId)
		)
	);

	// ============ Subagents ============

	// The session's owner selects the account and the SSH host, as for `read`.
	ipcMain.handle(
		'agentSessions:listSubagents',
		withIpcErrorLogging(
			handlerOpts('listSubagents'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				ownerAgentId: string
			): Promise<SubagentRecord[]> => {
				const storage = getSessionStorage(agentId);
				if (!storage?.listSubagents) return [];
				const { sshConfig, configDir } = resolveHistoryScope(agentId, undefined, ownerAgentId);
				return storage.listSubagents(projectPath, sessionId, sshConfig, configDir);
			}
		)
	);

	ipcMain.handle(
		'agentSessions:readSubagent',
		withIpcErrorLogging(
			handlerOpts('readSubagent'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				toolCallId: string,
				ownerAgentId: string
			): Promise<SubagentDetail | null> => {
				const storage = getSessionStorage(agentId);
				if (!storage?.readSubagent) return null;
				const { sshConfig, configDir } = resolveHistoryScope(agentId, undefined, ownerAgentId);
				return storage.readSubagent(projectPath, sessionId, toolCallId, sshConfig, configDir);
			}
		)
	);

	// ============ Search Sessions ============

	ipcMain.handle(
		'agentSessions:search',
		withIpcErrorLogging(
			handlerOpts('search'),
			async (
				agentId: string,
				projectPath: string,
				query: string,
				searchMode: SessionSearchMode,
				sshRemoteId?: string,
				ownerAgentId?: string
			): Promise<SessionSearchResult[]> => {
				const storage = getSessionStorage(agentId);
				if (!storage) {
					logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
					return [];
				}

				const { sshConfig, configDir } = resolveHistoryScope(agentId, sshRemoteId, ownerAgentId);
				const results = await storage.searchSessions(
					projectPath,
					query,
					searchMode,
					sshConfig,
					...(ownerAgentId === undefined ? [] : [configDir])
				);
				logger.info(
					`Found ${results.length} matching sessions for query "${query}" (agent: ${agentId})${sshRemoteId ? ' (remote via SSH)' : ''}`,
					LOG_CONTEXT
				);
				return results;
			}
		)
	);

	// ============ Get Session Path ============

	ipcMain.handle(
		'agentSessions:getPath',
		withIpcErrorLogging(
			handlerOpts('getPath'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				sshRemoteId?: string,
				ownerAgentId?: string
			): Promise<string | null> => {
				const storage = getSessionStorage(agentId);
				if (!storage) {
					logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
					return null;
				}

				const { sshConfig, configDir } = resolveHistoryScope(agentId, sshRemoteId, ownerAgentId);
				return sshRemoteId === undefined && ownerAgentId === undefined
					? storage.getSessionPath(projectPath, sessionId)
					: storage.getSessionPath(projectPath, sessionId, sshConfig, configDir);
			}
		)
	);

	// ============ Delete Message Pair ============

	ipcMain.handle(
		'agentSessions:deleteMessagePair',
		withIpcErrorLogging(
			handlerOpts('deleteMessagePair'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				userMessageUuid: string,
				fallbackContent?: string,
				sshRemoteId?: string,
				ownerAgentId?: string
			): Promise<DeleteMessagePairResult> => {
				if (agentId === 'grok') {
					// This legacy mutation request has no account/host ownership or
					// native generation receipt. Never infer either from a native ID,
					// cwd or fallback text, or substitute a partial JSONL rewrite.
					return {
						success: false,
						error:
							'Grok history deletion and editing are not supported in Maestro: this request has no account/host ownership, and native mutations have no verified transport. History is unchanged.',
					};
				}
				const storage = getSessionStorage(agentId);
				if (!storage) {
					logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
					return { success: false, error: `No session storage available for agent: ${agentId}` };
				}

				// An owned delete edits the transcript the agent itself resumes: its own
				// account directory (CODEX_HOME, CLAUDE_CONFIG_DIR) and its SSH target,
				// resolved exactly as an owned history read resolves them.
				if (ownerAgentId !== undefined) {
					const { sshConfig, configDir } = resolveHistoryScope(agentId, sshRemoteId, ownerAgentId);
					return storage.deleteMessagePair(
						projectPath,
						sessionId,
						userMessageUuid,
						fallbackContent,
						sshConfig,
						configDir
					);
				}

				// A remote agent's transcript lives on the remote. When its remote cannot
				// be resolved, refuse rather than edit a local file of the same name.
				const sshConfig = sshRemoteId ? getSshRemoteById(sshRemoteId) : undefined;
				if (sshRemoteId && !sshConfig) {
					return { success: false, error: `SSH remote not found or disabled: ${sshRemoteId}` };
				}

				return storage.deleteMessagePair(
					projectPath,
					sessionId,
					userMessageUuid,
					fallbackContent,
					sshConfig
				);
			}
		)
	);

	// ============ Check Storage Availability ============

	ipcMain.handle(
		'agentSessions:hasStorage',
		withIpcErrorLogging(handlerOpts('hasStorage'), async (agentId: string): Promise<boolean> => {
			return hasSessionStorage(agentId);
		})
	);

	// ============ Get Available Storages ============

	ipcMain.handle(
		'agentSessions:getAvailableStorages',
		withIpcErrorLogging(handlerOpts('getAvailableStorages'), async (): Promise<string[]> => {
			const storages = getAllSessionStorages();
			return storages.map((s) => s.agentId);
		})
	);

	// ============ Get All Named Sessions ============

	ipcMain.handle(
		'agentSessions:getAllNamedSessions',
		withIpcErrorLogging(
			handlerOpts('getAllNamedSessions'),
			async (): Promise<
				Array<{
					agentId: string;
					agentSessionId: string;
					projectPath: string;
					sessionName: string;
					starred?: boolean;
					lastActivityAt?: number;
				}>
			> => {
				// Aggregate named sessions from all providers that support it
				const allNamedSessions: Array<{
					agentId: string;
					agentSessionId: string;
					projectPath: string;
					sessionName: string;
					starred?: boolean;
					lastActivityAt?: number;
				}> = [];

				const storages = getAllSessionStorages();
				for (const storage of storages) {
					if (
						'getAllNamedSessions' in storage &&
						typeof storage.getAllNamedSessions === 'function'
					) {
						try {
							const sessions = await storage.getAllNamedSessions();
							allNamedSessions.push(
								...sessions.map(
									(session: {
										agentSessionId: string;
										projectPath: string;
										sessionName: string;
										starred?: boolean;
										lastActivityAt?: number;
									}) => ({
										agentId: storage.agentId,
										...session,
									})
								)
							);
						} catch (error) {
							// Walks every provider's transcript tree, so an unreadable one
							// lands here on every call. That is environmental, not a bug -
							// warn locally and keep aggregating the providers that do work.
							if (!isExpectedSessionReadError(error)) {
								void captureException(error);
							}
							logger.warn(
								`Failed to get named sessions from ${storage.agentId}: ${error}`,
								LOG_CONTEXT
							);
						}
					}
				}

				// Also check the generic origins store for named sessions not found
				// in provider-specific stores (e.g., sessions named via the generic API)
				if (originsStore) {
					const seenIds = new Set(
						allNamedSessions.map((s) => `${s.agentId}:${s.projectPath}:${s.agentSessionId}`)
					);
					const genericOrigins = originsStore.get('origins', {});
					for (const [agentId, projectEntries] of Object.entries(genericOrigins)) {
						// Legacy labels have no account/host ownership. They cannot
						// identify a Grok conversation, even if a local file exists.
						if (agentId === 'grok') continue;
						if (!projectEntries || typeof projectEntries !== 'object') continue;
						for (const [projectPath, sessions] of Object.entries(
							projectEntries as Record<
								string,
								Record<
									string,
									{
										origin?: string;
										sessionName?: string;
										starred?: boolean;
									}
								>
							>
						)) {
							if (!sessions || typeof sessions !== 'object') continue;
							for (const [sessionId, info] of Object.entries(sessions)) {
								if (!info?.sessionName) continue;
								const key = `${agentId}:${projectPath}:${sessionId}`;
								if (seenIds.has(key)) continue;

								// Validate file exists via the storage provider
								const storage = getSessionStorage(agentId);
								if (storage) {
									try {
										const sessionPath = storage.getSessionPath(projectPath, sessionId);
										if (sessionPath) {
											await fs.stat(sessionPath);
											allNamedSessions.push({
												agentId,
												agentSessionId: sessionId,
												projectPath,
												sessionName: info.sessionName,
												starred: info.starred,
											});
										}
									} catch {
										// File doesn't exist, skip stale entry
									}
								}
							}
						}
					}
				}

				// Fallback: pull names from history entries for sessions whose names were
				// auto-set at synopsis time but never persisted to an origins store. This
				// covers historical entries written before the synopsis-time persist call
				// landed. We attribute each entry to the storage that actually contains
				// the underlying session file; if no storage owns it, the entry is stale
				// and skipped.
				try {
					const historyManager = getHistoryManager();
					const seenIdsAfterOrigins = new Set(
						allNamedSessions.map((s) => `${s.projectPath}:${s.agentSessionId}`)
					);
					const seenAcrossAgents = new Set<string>();
					const storages = getAllSessionStorages();
					const historyEntries = (await historyManager.getAllEntriesPaginated()).entries;
					for (const entry of historyEntries) {
						if (
							entry.nativeSessionBinding?.state === 'bound' &&
							entry.nativeSessionBinding.provider === 'grok'
						)
							continue;
						if (!entry.sessionName || !entry.agentSessionId || !entry.projectPath) continue;
						const projectKey = `${entry.projectPath}:${entry.agentSessionId}`;
						if (seenIdsAfterOrigins.has(projectKey) || seenAcrossAgents.has(projectKey)) continue;
						for (const storage of storages) {
							// This fallback guesses ownership from default-account paths;
							// it must not relabel Grok across accounts or SSH hosts.
							if (storage.agentId === 'grok') continue;
							const sessionPath = storage.getSessionPath(entry.projectPath, entry.agentSessionId);
							if (!sessionPath) continue;
							try {
								const stats = await fs.stat(sessionPath);
								allNamedSessions.push({
									agentId: storage.agentId,
									agentSessionId: entry.agentSessionId,
									projectPath: entry.projectPath,
									sessionName: entry.sessionName,
									lastActivityAt: stats.mtime.getTime(),
								});
								seenAcrossAgents.add(projectKey);
								break;
							} catch {
								// Not in this storage, try next
							}
						}
					}
				} catch (error) {
					void captureException(error);
					logger.warn(`Failed to merge history-derived named sessions: ${error}`, LOG_CONTEXT);
				}

				// Merge in starred sessions whose provider transcript has aged out but
				// which we still hold a mirror for. Without this they'd be dropped by the
				// fs.stat gates above and vanish from the Starred list; the mirror lets
				// the row survive (and rehydrate on click). Keyed by projectPath:sessionId
				// to match the dedupe used above.
				try {
					const seenFinal = new Set(
						allNamedSessions.map((s) => `${s.projectPath}:${s.agentSessionId}`)
					);
					for (const entry of await listMirroredStarredSessions()) {
						if (entry.agentId === 'grok') continue;
						const key = `${entry.projectPath}:${entry.sessionId}`;
						if (seenFinal.has(key)) continue;
						seenFinal.add(key);
						allNamedSessions.push({
							agentId: entry.agentId,
							agentSessionId: entry.sessionId,
							projectPath: entry.projectPath,
							sessionName: entry.sessionName ?? entry.sessionId,
							starred: true,
							lastActivityAt: entry.mirroredAtMs,
						});
					}
				} catch (error) {
					void captureException(error);
					logger.warn(`Failed to merge mirrored starred sessions: ${error}`, LOG_CONTEXT);
				}

				logger.info(
					`Found ${allNamedSessions.length} named sessions across all providers`,
					LOG_CONTEXT
				);
				return allNamedSessions;
			}
		)
	);

	// ============ Session Origins (Generic - for non-Claude agents) ============
	// These handlers manage session metadata like names and starred status for all agents

	const originsStore = deps?.agentSessionOriginsStore;

	ipcMain.handle(
		'agentSessions:getOrigins',
		withIpcErrorLogging(
			handlerOpts('getOrigins'),
			async (
				agentId: string,
				projectPath: string
			): Promise<
				Record<
					string,
					{ origin?: 'user' | 'auto' | 'relay'; sessionName?: string; starred?: boolean }
				>
			> => {
				if (!originsStore) {
					logger.warn('Origins store not available for getOrigins', LOG_CONTEXT);
					return {};
				}
				const allOrigins = originsStore.get('origins', {});
				const agentOrigins = allOrigins[agentId] || {};
				const result = agentOrigins[projectPath] || {};
				if (agentId === 'grok') {
					// Names in this legacy index cannot be assigned to a selected
					// account/host. Leave stored data and unrelated metadata intact.
					return Object.fromEntries(
						Object.entries(result).map(([id, info]) => {
							const metadata = { ...info };
							delete metadata.sessionName;
							return [id, metadata];
						})
					);
				}
				logger.info(
					`getOrigins(${agentId}, ${projectPath}): found ${Object.keys(result).length} entries`,
					LOG_CONTEXT
				);
				return result;
			}
		)
	);

	type GenericSessionOriginEntry = {
		origin?: 'user' | 'auto' | 'relay';
		sessionName?: string;
		starred?: boolean;
		pinnedMessages?: ReturnType<typeof normalizeMessagePins>;
	};

	const updateGenericSessionOrigin = <K extends 'sessionName' | 'starred' | 'pinnedMessages'>(
		agentId: string,
		projectPath: string,
		sessionId: string,
		field: K,
		value: GenericSessionOriginEntry[K] | null | undefined,
		options?: { warnContext?: string; skipIfMissingOnClear?: boolean }
	): GenericSessionOriginEntry | undefined => {
		if (!originsStore) {
			logger.warn(
				options?.warnContext
					? `Origins store not available for ${options.warnContext}`
					: 'Origins store not available',
				LOG_CONTEXT
			);
			return undefined;
		}
		const allOrigins = originsStore.get('origins', {});
		const projectOrigins: Record<string, GenericSessionOriginEntry> = {
			...(allOrigins[agentId]?.[projectPath] ?? {}),
		};
		const existing = projectOrigins[sessionId];
		const isSet = value !== null && value !== undefined && value !== false && value !== '';

		if (isSet) {
			projectOrigins[sessionId] = { ...existing, [field]: value };
		} else if (existing) {
			const next = { ...existing };
			delete next[field];
			if (next.origin || next.sessionName || next.starred || next.pinnedMessages?.length) {
				projectOrigins[sessionId] = next;
			} else {
				delete projectOrigins[sessionId];
			}
		} else if (options?.skipIfMissingOnClear) {
			return undefined;
		}

		allOrigins[agentId] = { ...allOrigins[agentId], [projectPath]: projectOrigins };
		originsStore.set('origins', allOrigins);
		return projectOrigins[sessionId];
	};

	ipcMain.handle(
		'agentSessions:setSessionName',
		withIpcErrorLogging(
			handlerOpts('setSessionName'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				sessionName: string | null
			): Promise<void> => {
				if (agentId === 'grok') {
					// This API changes a Maestro label, not a provider title. Its
					// provider/project/native-ID key lacks Grok account/host scope.
					// Native rename also needs the provider's title lock/index updates;
					// never replace that transaction with a summary.json write.
					throw new Error(
						'Grok history rename is unsupported in Maestro: this request has no account/host ownership, and native title changes have no verified transport. Rename the Maestro tab for a local label, or change the native title in Grok CLI and refresh history.'
					);
				}
				updateGenericSessionOrigin(
					agentId,
					projectPath,
					sessionId,
					'sessionName',
					sessionName || undefined
				);
				if (originsStore) {
					logger.info(`Set session name for ${agentId}/${sessionId}: ${sessionName}`, LOG_CONTEXT);
				}
			}
		)
	);

	ipcMain.handle(
		'agentSessions:setSessionStarred',
		withIpcErrorLogging(
			handlerOpts('setSessionStarred'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				starred: boolean
			): Promise<void> => {
				const updated = updateGenericSessionOrigin(
					agentId,
					projectPath,
					sessionId,
					'starred',
					starred ? true : undefined
				);
				if (!originsStore) return;
				logger.info(`Set session starred for ${agentId}/${sessionId}: ${starred}`, LOG_CONTEXT);

				// Keep Maestro's own transcript mirror in sync with the star: snapshot
				// on star so the conversation survives provider-side deletion, drop the
				// mirror on unstar so it ages out naturally again. Fire-and-forget - the
				// star toggle must not block on disk I/O.
				if (starred) {
					void snapshotStarredTranscript({
						agentId,
						projectPath,
						sessionId,
						sessionName: updated?.sessionName,
					});
				} else {
					void releaseTranscriptMirror({ agentId, sessionId });
				}
			}
		)
	);

	// ============ Message pins (any provider) ============
	// The tab owns its pins; this mirrors them onto the provider session's origin
	// record so a conversation reopened from History or the sessions browser gets
	// them back. Routed by provider because Claude Code and Codex keep their
	// records in the Claude store, which is where loadResumableSession reads them.

	const claudeOriginsStore = deps?.claudeSessionOriginsStore;

	ipcMain.handle(
		'agentSessions:setSessionPins',
		withIpcErrorLogging(
			handlerOpts('setSessionPins'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				pins: unknown
			): Promise<void> => {
				const normalized = normalizeMessagePins(pins);
				const pinnedMessages = normalized.length > 0 ? normalized : undefined;

				if (sessionOriginStoreFor(agentId) === 'claude') {
					if (!claudeOriginsStore) {
						logger.warn('Claude origins store not available for setSessionPins', LOG_CONTEXT);
						return;
					}
					setClaudeSessionOrigin(claudeOriginsStore, projectPath, sessionId, { pinnedMessages });
					return;
				}

				updateGenericSessionOrigin(
					agentId,
					projectPath,
					sessionId,
					'pinnedMessages',
					pinnedMessages,
					{
						warnContext: 'setSessionPins',
						skipIfMissingOnClear: true,
					}
				);
			}
		)
	);

	// ============ Snapshot Transcript (mirror on tab close / snooze) ============

	ipcMain.handle(
		'agentSessions:snapshotStarredTranscript',
		withIpcErrorLogging(
			handlerOpts('snapshotStarredTranscript'),
			async (
				agentId: string,
				projectPath: string,
				sessionId: string,
				sessionName?: string,
				reason?: MirrorRetainReason
			): Promise<void> => {
				await snapshotStarredTranscript({ agentId, projectPath, sessionId, sessionName, reason });
			}
		)
	);

	// ============ Release Snoozed Transcript (mirror on wake / dismiss) ============

	ipcMain.handle(
		'agentSessions:releaseSnoozedTranscript',
		withIpcErrorLogging(
			handlerOpts('releaseSnoozedTranscript'),
			async (agentId: string, projectPath: string, sessionId: string): Promise<void> => {
				await releaseSnoozedTranscriptMirror({ agentId, projectPath, sessionId });
			}
		)
	);

	// ============ Get Global Stats (All Providers) ============

	// Lifetime totals live in one service (`src/main/stats/lifetime-usage/`), shared
	// with the Usage Dashboard header and `maestro-cli stats-lifetime`. It runs one
	// scan at a time and streams progressive results here.
	setLifetimeUsageUpdateSink((stats) => safeSend('agentSessions:globalStatsUpdate', stats));
	startLifetimeUsageObservation();

	ipcMain.handle(
		'agentSessions:getGlobalStats',
		withIpcErrorLogging(
			handlerOpts('getGlobalStats'),
			(): Promise<GlobalAgentStats> => getLifetimeUsage()
		)
	);
}
