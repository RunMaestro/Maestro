import type { BrowserWindow } from 'electron';
import Store from 'electron-store';
import { logger } from '../../../utils/logger';
import { isWebContentsAvailable } from '../../../utils/safe-send';
import { REGEX_AI_SUFFIX } from '../../../constants';
import type { SessionInteractiveUpdate } from '../../../agents/claude-interactive-replay';
import { findOwningSessionRecord, type ClaudeSpawnContext } from './resolve-claude-spawn-context';
import type { SpawnProcessConfig } from './spawn-types';
import type { SteeringUnavailableReason } from '../../../../shared/chatSteering';

const LOG_CONTEXT = '[ProcessManager]';

type PersistedAgentRecord = Record<string, unknown> & {
	id?: string;
	claudeInteractive?: Partial<SessionInteractiveUpdate>;
};

/** The part of the sessions store this writes through, whatever else it holds. */
interface AgentRecordStore {
	get(key: 'sessions', defaultValue: never[]): unknown[];
	set(key: 'sessions', value: unknown[]): void;
}

/**
 * Write `claudeInteractive` onto the persisted agent that owns a process.
 *
 * Takes the PROCESS id (`{agentId}-ai-{tabId}`, `{agentId}-batch-{ts}`), never
 * matched as is: agent records are keyed by the bare agent id. Shared by the
 * spawn's own write-back and the quota replay's limit fallback. A no-op when no
 * agent owns the process or the state is already current.
 */
export function writeClaudeInteractiveState(
	sessionsStore: AgentRecordStore,
	processSessionId: string,
	state: SessionInteractiveUpdate
): void {
	const sessions = sessionsStore.get('sessions', []) as PersistedAgentRecord[];
	const owner = findOwningSessionRecord(
		sessions,
		processSessionId,
		processSessionId.replace(REGEX_AI_SUFFIX, '')
	);
	if (!owner) return;

	const current = owner.claudeInteractive;
	if (
		current?.mode === state.mode &&
		current?.modeReason === state.modeReason &&
		current?.lastUsageSnapshotKey === state.lastUsageSnapshotKey &&
		current?.steeringUnavailable === state.steeringUnavailable
	) {
		return;
	}
	sessionsStore.set(
		'sessions',
		sessions.map((s) => (s === owner ? { ...s, claudeInteractive: state } : s))
	);
}

/**
 * Persist the resolved Claude headless-mode state back to the session record
 * and notify the renderer.
 */
export function persistClaudeInteractiveMode(
	config: SpawnProcessConfig,
	claudeContext: ClaudeSpawnContext,
	deps: {
		sessionsStore: Store<{ sessions: unknown[] }>;
		safeSend?: (channel: string, ...args: unknown[]) => void;
		getMainWindow: () => BrowserWindow | null;
	}
): void {
	const {
		isClaudeCode,
		claudeResolvedMode,
		claudeResolvedReason,
		resolvedConfigDirKey,
		remoteMaestroPCanSteer,
	} = claudeContext;
	// A TUI turn on an SSH remote whose maestro-p predates the steering relay has no
	// steering channel. Recorded with the mode so the Steer controls say why before
	// anyone clicks; any other spawn clears it.
	const steeringUnavailable: SteeringUnavailableReason | undefined =
		claudeResolvedMode === 'interactive' && remoteMaestroPCanSteer === false
			? 'maestro-p-outdated'
			: undefined;

	// Persist the resolved Claude headless-mode state back to the session
	// record and notify the renderer. Fires when:
	//   - Adaptive Mode's auto-resolver ran (toggle on), OR
	//   - The user wired `Path` directly at maestro-p (resolved-interactive
	//     without the toggle), OR
	//   - We need to clear stale `mode === 'interactive'` from a prior
	//     turn (both `resolvedConfigDirKey` above branches resolve it,
	//     gate on `!== undefined`).
	// When none of those apply we leave `claudeInteractive` alone - the
	// popover hides itself anyway when `enableMaestroP` is false.
	if (!isClaudeCode || resolvedConfigDirKey === undefined) return;

	try {
		writeClaudeInteractiveState(deps.sessionsStore, config.sessionId, {
			mode: claudeResolvedMode,
			modeReason: claudeResolvedReason,
			lastUsageSnapshotKey: resolvedConfigDirKey,
			...(steeringUnavailable ? { steeringUnavailable } : {}),
		});
	} catch (err) {
		logger.warn('Failed to persist resolved Claude mode', LOG_CONTEXT, {
			sessionId: config.sessionId,
			error: err instanceof Error ? err.message : String(err),
		});
	}

	// Mirror to the renderer so the popover updates without a refetch.
	const claudeModePayload = {
		mode: claudeResolvedMode,
		reason: claudeResolvedReason,
		configDirKey: resolvedConfigDirKey,
		...(steeringUnavailable ? { steeringUnavailable } : {}),
	};
	if (deps.safeSend) {
		deps.safeSend('process:claude-mode-resolved', config.sessionId, claudeModePayload);
	} else {
		const mainWindow = deps.getMainWindow();
		if (isWebContentsAvailable(mainWindow)) {
			mainWindow.webContents.send(
				'process:claude-mode-resolved',
				config.sessionId,
				claudeModePayload
			);
		}
	}
}
