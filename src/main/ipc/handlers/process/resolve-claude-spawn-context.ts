import * as path from 'path';
import {
	providerOverridesFor,
	type ProviderSwitchAgent,
} from '../../../../shared/maestro-lib/agents/providerSwap';
import Store from 'electron-store';
import type { AgentConfig } from '../../../agents/definitions';
import { resolveClaudeSpawnMode } from '../../../agents/resolveClaudeSpawnMode';
import {
	mergeClaudeSpawnEnvLayers,
	type ClaudeSpawnEnvLayers,
} from '../../../agents/claudeSpawnCore';
import { ensureRemoteMaestroPProbed } from '../../../agents/probeRemoteMaestroP';
import { getRemoteMaestroPCanSteer } from '../../../agents/remoteMaestroPCache';
import { getClaudeTokenMode } from '../../../../shared/claudeTokenMode';
import { runOnHarnessMode } from '../../../../shared/local-models/run-on';
import { encodeClaudeProjectPath } from '../../../../shared/pathUtils';
import { resolveConfigDirKey } from '../../../stores/claudeUsageStore';
import { REGEX_AI_SUFFIX } from '../../../constants';
import {
	getSshRemoteConfig,
	createSshRemoteStoreAdapter,
} from '../../../utils/ssh-remote-resolver';
import { restoreTranscriptMirrorTo } from '../../../storage/starred-transcript-mirror';
import { captureException } from '../../../utils/sentry';
import { MaestroSettings } from '../persistence';
import { sanitizeClaudeTranscriptBeforeApiResume } from './claude-transcript-sanitize';
import type { SpawnProcessConfig } from './spawn-types';

/** Resolved Claude token-source state for a desktop spawn turn. */
export interface ClaudeSpawnContext {
	isClaudeCode: boolean;
	isSshEnabled: boolean;
	baseSessionId: string;
	claudeResolvedMode: 'interactive' | 'api';
	claudeResolvedReason: 'auto' | 'limit';
	resolvedMaestroPBinPath: string | null;
	resolvedConfigDirKey: string | undefined;
	claudeDecisionRealBinPath: string | undefined;
	claudeResolvedRemote: boolean;
	/**
	 * For a TUI turn on an SSH remote: whether that remote's maestro-p serves the
	 * steering relay (`undefined` when no probe has said, and for every other
	 * turn). The SSH spawn opens a remote steering channel only on `true`, and the
	 * `claudeInteractive` write-back names `false` so the Steer controls say why.
	 */
	remoteMaestroPCanSteer?: boolean;
}

type PersistedSessionRecord = {
	id?: string;
	toolType?: import('../../../../shared/types').ToolType;
	providerOverrides?: ProviderSwitchAgent['providerOverrides'];
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	claudeInteractive?: {
		mode?: 'interactive' | 'api';
		modeReason?: 'auto' | 'limit';
	};
};

/**
 * Find the persisted agent record a spawn belongs to: an exact match on
 * `baseSessionId` first, then the LONGEST record id that prefixes the process
 * id followed by `-` (agent ids are UUIDs, so a prefix match cannot land on a
 * neighbour). Returns undefined for spawns no agent owns (tab naming, wizard
 * generation), which then rely on the inline token fields.
 */
export function findOwningSessionRecord<T extends { id?: string }>(
	sessions: T[],
	processSessionId: string,
	baseSessionId: string
): T | undefined {
	const exact = sessions.find((s) => s?.id === baseSessionId);
	if (exact) return exact;
	let owner: T | undefined;
	for (const s of sessions) {
		const id = s?.id;
		if (!id || !processSessionId.startsWith(`${id}-`)) continue;
		if (!owner?.id || id.length > owner.id.length) owner = s;
	}
	return owner;
}

/**
 * Resolve Claude Code token source (maestro-p TUI vs `claude --print`) and
 * sanitize API-resume transcripts when needed.
 */
