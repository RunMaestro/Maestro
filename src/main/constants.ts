/**
 * Main process constants
 *
 * Centralized constants used across the main process for Claude session parsing,
 * API pricing, demo mode detection, and pre-compiled regex patterns.
 */

import path from 'path';
import * as os from 'node:os';
import { DEFAULT_MODEL_PRICING } from '../shared/modelPricing';

// ============================================================================
// Pre-compiled Regex Patterns (Performance Optimization)
// ============================================================================
// These patterns are used in hot paths (process data handlers) that fire hundreds
// of times per second. Pre-compiling them avoids repeated regex compilation overhead.

// Group chat session ID patterns live in the library next to the parsers that use them
// (`src/shared/maestro-lib/groupchat/session-ids.ts`); re-exported so every import of
// this module keeps resolving.
export {
	REGEX_MODERATOR_SESSION,
	REGEX_MODERATOR_SESSION_TIMESTAMP,
	REGEX_PARTICIPANT_UUID,
	REGEX_PARTICIPANT_TIMESTAMP,
	REGEX_PARTICIPANT_FALLBACK,
} from '../shared/maestro-lib/groupchat/session-ids';

// Web broadcast session ID patterns
// Tab IDs may contain dashes (e.g., UUIDs), so we match everything after the -ai- delimiter
// The optional -fp-{timestamp} suffix is stripped (forced parallel execution uses unique session IDs)
export const REGEX_AI_SUFFIX = /-ai-.+$/;
export const REGEX_AI_TAB_ID = /-ai-(.+?)(?:-fp-\d+)?$/;

// Auto Run session ID patterns (batch and synopsis operations)
// Format: {sessionId}-batch-{timestamp} or {sessionId}-synopsis-{timestamp}
export const REGEX_BATCH_SESSION = /-batch-\d+$/;
export const REGEX_SYNOPSIS_SESSION = /-synopsis-\d+$/;

// The short turn that names a new tab. Format: tab-naming-{uuid}
export const TAB_NAMING_SESSION_PREFIX = 'tab-naming-';

// ============================================================================
// Buffer Size Limits
// ============================================================================

/**
 * Maximum buffer size for group chat output (10MB).
 * Prevents memory exhaustion from extremely large outputs.
 * Larger than process-manager's 100KB because group chat conversations can be lengthy.
 */
export const MAX_GROUP_CHAT_BUFFER_SIZE = 10 * 1024 * 1024; // 10MB

// ============================================================================
// Debug Logging (Performance Optimization)
// ============================================================================
// Debug logs in hot paths (data handlers) are disabled in production to avoid
// performance overhead from string interpolation and console I/O on every data chunk.
const DEBUG_GROUP_CHAT =
	process.env.NODE_ENV === 'development' || process.env.DEBUG_GROUP_CHAT === '1';

/** Log debug message only in development mode. Avoids overhead in production. */
export function debugLog(prefix: string, message: string, ...args: unknown[]): void {
	if (DEBUG_GROUP_CHAT) {
		console.log(`[${prefix}] ${message}`, ...args);
	}
}

/**
 * Demo mode flag - enables isolated data directory for fresh demos
 * Activated via --demo CLI flag or MAESTRO_DEMO_DIR environment variable
 */
export const DEMO_MODE = process.argv.includes('--demo') || !!process.env.MAESTRO_DEMO_DIR;

/**
 * Demo data directory path (only meaningful when DEMO_MODE is true)
 */
export const DEMO_DATA_PATH =
	process.env.MAESTRO_DEMO_DIR || path.join(os.tmpdir(), 'maestro-demo');

/**
 * Env var that makes a demo instance show its windows without activating the
 * app, so a scripted demo (screenshots, live parity passes) never takes the
 * keyboard from the person at the machine. Ignored outside DEMO_MODE.
 */
export const DEMO_SHOW_INACTIVE_ENV = 'MAESTRO_DEMO_SHOW_INACTIVE';

export function resolveDemoShowInactive(
	env: NodeJS.ProcessEnv = process.env,
	demoMode: boolean = DEMO_MODE
): boolean {
	return demoMode && env[DEMO_SHOW_INACTIVE_ENV] === '1';
}

/** Read once at startup: whether windows show inactive (see DEMO_SHOW_INACTIVE_ENV). */
export const DEMO_SHOW_INACTIVE = resolveDemoShowInactive();

/**
 * Directory of the stores every build on this machine shares (provider configs
 * and detected capabilities), so a development build reuses the binary paths
 * and env vars already set up in the installed app.
 *
 * A demo profile is the exception. It is a sealed, throwaway directory, and
 * through the shared path a demo instance both read the user's real provider
 * config and wrote back into it: a custom binary path set while testing in a
 * demo became the binary the installed app spawned.
 */
export function resolveSharedDataPath(
	userDataPath: string,
	demo: { enabled: boolean; path: string } = { enabled: DEMO_MODE, path: DEMO_DATA_PATH }
): string {
	return demo.enabled ? demo.path : userDataPath;
}

/**
 * Token divisor for converting to millions (used in cost calculations)
 */
export const TOKENS_PER_MILLION = 1_000_000;

/**
 * Limits for parsing Claude Code session JSONL files
 * These limits optimize scanning by avoiding full file reads for metadata extraction
 */
export const CLAUDE_SESSION_PARSE_LIMITS = {
	/** Max lines to scan from start of file to find first user message */
	FIRST_MESSAGE_SCAN_LINES: 20,
	/** Max lines to scan from end of file to find last timestamp */
	LAST_TIMESTAMP_SCAN_LINES: 10,
	/** Max lines to scan for oldest timestamp in stats calculation */
	OLDEST_TIMESTAMP_SCAN_LINES: 5,
	/** Max characters for first message preview */
	FIRST_MESSAGE_PREVIEW_LENGTH: 200,
} as const;

/**
 * Default Claude API pricing (per million tokens), flat Sonnet-tier fallback.
 *
 * @deprecated Per-model pricing now lives in `src/shared/modelPricing.ts`. This
 * re-export is the unknown-model default; prefer `resolveModelPricing(modelId)`
 * or `calculateModelCost(tokens, modelId)` for accurate per-model cost.
 */
export const CLAUDE_PRICING = DEFAULT_MODEL_PRICING;
