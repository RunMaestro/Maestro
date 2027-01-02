/**
 * Shared process spawn configuration contracts across renderer, preload, and main.
 */

import type { AdditionalDirectory } from './types';
import type { CodexTransport } from './codexTransport';
import type { ConsultChain } from './consultBudget';
import type { RunOnTarget } from './local-models/run-on';
import type { CodexCyberAccessProgram } from './codexCyberAccess';
import type { GrokSpawnSelectionFingerprint } from './grokSpawnSelection';
import type { GrokAcpNativeCommandIntent } from './maestro-lib/grok/acp-turn';
import type { HarnessControlMode } from './maestro-lib/providers/native-control';

/** Per-session SSH remote override passed across IPC boundaries. */
export interface SessionSshRemoteConfig {
	enabled: boolean;
	remoteId: string | null;
	workingDirOverride?: string;
	syncHistory?: boolean;
}

/**
 * Core process spawn fields shared by both the renderer/preload IPC contract
 * (`IpcProcessConfig`) and the main-process `ProcessManager` `ProcessConfig`.
 */
export interface BaseProcessConfig {
	/** Submitted native transcript row; a missing boundary disables full-turn observation. */
	transcriptBoundaryId?: string;
	sessionId: string;
	pianolaDispatchId?: string;
	/** Owning desktop queue consumer only; host releases and claims within this spawn request. */
	pianolaQueueItemId?: string;
	pianolaQueueStepId?: string;
	toolType: string;
	cwd: string;
	command: string;
	args: string[];
	prompt?: string;
	shell?: string;
	images?: string[];
	/** For session resume (uses agent's resumeArgs builder). */
	agentSessionId?: string;
	/** One ACP-advertised native Grok command intent. */
	grokNativeCommand?: GrokAcpNativeCommandIntent;
	modelId?: string;
	/** Three-way permission mode (overrides readOnlyMode/yoloMode). */
	permissionMode?: 'full' | 'standard' | 'readonly';
	/** Optional provider-native protocol mode for this turn. */
	harnessControlMode?: HarnessControlMode;
	/** Session's Additional Directories. */
	sessionAdditionalDirectories?: AdditionalDirectory[];
	/** System prompt to pass via --append-system-prompt or embed in prompt. */
	appendSystemPrompt?: string;
	/** If true, send prompt via stdin as JSON (for stream-json compatible agents). */
	sendPromptViaStdin?: boolean;
	/** If true, send prompt via stdin as raw text (for agents without stream-json). */
	sendPromptViaStdinRaw?: boolean;
	/** Who asked for this turn: a human ('user') or Auto Run ('auto'). */
	querySource?: 'user' | 'auto';
	/** The execution-queue item this turn runs, when it runs a queued message. Lets a
	 *  dispatch callback tell its own turn from the others queued on the same tab. */
	queueItemId?: string;
	/** Tab ID for multi-tab tracking. */
	tabId?: string;
	/** Codex transport fallback when the session has not yet flushed to disk. */
	codexTransport?: CodexTransport;
}

/**
 * Renderer/preload IPC process spawn configuration accepted by `window.maestro.process.spawn`.
 */
export interface IpcProcessConfig extends BaseProcessConfig {
	/** Ephemeral enqueue configuration check, never a native binding or admission. */
	expectedGrokSpawnSelection?: GrokSpawnSelectionFingerprint | null;
	readOnlyMode?: boolean;
	/** A Sketch Book restricted turn: read-only with the provider's sketch recipe (restricted-posture.ts). */
	sketchRestricted?: boolean;
	yoloMode?: boolean;
	// Per-session overrides (take precedence over agent-level config)
	sessionCustomPath?: string;
	sessionCustomArgs?: string;
	sessionCustomEnvVars?: Record<string, string>;
	sessionCustomModel?: string;
	sessionCustomEffort?: string;
	/** Codex Cyber access program (Daybreak); appended as --cyber-access-program. */
	sessionCyberAccessProgram?: CodexCyberAccessProgram;
	sessionCustomContextWindow?: number;
	// The model source this turn launches on in place of the agent's stored
	// one: a tier's target, set only by a spawn that resolved a tier.
	runOnOverride?: RunOnTarget;
	// The consult chain this turn runs IN, already at its own depth, when
	// another agent's delegation started it (`maestro-cli dispatch`). The spawn
	// handler states it in the agent's environment so what the agent asks and
	// delegates spends that chain's budget (shared/consultBudget.ts). Absent on
	// every other turn: the handler then decides whether the turn roots a chain.
	consultChain?: ConsultChain;
	// A Federation hosted agent's turn: its message arrived over the client protocol, so the
	// spawn handler stamps `MAESTRO_HOSTED_TURN` (`hostedTurnEnv()`).
	hostedTurn?: boolean;
	// Per-session SSH remote config (takes precedence over agent-level SSH config)
	sessionSshRemoteConfig?: SessionSshRemoteConfig;
	/** The Auto Run this spawn is a task of (MAESTRO_CALLER_AUTORUN_ID). */
	autoRunId?: string;
	// Claude token-source selection overrides (used by spawns with synthetic sessionIds)
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	/** maestro-p idle cap (`--max-wait`) for a TUI turn. */
	maestroPMaxWaitSeconds?: number;
}