export async function resolveClaudeSpawnContext(
	config: SpawnProcessConfig,
	agent: AgentConfig | null,
	deps: {
		sessionsStore: Store<{ sessions: unknown[] }>;
		settingsStore: Store<MaestroSettings>;
		/**
		 * Every user-editable env layer the spawned process receives. The
		 * Claude config-dir lookups here (spawn-mode resolution and the
		 * API-resume sanitizer) must see the same env the child will, or the
		 * key names a directory claude never writes to.
		 */
		envLayers: ClaudeSpawnEnvLayers;
		/**
		 * The agent's stored model source, as data. One that names a source
		 * keeps the turn on `claude --print` (`runOnHarnessMode`).
		 */
		runOn?: unknown;
		/**
		 * Keep this turn on `claude --print` whatever the token mode says. A
		 * Sketch Book restricted turn sets it: its posture is a command line
		 * the maestro-p TUI would not pass through unchanged.
		 */
		forceApiMode?: boolean;
	}
): Promise<ClaudeSpawnContext> {
	const isClaudeCode =
		agent?.id === 'claude-code' && !!agent?.interactiveCommand && !!agent?.interactiveModeArgs;
	const isSshEnabled = !!config.sessionSshRemoteConfig?.enabled;
	// Desktop turns spawn with a COMPOUND session id (`{agentId}-ai-{tabId}`,
	// built in agentStore.processQueuedItem), but persisted session records are
	// keyed by the bare agent id. Strip the `-ai-…` suffix so both the token-mode
	// lookup and the `claudeInteractive` write-back below match the right record.
	// Without this every desktop claude-code turn missed the persisted record,
	// fell through to the inline `config.enableMaestroP` (which the desktop caller
	// never sends), and silently resolved to `api` (`claude --print`) even when the
	// agent was set to TUI/Dynamic. Background surfaces (tab naming, synopsis, group
	// chat, Cue) pass their token-mode fields inline, so they were unaffected. The
	// renderer mirror (`process:claude-mode-resolved`) already strips this suffix on
	// its side, so it still receives `config.sessionId` unchanged.
	const baseSessionId = config.sessionId.replace(REGEX_AI_SUFFIX, '');

	let claudeResolvedMode: 'interactive' | 'api' = 'api';
	let claudeResolvedReason: 'auto' | 'limit' = 'auto';
	let resolvedMaestroPBinPath: string | null = null;
	let resolvedConfigDirKey: string | undefined;
	// The real claude binary maestro-p should drive, as decided by the
	// resolver. Consumed by the interactive command swap below.
	let claudeDecisionRealBinPath: string | undefined;
	// Interactive resolved for an SSH remote spawn: maestro-p runs on the
	// remote host (not a local script). Realized in the SSH block below.
	let claudeResolvedRemote = false;
	let remoteMaestroPCanSteer: boolean | undefined;

	// Resolve the Claude token source (maestro-p TUI vs `claude --print`)
	// through the shared resolver. Token-mode fields are read from the
	// persisted session record (authoritative) with the spawn payload as
	// a fallback, so every desktop spawn surface that reaches this handler
	// (main turn, Auto Run, background synopsis) honors the per-agent
	// selection. The resolver folds in the former three branches:
	// dynamic/interactive selection, the direct-maestro-p-Path power-user
	// case, and stale `claudeInteractive` cleanup.
	if (isClaudeCode) {
		// The persisted agent this spawn runs on behalf of. Stripping `-ai-` is not
		// enough: Auto Run and goal iterations spawn as `{agentId}-batch-{ts}`, the Cue
		// assistant as `{agentId}-cue-assist-{ts}`, and none of those send the token
		// fields inline, so they all missed the record and ran `claude --print` on an
		// agent set to TUI. Matching the record whose id prefixes the process id
		// covers every `{agentId}-*` shape, including ones added later.
		const owner = findOwningSessionRecord(
			deps.sessionsStore.get('sessions', []) as PersistedSessionRecord[],
			config.sessionId,
			baseSessionId
		);
		const persistedSession =
			owner?.toolType && owner.toolType !== 'claude-code'
				? {
						id: owner.id,
						...providerOverridesFor(
							owner as PersistedSessionRecord & ProviderSwitchAgent,
							'claude-code'
						),
					}
				: owner;

		// Over SSH, warm the remote maestro-p probe BEFORE resolving so the
		// resolver's TUI->API backstop fires on the very first spawn - the
		// readiness probe / config modal that would otherwise warm the cache
		// may never have run (app just launched, agent sent to directly).
		// Without this an unconfigured/interactive SSH agent resolves to the
		// remote TUI on a cold cache and exits 127 when maestro-p is absent.
		let remoteMaestroPAvailable: boolean | undefined;
		let probedRemoteId: string | undefined;
		if (isSshEnabled) {
			const sshRemote = getSshRemoteConfig(createSshRemoteStoreAdapter(deps.settingsStore), {
				sessionSshConfig: config.sessionSshRemoteConfig,
			}).config;
			if (sshRemote) {
				remoteMaestroPAvailable = await ensureRemoteMaestroPProbed(sshRemote);
				probedRemoteId = sshRemote.id;
			}
		}

		const chosenTokenMode = runOnHarnessMode(
			deps.runOn,
			getClaudeTokenMode(
				{
					enableMaestroP: persistedSession?.enableMaestroP ?? config.enableMaestroP,
					// Fall back to the inline config when the persisted lookup misses
					// (e.g. background synopsis spawns under a synthetic sessionId that
					// won't match any persisted session, so they forward the token-mode
					// fields explicitly on the spawn payload).
					maestroPMode: persistedSession?.maestroPMode ?? config.maestroPMode,
				},
				// Remote agents default to the TUI when the user hasn't chosen,
				// unless the remote has no maestro-p to run it (then API).
				{ sshEnabled: isSshEnabled, sshMaestroPAvailable: remoteMaestroPAvailable }
			),
			'api'
		);
		const tokenMode = deps.forceApiMode ? 'api' : chosenTokenMode;

		const decision = resolveClaudeSpawnMode({
			agent,
			tokenMode,
			sshEnabled: isSshEnabled,
			// Lets the resolver fall a remote TUI spawn back to API when the
			// remote has no maestro-p on its PATH (avoids exit 127).
			sshRemoteId: config.sessionSshRemoteConfig?.remoteId ?? undefined,
			command: config.command,
			sessionCustomPath: config.sessionCustomPath,
			sessionCustomEnvVars: config.sessionCustomEnvVars,
			globalShellEnvVars: deps.envLayers.globalShellEnvVars,
			agentCustomEnvVars: deps.envLayers.agentCustomEnvVars,
			maestroPPath: persistedSession?.maestroPPath ?? config.maestroPPath,
			persisted: persistedSession?.claudeInteractive,
			now: new Date(),
		});

		claudeResolvedMode = decision.mode;
		claudeResolvedReason = decision.reason;
		resolvedMaestroPBinPath = decision.maestroPBinPath;
		resolvedConfigDirKey = decision.configDirKey;
		claudeDecisionRealBinPath = decision.claudeRealBinPath;
		claudeResolvedRemote = !!decision.remote;
		// Read after the probe above refreshed the cache, for the remote it probed.
		if (claudeResolvedRemote && claudeResolvedMode === 'interactive') {
			remoteMaestroPCanSteer = getRemoteMaestroPCanSteer(probedRemoteId);
		}
	}

	const localResumeId = isClaudeCode && !isSshEnabled ? config.agentSessionId : undefined;
	// `resolvedConfigDirKey` is unset when no TUI state was involved (Batch Mode
	// off, no maestro-p Path, no stale interactive state), so compute it here to
	// locate the transcript on disk.
	const resumeConfigDirKey = localResumeId
		? (resolvedConfigDirKey ?? resolveConfigDirKey(mergeClaudeSpawnEnvLayers(deps.envLayers)))
		: undefined;

	// Claude deletes old transcripts, and `--resume` on a deleted one fails with
	// "No conversation found", which drops the tab's session id. A starred or
	// snoozed conversation has a Maestro copy, so put it back first.
	if (localResumeId && resumeConfigDirKey) {
		await restoreTranscriptMirrorTo({
			agentId: 'claude-code',
			sessionId: localResumeId,
			dest: path.join(
				resumeConfigDirKey,
				'projects',
				encodeClaudeProjectPath(config.cwd),
				`${localResumeId}.jsonl`
			),
		}).catch((error) =>
			// Best effort: the resume still runs, and Claude reports what it finds.
			captureException(error, {
				extra: { context: 'restoreBeforeClaudeResume', agentSessionId: localResumeId },
			})
		);
	}

	// Resuming a Claude Code conversation under the API token source? Strip
	// any subscription-account thinking shells first. The sanitizer is
	// narrowly scoped to empty-thinking blocks (maestro-p's signature-only
	// shells); validly-signed API thinking blocks always carry non-empty
	// reasoning text and are preserved, so this is safe to run on any
	// transcript - including pure-API sessions that never touched
	// Adaptive Mode.
	if (claudeResolvedMode === 'api' && localResumeId && resumeConfigDirKey) {
		await sanitizeClaudeTranscriptBeforeApiResume({
			configDirKey: resumeConfigDirKey,
			cwd: config.cwd,
			agentSessionId: localResumeId,
			sessionId: config.sessionId,
		});
	}

	return {
		isClaudeCode,
		isSshEnabled,
		baseSessionId,
		claudeResolvedMode,
		claudeResolvedReason,
		resolvedMaestroPBinPath,
		resolvedConfigDirKey,
		claudeDecisionRealBinPath,
		claudeResolvedRemote,
		...(remoteMaestroPCanSteer === undefined ? {} : { remoteMaestroPCanSteer }),
	};
}
