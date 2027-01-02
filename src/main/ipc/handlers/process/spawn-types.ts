import type { AdditionalDirectory } from '../../../../shared/types';
import type { CodexTransport } from '../../../../shared/codexTransport';
import type { NativeSessionLaunch } from '../../../process-manager/types';
import type { GrokSpawnSelectionFingerprint } from '../../../../shared/grokSpawnSelection';
import type { GrokAcpNativeCommandIntent } from '../../../../shared/maestro-lib/grok/acp-turn';

import type { HarnessControlMode } from '../../../../shared/maestro-lib/providers/native-control';
/**
 * IPC payload for `process:spawn`.
 * Supports agent-specific argument builders for batch mode, JSON output,
 * resume, read-only mode, and YOLO mode.
 */
export interface SpawnProcessConfig {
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
	images?: string[]; // Base64 data URLs for images
	// Stdin prompt delivery modes
	sendPromptViaStdin?: boolean; // If true, send prompt via stdin as JSON (for stream-json compatible agents)
	sendPromptViaStdinRaw?: boolean; // If true, send prompt via stdin as raw text (for OpenCode, Codex, etc.)
	// Agent-specific spawn options (used to build args via agent config)
	agentSessionId?: string; // For session resume
	/** Caller correlation only; does not supply a native ID, scope or admission. */
	nativeSessionRequestId?: NativeSessionLaunch['nativeSessionRequestId'];
	/** Ephemeral enqueue configuration check, never a native binding or admission.
	 *  Omitted for unguarded turns; null means guarded but evidence unavailable.
	 *  A guarded request must refuse missing/stale evidence before preparation. */
	expectedGrokSpawnSelection?: GrokSpawnSelectionFingerprint | null;
	/** One ACP-advertised native Grok command the person picked (the command intent),
	 *  riding this same request: there is no second queue. It authorizes nothing;
	 *  `prompt` must be its exact text, the turn must resume its native session on
	 *  its tab, and the newly admitted process must advertise the same entry before
	 *  submission. A request carrying it is refused, never run as an ordinary prompt,
	 *  when any of that cannot hold. Grok only. */
	grokNativeCommand?: GrokAcpNativeCommandIntent;
	readOnlyMode?: boolean; // For read-only/plan mode
	sketchRestricted?: boolean; // A Sketch Book restricted turn: read-only with the provider's sketch recipe (restricted-posture.ts)
	modelId?: string; // For model selection
	yoloMode?: boolean; // For YOLO/full-access mode (bypasses confirmations)
	permissionMode?: 'full' | 'standard' | 'readonly'; // 3-way permission mode (overrides readOnlyMode/yoloMode)
	// Per-session overrides (take precedence over agent-level config)
	sessionCustomPath?: string; // Session-specific custom path
	sessionCustomArgs?: string; // Session-specific custom args
	sessionCustomEnvVars?: Record<string, string>; // Session-specific env vars
	sessionCustomModel?: string; // Session-specific model selection
	sessionCustomEffort?: string; // Session-specific effort/reasoning level
	sessionCyberAccessProgram?: string; // Codex Cyber access program (Daybreak); unset is Off
	sessionCustomContextWindow?: number; // Session-specific context window size
	// The model source THIS turn launches on in place of the agent's stored one:
	// a tier's target, resolved by the renderer for an Auto Run task
	// (`turnRunOnTarget`). Data, validated by the model source path. Absent means the
	// agent's own target, which the handler reads from the store.
	runOnOverride?: unknown;
	// Session's Additional Directories. Providers that declare
	// `supportsAdditionalDirectories` turn these into native grant flags
	// (e.g. --add-dir); every agent also gets them via the system prompt.
	sessionAdditionalDirectories?: AdditionalDirectory[];
	// Per-session SSH remote config (takes precedence over agent-level SSH config)
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	// Batch Mode (Claude Code only). When true and a maestro-p binary resolves,
	// the spawner picks between maestro-p (Time Limits / Max plan) and
	// claude --print (API Limits) based on the latest usage snapshot.
	enableMaestroP?: boolean;
	// Refines the Adaptive opt-in: 'interactive' always drives the maestro-p
	// TUI, 'dynamic' (default) auto-switches to API when over the usage
	// limit. Authoritative value is read from the persisted session; this is
	// only a fallback for callers that pass it inline.
	maestroPMode?: 'interactive' | 'dynamic';
	// Optional override for the maestro-p binary path. When unset/empty, the
	// spawner falls back to the bundled maestro-p script.
	maestroPPath?: string;
	// Codex transport ('app-server' default, 'exec' opt-out). Like maestroPMode,
	// the authoritative value is read from the persisted session; this is only
	// a fallback for callers that pass it inline.
	codexTransport?: CodexTransport;
	// Native protocol control mode. Persisted per agent; absent means current.
	harnessControlMode?: HarnessControlMode;
	// maestro-p idle cap (`--max-wait`) for a TUI turn. Unset keeps maestro-p's
	// 300s default. Auto Run raises it to its own inactivity budget, or a long
	// silent tool call (a test suite) is killed long before Auto Run would.
	maestroPMaxWaitSeconds?: number;
	// System prompt delivery (separate from user message for token efficiency)
	appendSystemPrompt?: string; // System prompt to pass via --append-system-prompt or embed in prompt
	// Stats tracking options
	querySource?: 'user' | 'auto'; // Whether this query is user-initiated or from Auto Run
	tabId?: string; // Tab ID for multi-tab tracking
	// The consult chain this spawn runs IN, already at its own depth, when the
	// turn descends from another agent's delegation (`maestro-cli dispatch`).
	// Data: the handler narrows it with `parseConsultChain`. Absent means the
	// spawn is the root of a user message, and the handler mints the chain.
	consultChain?: unknown;
	// The turn asks a refused message again: which Refusal models were asked so far.
	// Data: the handler narrows it with `parseRefusalChain`.
	refusalChain?: unknown;
	// The turn is a Federation hosted agent's: its message arrived over the client protocol. The
	// handler stamps `MAESTRO_HOSTED_TURN` (`hostedTurnEnv()`), as `maestro-cli host` does.
	hostedTurn?: boolean;
	/** The execution-queue item this turn runs, when it runs a queued message. Lets a
	 *  dispatch callback tell its own turn from the others queued on the same tab. */
	queueItemId?: string;
	// The Auto Run this spawn is a task of (MAESTRO_CALLER_AUTORUN_ID), so a
	// `maestro-cli dispatch` it runs reports its result back to the run.
	autoRunId?: string;
}
