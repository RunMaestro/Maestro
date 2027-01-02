/**
 * Agent Error Patterns
 *
 * This module defines regex patterns for detecting errors in agent output.
 * Each agent has its own set of patterns matching its specific error messages.
 * It is THE bank: main parses streaming agent output through it, and the wizard
 * classifies a finished agent run through it. A second bank drifts - the wizard
 * used to carry its own hand-written auth regexes that had already fallen behind
 * the ones here, so it told users to run a login command for a provider that was
 * never claude-code.
 *
 * It lives in `shared/` and stays free of Node builtins for that reason: the
 * renderer bundle has no `fs`/`os` polyfill, so a single main-process import
 * would make it throw on load there. Main wraps it in
 * `src/main/parsers/error-patterns.ts`, which installs the log sink below.
 *
 * Usage:
 * ```typescript
 * import { getErrorPatterns, matchErrorPattern } from '../../shared/agentErrorPatterns';
 *
 * const patterns = getErrorPatterns('claude-code');
 * const errorType = matchErrorPattern(patterns, line);
 * if (errorType) {
 *   // Handle error
 * }
 * ```
 */

import type { AgentErrorType, ToolType } from './types';
import { isValidAgentId } from './agentIds';

/**
 * Where this module's diagnostics go, when anything is listening.
 *
 * The bank is shared, so it cannot import either process's logger. Main installs
 * a sink on import (see the wrapper), which keeps every existing log line
 * exactly where it was; the renderer installs nothing and the calls are no-ops.
 */
export type ErrorPatternLogSink = (
	level: 'warn' | 'debug' | 'info',
	message: string,
	data?: Record<string, unknown>
) => void;

let logSink: ErrorPatternLogSink | null = null;

/** Route this module's diagnostics somewhere. Pass `null` to silence them. */
export function setErrorPatternLogSink(sink: ErrorPatternLogSink | null): void {
	logSink = sink;
}

function log(
	level: 'warn' | 'debug' | 'info',
	message: string,
	data?: Record<string, unknown>
): void {
	logSink?.(level, message, data);
}

/**
 * Error pattern definition with regex and user-friendly message
 */
export interface ErrorPattern {
	/** Regex to match against agent output */
	pattern: RegExp;
	/**
	 * User-friendly error message to display.
	 * Can be a string or a function that receives the regex match array
	 * to dynamically construct the message from captured groups.
	 */
	message: string | ((match: RegExpMatchArray) => string);
	/** Whether this error is recoverable */
	recoverable: boolean;
}

/**
 * Error patterns organized by error type for an agent
 */
export type AgentErrorPatterns = {
	[K in AgentErrorType]?: ErrorPattern[];
};

/**
 * Claude Code's own plan-limit notice, as it appears in the `result` field of a
 * `stream-json` result event when a turn is refused for quota:
 *
 *   "You've hit your session limit - resets 11:40am (America/Chicago)"
 *   "You've hit your weekly limit - resets Monday at 9am (America/Chicago)"
 *   "Claude AI usage limit reached|1755500000"   (legacy epoch form)
 *
 * ANCHORED at the start and length-capped on purpose. A result body is ordinary
 * assistant prose, and Maestro's own agents discuss usage limits constantly, so
 * anything looser turns a normal answer into a phantom failure.
 *
 * The limit KINDS are enumerated rather than wildcarded, and the list is the same
 * one `LIMIT_REGEX` in `src/maestro-p/tui-driver.ts` uses. A wildcard matched
 * "You've hit your disk limit" and would hand an ordinary answer to the retry
 * scheduler as a quota outage; the two matchers reading the same banner must not
 * disagree about what counts as one.
 */
const CLAUDE_LIMIT_NOTICE_RE =
	/^\s*(?:you\s*(?:'|’)?\s*ve\s+hit\s+your\s+(?:session|weekly|5[\s-]?hour|opus|usage)\s+limit\b|claude\s+ai\s+usage\s+limit\s+reached\b)/i;

/** Longest a standalone limit notice can plausibly be. */
const CLAUDE_LIMIT_NOTICE_MAX_LENGTH = 300;

/**
 * True when `text` is Claude Code's standalone plan-limit notice rather than an
 * assistant reply that merely mentions limits. See {@link CLAUDE_LIMIT_NOTICE_RE}.
 */
export function isClaudeLimitNotice(text: string): boolean {
	if (typeof text !== 'string') return false;
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > CLAUDE_LIMIT_NOTICE_MAX_LENGTH) return false;
	return CLAUDE_LIMIT_NOTICE_RE.test(trimmed);
}

// ============================================================================
// Claude Code Error Patterns
// ============================================================================

// An auth message states WHAT failed and stops there. The remedy belongs to
// whichever surface shows it, because only that surface knows the credential:
// telling an ANTHROPIC_AUTH_TOKEN agent to run a login command sends the user
// somewhere that cannot help, and `claude login` is not even a real command (the
// CLI's flow is the `/login` slash command). Maestro signs the user in from the
// ReauthModal, so no message here should name a terminal command.
const CLAUDE_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /invalid api key/i,
			message: 'Your API key is invalid. Please re-authenticate.',
			recoverable: true,
		},
		{
			pattern: /authentication failed/i,
			message: 'Authentication failed. Please log in again.',
			recoverable: true,
		},
		{
			pattern: /authentication_failed/i,
			message: 'Authentication failed. Sign in again to continue.',
			recoverable: true,
		},
		{
			pattern: /authentication_error/i,
			message: 'Authentication error. Sign in again to continue.',
			recoverable: true,
		},
		{
			// OAuth token expiration - matches Claude's structured error response
			pattern: /oauth token has expired/i,
			message: 'OAuth token has expired. Sign in again to continue.',
			recoverable: true,
		},
		{
			pattern: /please run.*claude login/i,
			message: 'The session expired and the provider asked for a new login.',
			recoverable: true,
		},
		{
			// Matches Claude's "/login" command suggestion in error messages
			pattern: /please run.*\/login/i,
			message: 'The session expired and the provider asked for a new login.',
			recoverable: true,
		},
		{
			pattern: /unauthorized/i,
			message: 'Unauthorized access. Please check your credentials.',
			recoverable: true,
		},
		{
			// API 401 error from Claude
			pattern: /api error:\s*401/i,
			message: 'Authentication failed (401). Sign in again to continue.',
			recoverable: true,
		},
		{
			pattern: /api key.*expired/i,
			message: 'Your API key has expired. Please renew your credentials.',
			recoverable: true,
		},
		{
			pattern: /not authenticated/i,
			message: 'Not authenticated. Please log in.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			// Match "prompt is too long: 206491 tokens > 200000 maximum"
			// Captures the actual vs maximum token counts for display
			pattern: /prompt.*too\s+long:\s*(\d+)\s*tokens?\s*>\s*(\d+)\s*maximum/i,
			message: (match: RegExpMatchArray) => {
				const actual = parseInt(match[1], 10).toLocaleString('en-US');
				const max = parseInt(match[2], 10).toLocaleString('en-US');
				return `Prompt is too long: ${actual} tokens exceeds the ${max} token limit. Start a new session.`;
			},
			recoverable: true,
		},
		{
			// Fallback for "prompt too long" without token details
			pattern: /prompt.*too\s+long/i,
			message: 'Prompt is too long. Try a shorter message or start a new session.',
			recoverable: true,
		},
		{
			pattern: /context.*too long/i,
			message: 'The conversation has exceeded the context limit. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /maximum.*tokens/i,
			message: 'Maximum token limit reached. Start a new session to continue.',
			recoverable: true,
		},
		{
			pattern: /context window/i,
			message: 'Context window exceeded. Please start a new session.',
			recoverable: true,
		},
		{
			pattern: /input.*too large/i,
			message: 'Input is too large for the context window.',
			recoverable: true,
		},
		{
			pattern: /token limit/i,
			message: 'Token limit reached. Consider starting a fresh conversation.',
			recoverable: true,
		},
	],

	rate_limited: [
		{
			pattern: /rate limit/i,
			message: 'Rate limit exceeded. Please wait a moment before trying again.',
			recoverable: true,
		},
		{
			pattern: /too many requests/i,
			message: 'Too many requests. Please wait before sending more messages.',
			recoverable: true,
		},
		{
			pattern: /overloaded/i,
			message: 'The service is currently overloaded. Please try again later.',
			recoverable: true,
		},
		{
			// HTTP 529 - Service overloaded. Word boundary prevents false positives from ports/versions
			pattern: /\b529\b/,
			message: 'Service temporarily overloaded. Please wait and try again.',
			recoverable: true,
		},
		{
			pattern: /quota exceeded/i,
			message: 'Your API quota has been exceeded. Resume when quota resets.',
			recoverable: true,
		},
		{
			// Matches: "usage limit" or "hit your limit"
			pattern: /usage.?limit|hit your.*limit/i,
			message: 'Usage limit reached. Check your plan for available quota.',
			recoverable: true,
		},
	],

	network_error: [
		{
			pattern: /connection\s*(failed|refused|error|reset|closed)/i,
			message: 'Connection failed. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Network error. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /request\s+timed?\s*out|timed?\s*out\s+waiting/i,
			message: 'Request timed out. Please try again.',
			recoverable: true,
		},
		{
			pattern: /network\s+(error|failure|unavailable)/i,
			message: 'Network error occurred. Please check your connection.',
			recoverable: true,
		},
		{
			pattern: /socket hang up/i,
			message: 'Connection was interrupted. Please try again.',
			recoverable: true,
		},
	],

	permission_denied: [
		{
			pattern: /permission denied/i,
			message: 'Permission denied. The agent cannot access the requested resource.',
			recoverable: false,
		},
		{
			pattern: /\bnot allowed\b/i,
			message: 'This operation is not allowed.',
			recoverable: false,
		},
		{
			pattern: /access denied/i,
			message: 'Access denied to the requested resource.',
			recoverable: false,
		},
		{
			pattern: /\b403\b.*forbidden|\bforbidden\b.*\b403\b/i,
			message: 'Forbidden. You may need additional permissions.',
			recoverable: false,
		},
	],

	agent_crashed: [
		{
			pattern: /\b(fatal|unexpected|internal|unhandled)\s+error\b/i,
			message: 'An unexpected error occurred in the agent.',
			recoverable: true,
		},
	],

	session_not_found: [
		{
			pattern: /no conversation found with session id/i,
			message: 'Session not found. The session may have been deleted.',
			recoverable: true,
		},
		{
			pattern: /session.*not found/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /invalid.*session.*id/i,
			message: 'Invalid session ID. Starting fresh conversation.',
			recoverable: true,
		},
	],
};

// ============================================================================
// OpenCode Error Patterns
// ============================================================================

const OPENCODE_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /invalid.*key/i,
			message: 'Invalid API key. Please check your configuration.',
			recoverable: true,
		},
		{
			pattern: /authentication/i,
			message: 'Authentication required. Please configure your credentials.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			pattern: /context.*exceeded/i,
			message: 'Context limit exceeded. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /max.*length/i,
			message: 'Maximum input length exceeded.',
			recoverable: true,
		},
		{
			pattern: /prompt.*too\s+long/i,
			message: 'Maximum input length exceeded.',
			recoverable: true,
		},
		{
			pattern: /tokens?\s*>\s*\d+\s*maximum/i,
			message: 'Maximum token limit exceeded.',
			recoverable: true,
		},
	],

	// Plan-quota wording comes first, same reasoning as CODEX_ERROR_PATTERNS:
	// a spent plan window is not a transient throttle. OpenCode Go reports
	// "Go usage limit exceeded"; without these it parsed as `unknown`, so the
	// retry paths ignored it and group chat grooming reported it to Sentry as
	// a Maestro fault (MAESTRO-17W).
	rate_limited: [
		{
			pattern: /usage.?limit|hit your.*limit/i,
			message: 'Usage limit reached. Please wait or check your plan quota.',
			recoverable: true,
		},
		{
			pattern: /quota.*exceeded/i,
			message: 'Your API quota has been exceeded. Resume when quota resets.',
			recoverable: true,
		},
		{
			pattern: /rate.*limit/i,
			message: 'Rate limit exceeded. Please wait.',
			recoverable: true,
		},
		{
			pattern: /too.*fast/i,
			message: 'Too many requests. Please slow down.',
			recoverable: true,
		},
	],

	network_error: [
		{
			// More specific patterns to avoid false positives from normal output
			pattern: /connection\s*(failed|refused|error|reset|closed|timed?\s*out)/i,
			message: 'Connection error. Check your network.',
			recoverable: true,
		},
		{
			pattern: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Network error. Check your connection.',
			recoverable: true,
		},
		{
			pattern: /request\s+timed?\s*out|timed?\s*out\s+waiting/i,
			message: 'Request timed out.',
			recoverable: true,
		},
		{
			pattern: /network\s+(error|failure|unavailable)/i,
			message: 'Network error occurred. Please check your connection.',
			recoverable: true,
		},
	],

	agent_crashed: [
		{
			// More specific patterns to avoid matching normal "error" strings in output
			pattern: /\b(fatal|unexpected|internal|unhandled)\s+error\b/i,
			message: 'An error occurred in the agent.',
			recoverable: true,
		},
		{
			pattern: /\berror:\s+(?!.*(?:no such file|not found))/i,
			message: 'An error occurred.',
			recoverable: true,
		},
		{
			pattern: /\bpanic\b/i,
			message: 'The agent encountered a critical error.',
			recoverable: true,
		},
	],

	session_not_found: [
		{
			// Verified: opencode-ai v1.18.15, run locally against a nonexistent
			// session ID. `opencode run "hi" --session ses_<bad-id>` exits 1 with
			// stderr "Error: Session not found" (bare). `opencode export
			// ses_<bad-id>` exits 1 with stderr "Error: Session not found:
			// ses_<bad-id>" (ID appended after a colon). Anchored to this literal
			// phrase so unrelated lines that merely mention both words don't
			// trigger a discard-and-respawn.
			//
			// Note: opencode itself surfaces this exact string for causes other
			// than a truly deleted session (OPENCODE_SERVER_PASSWORD auth
			// mismatches, corrupted session JSON) - Maestro can't distinguish
			// those from a real deletion once opencode has collapsed them into
			// the same message.
			pattern: /\bsession not found\b/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /invalid.*session/i,
			message: 'Invalid session. Starting fresh conversation.',
			recoverable: true,
		},
		{
			// Google/Gemini answers with a bare 400 INVALID_ARGUMENT when the
			// replayed conversation is malformed - most often a tool call left
			// without its matching result after a turn was aborted mid-stream.
			// OpenCode replays its whole stored session on every prompt, so once
			// that lands in session storage the provider rejects every later
			// prompt identically and the session is unusable (issue #307).
			// Classify as session_not_found: the stored provider session is dead,
			// and retrying it can never succeed - only a fresh session can.
			pattern: /\brequest contains an invalid argument\b/i,
			message:
				'The provider rejected this conversation (400 INVALID_ARGUMENT). The stored session history is unusable - start a new session to continue.',
			recoverable: true,
		},
	],
};

// ============================================================================
// Codex Error Patterns
// ============================================================================

const CODEX_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /invalid.*api.*key/i,
			message: 'Invalid API key. Please check your OpenAI credentials.',
			recoverable: true,
		},
		{
			pattern: /authentication.*failed/i,
			message: 'Authentication failed. Please verify your API key.',
			recoverable: true,
		},
		{
			// ChatGPT sign-in whose refresh token died. Codex says "log out and sign
			// in again"; an API key has nothing to do with it.
			pattern: /refresh token (?:has )?expired|could not be refreshed/i,
			message: 'Codex sign-in expired. Run `codex login` again on the machine this agent runs on.',
			recoverable: true,
		},
		{
			// The request went out with no credentials at all: Codex is signed out
			// (or the sign-in was cleared) on the machine that ran the turn. These
			// precede the bare /unauthorized/ so the message names the real fix.
			pattern: /missing bearer or basic authentication|workspace routing discovery unauthorized/i,
			message: 'Codex is not signed in on the machine this agent runs on. Run `codex login` there.',
			recoverable: true,
		},
		{
			pattern: /unauthorized/i,
			message: 'Unauthorized access. Please check your API key.',
			recoverable: true,
		},
		{
			// 403 from OpenAI means the key is valid but not permitted here (model
			// not enabled for the org, unsupported region). Retrying cannot fix it,
			// so it must not fall into the network_error bank's "please retry".
			//
			// A Daybreak or Cyber access program refusal is also a 403 ("The
			// requested Cyber access program is not authorized for this model"),
			// but it is a MODEL choice, not a credential problem: filing it here
			// sends the user to sign in again, and every Codex login revokes the
			// other Codex clients' tokens. It falls through to agent_crashed.
			pattern: /^(?![\s\S]*(?:daybreak|cyber access program))[\s\S]*?(?:\b403\b|forbidden)/i,
			message:
				'Access denied (HTTP 403). The key is valid but not permitted for this model, organization, or region.',
			recoverable: true,
		},
		{
			pattern: /api.*key.*expired/i,
			message: 'Your API key has expired. Please renew your credentials.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			pattern: /context.*length/i,
			message: 'Context length exceeded. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /maximum.*tokens/i,
			message: 'Maximum token limit reached. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /token.*limit/i,
			message: 'Token limit reached. Consider starting a fresh conversation.',
			recoverable: true,
		},
	],

	// ORDER IS LOAD-BEARING: first match wins, and the chosen `message` is what
	// the retry scheduler reads to pick a strategy. The two PLAN-QUOTA patterns
	// therefore come first. Codex says things like "429 ... you've hit your usage
	// limit", which matched `rate.*limit` (or `\b429\b`) and was rewritten to
	// "Rate limited. Please wait and try again." - wording that reads as a
	// transient throttle, so a multi-hour quota outage was retried on the 30s
	// availability backoff instead of the slow exhaustion poll.
	//
	// Getting this wrong is asymmetric: calling a quota outage a throttle hammers
	// the provider for hours, while calling a throttle a quota outage just waits
	// longer than it needed to. When a line carries both signals, quota wins.
	rate_limited: [
		{
			// Matches: "Your workspace is out of credits. Add credits to continue."
			// Codex's wording once a plan window AND the workspace's credit fallback
			// are both spent. Without this it fell through to type `unknown`, which
			// every path that asks "is this a limit?" by type ignores - only the
			// retry scheduler's own text match still recognised it.
			pattern: /out of credits|insufficient credits|add (?:more )?credits to continue/i,
			message: 'Your workspace is out of credits. Resume when your plan quota resets.',
			recoverable: true,
		},
		{
			// Matches: "You've hit your usage limit" or "usage limit reached/exceeded"
			pattern: /usage.?limit|hit your.*limit/i,
			message: 'Usage limit reached. Please wait or check your plan quota.',
			recoverable: true,
		},
		{
			pattern: /quota.*exceeded/i,
			message: 'Your API quota has been exceeded. Resume when quota resets.',
			recoverable: true,
		},
		{
			pattern: /rate.*limit/i,
			message: 'Rate limit exceeded. Please wait before trying again.',
			recoverable: true,
		},
		{
			pattern: /too many requests/i,
			message: 'Too many requests. Please wait before sending more messages.',
			recoverable: true,
		},
		{
			// HTTP 429 - Rate limited. Word boundary prevents false positives from ports/versions
			pattern: /\b429\b/,
			message: 'Rate limited. Please wait and try again.',
			recoverable: true,
		},
	],

	network_error: [
		{
			pattern: /connection\s*(failed|refused|error|reset|closed)/i,
			message: 'Connection failed. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Network error. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /request\s+timed?\s*out|timed?\s*out\s+waiting/i,
			message: 'Request timed out. Please try again.',
			recoverable: true,
		},
		{
			pattern: /network\s+(error|failure|unavailable)/i,
			message: 'Network error occurred. Please check your connection.',
			recoverable: true,
		},
		{
			// Codex's server-side conversation compaction failing mid-turn (#1378).
			// Reported as a 404 from .../codex/responses/compact, but the status
			// varies, so key off the task name instead. The failure is turn-scoped
			// rather than session-fatal, so keep it recoverable and say so - the
			// reporter's session looked permanently dead only because nothing was
			// ever surfaced.
			pattern: /error running remote compact task/i,
			message:
				'Codex could not compact this conversation on its server. The turn was dropped but the session is intact - retry the prompt, and start a new tab if it keeps failing.',
			recoverable: true,
		},
		{
			// OpenAI closed the response stream mid-turn and Codex's own retries ran
			// out (#1694): "stream disconnected before completion: websocket closed by
			// server before response.completed". A transport drop between Codex and
			// OpenAI, so it is transient. Keyed on the transport cause, not the
			// prefix alone: Codex also wraps permanent failures in the same prefix
			// ("stream disconnected before completion: The model ... does not
			// exist"), and those must not be retried.
			pattern:
				/stream disconnected before completion:.*(?:websocket closed|before response\.completed|idle timeout)/i,
			message:
				'OpenAI closed the Codex response stream before the turn finished. This is a provider-side drop - retry the prompt.',
			recoverable: true,
		},
		{
			// Codex's HTTP client renders upstream failures as
			// "unexpected status <code> <reason>". 429 is claimed earlier by the
			// rate_limited bank (which runs first), so this covers the rest.
			//
			// 401/403 are excluded deliberately. `network_error` is matched BEFORE
			// `auth_expired` (see ERROR_TYPES_BY_HIT_FREQUENCY), so without this
			// carve-out a bad API key would be reported as a transient provider blip
			// with "please retry" - advice that can never work - instead of falling
			// through to the auth bank's "check your credentials".
			// A model the account cannot use is not transient either, so those
			// lines skip this pattern and reach agent_crashed's model messages.
			pattern:
				/^(?![\s\S]*(?:daybreak|cyber access program|model is not supported when using codex))[\s\S]*?unexpected status (?!401\b|403\b)(\d{3})\b/i,
			message: (match) =>
				`Codex request failed upstream (HTTP ${match[1]}). This is a provider-side failure - please retry.`,
			recoverable: true,
		},
	],

	permission_denied: [
		{
			pattern: /permission denied/i,
			message: 'Permission denied. The agent cannot access the requested resource.',
			recoverable: false,
		},
		{
			pattern: /access denied/i,
			message: 'Access denied to the requested resource.',
			recoverable: false,
		},
	],

	agent_crashed: [
		{
			// Daybreak (`--cyber-access-program`) on a model that does not accept
			// it. Codex refuses locally ("Daybreak is unavailable for model X", also
			// what `daybreak = true` in config.toml gives on such a model) or the
			// server answers 403 ("The requested Cyber access program is not
			// authorized for this model"). Ahead of the generic crash text so the
			// user is told what to change.
			pattern:
				/daybreak\s+(?:is\s+unavailable|isn.t\s+available|is\s+not\s+available)\s+for|cyber access program is not authorized for this model/i,
			message:
				'This model does not support the Cyber Access Program this agent asks for. In Edit Agent, set Cyber Access to Standard or pick a model that supports it. Signing in again will not fix this.',
			recoverable: true,
		},
		{
			// A Daybreak program the ACCOUNT is not enrolled in. Observed as HTTP
			// 400 `invalid_access_program`: "You do not have Daybreak access. If
			// you're doing authorized security work, apply for Daybreak access ...".
			pattern: /(?:do not|don.t) have daybreak access|invalid_access_program/i,
			message:
				'This account is not enrolled in Daybreak for the program this agent asks for. In Edit Agent, set Cyber Access to Standard, or have the account apply for Daybreak access. Signing in again will not fix this.',
			recoverable: true,
		},
		{
			// A retired or account-gated model, e.g. after OpenAI dropped the
			// `gpt-daybreak-*-latest` aliases: "The 'X' model is not supported when
			// using Codex with a ChatGPT account". Reads like an auth failure, but
			// re-login cannot fix it (and revokes the other Codex clients' tokens).
			pattern: /model is not supported when using codex with a chatgpt account/i,
			message:
				'This model is not available to this ChatGPT account (it may be retired). Pick another model in Edit Agent. Signing in again will not fix this.',
			recoverable: true,
		},
		{
			pattern: /\b(fatal|unexpected|internal|unhandled)\s+error\b/i,
			message: 'An unexpected error occurred in the agent.',
			recoverable: true,
		},
		{
			// OpenCode provider/model configuration errors
			// Matches errors like "provider not found", "unknown model", etc.
			pattern: /provider(?:s)?(?:\s+not\s+found|\s+\w+\s+not\s+found|ID)/i,
			message:
				'Invalid model or provider. Check the model setting in session or agent configuration.',
			recoverable: true,
		},
		{
			// Match fuzzysort suggestions (indicates failed lookup)
			pattern: /fuzzysort/i,
			message: 'Invalid model or provider. Check the model setting in configuration.',
			recoverable: true,
		},
		{
			pattern: /unknown\s+(model|provider)/i,
			message: 'Unknown model or provider. Check the model setting in configuration.',
			recoverable: true,
		},
		{
			// `codex exec resume <id>` while another Codex process still owns the
			// thread. Codex allows one writer per thread and exits 1 with stderr:
			//   "thread/resume failed: thread <uuid> already has an active writer"
			// Seen when an SSH turn's local process ended but Codex kept running on
			// the remote, and the synopsis resumed the thread under it. NOT
			// session_not_found: the thread exists, and fresh-session recovery would
			// throw its context away.
			pattern: /already has an active writer|thread-store conflict/i,
			message:
				'This Codex conversation is still running in another process. Wait for it to finish, then send again.',
			recoverable: true,
		},
	],

	session_not_found: [
		{
			// `codex exec resume <id>` when the rollout file backing the thread is
			// gone (e.g. pruned, or written by a different/older Codex version).
			// The CLI exits 1 with stderr like:
			//   "thread/resume: thread/resume failed: no rollout found for thread id <uuid>"
			// Without this pattern it fell through to a dead-end "Agent exited with
			// code 1" crash instead of Maestro's in-place fresh-session recovery
			// (which re-seeds the prior conversation from the tab transcript). See #1042.
			pattern: /no rollout found|rollout not found/i,
			message: 'Previous Codex session could not be found. Starting fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /session.*not found/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /invalid.*session/i,
			message: 'Invalid session. Starting fresh conversation.',
			recoverable: true,
		},
	],
};

// ============================================================================
// Factory Droid Error Patterns
// ============================================================================

const FACTORY_DROID_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /invalid.*api.*key/i,
			message: 'Invalid API key. Please check your Factory credentials.',
			recoverable: true,
		},
		{
			pattern: /authentication.*failed/i,
			message: 'Authentication failed. Please verify your Factory API key.',
			recoverable: true,
		},
		{
			pattern: /unauthorized/i,
			message: 'Unauthorized access. Please check your Factory API key.',
			recoverable: true,
		},
		{
			pattern: /FACTORY_API_KEY/i,
			message: 'Factory API key not set. Please set FACTORY_API_KEY environment variable.',
			recoverable: true,
		},
		{
			pattern: /api.*key.*expired/i,
			message: 'Your API key has expired. Please renew your Factory credentials.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			pattern: /context.*exceeded/i,
			message: 'Context limit exceeded. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /maximum.*tokens/i,
			message: 'Maximum token limit reached. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /token.*limit/i,
			message: 'Token limit reached. Consider starting a fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /prompt.*too\s+long/i,
			message: 'Prompt is too long. Try a shorter message or start a new session.',
			recoverable: true,
		},
	],

	rate_limited: [
		{
			pattern: /rate.*limit/i,
			message: 'Rate limit exceeded. Please wait before trying again.',
			recoverable: true,
		},
		{
			pattern: /too many requests/i,
			message: 'Too many requests. Please wait before sending more messages.',
			recoverable: true,
		},
		{
			pattern: /quota.*exceeded/i,
			message: 'Your API quota has been exceeded. Resume when quota resets.',
			recoverable: true,
		},
		{
			pattern: /\b429\b/,
			message: 'Rate limited. Please wait and try again.',
			recoverable: true,
		},
	],

	network_error: [
		{
			pattern: /connection\s*(failed|refused|error|reset|closed)/i,
			message: 'Connection failed. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Network error. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /request\s+timed?\s*out|timed?\s*out\s+waiting/i,
			message: 'Request timed out. Please try again.',
			recoverable: true,
		},
		{
			pattern: /network\s+(error|failure|unavailable)/i,
			message: 'Network error occurred. Please check your connection.',
			recoverable: true,
		},
	],

	permission_denied: [
		{
			pattern: /permission denied/i,
			message: 'Permission denied. The agent cannot access the requested resource.',
			recoverable: false,
		},
		{
			pattern: /access denied/i,
			message: 'Access denied to the requested resource.',
			recoverable: false,
		},
		{
			pattern: /autonomy.*level/i,
			message: 'Operation requires higher autonomy level. Use --auto flag.',
			recoverable: true,
		},
	],

	agent_crashed: [
		{
			pattern: /\b(fatal|unexpected|internal|unhandled)\s+error\b/i,
			message: 'An unexpected error occurred in the agent.',
			recoverable: true,
		},
	],

	session_not_found: [
		{
			pattern: /session.*not found/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /invalid.*session/i,
			message: 'Invalid session. Starting fresh conversation.',
			recoverable: true,
		},
	],
};

// ============================================================================
// SSH Error Patterns
// ============================================================================

/**
 * Actionable message shown when an SSH remote host answers with a Windows shell.
 * Maestro builds the remote command for a POSIX shell (see ssh-command-builder.ts:
 * /bin/bash --norc --noprofile + single-quote escaping), which cmd.exe and
 * PowerShell cannot run. The fix is on the host: point OpenSSH's DefaultShell at
 * Git Bash or WSL bash (see src/shared/sshRemoteShell.ts and issue #995).
 */
const WINDOWS_REMOTE_SHELL_MESSAGE =
	"Remote SSH shell is a Windows shell (PowerShell or cmd.exe), which cannot run /bin/bash. Point the remote's OpenSSH DefaultShell at Git Bash or WSL bash.";

/**
 * Error patterns for SSH remote execution errors.
 * These are checked separately from agent-specific patterns because they can
 * occur when ANY agent runs via SSH remote execution.
 */
export const SSH_ERROR_PATTERNS: AgentErrorPatterns = {
	// Note: Agent auth errors (OAuth expiration, API 401) are NOT included here because
	// they would match local errors too. Agent-specific auth patterns are in CLAUDE_ERROR_PATTERNS.
	// SSH_ERROR_PATTERNS are for SSH transport-level errors only.

	permission_denied: [
		{
			// SSH authentication failure - wrong key, key not authorized, etc.
			pattern: /ssh:.*permission denied/i,
			message: 'SSH authentication failed. Check your SSH key configuration.',
			recoverable: false,
		},
		{
			// SSH key authentication rejected
			pattern: /permission denied \(publickey/i,
			message: 'SSH key authentication failed. Ensure your key is authorized on the remote host.',
			recoverable: false,
		},
		{
			// Host key verification failed
			pattern: /host key verification failed/i,
			message:
				'SSH host key verification failed. The remote host may have changed or this is a new connection.',
			recoverable: false,
		},
		{
			// No matching host key type (SSH algorithm mismatch)
			pattern: /no matching host key type found/i,
			message:
				'SSH connection failed. No compatible host key algorithms between client and server.',
			recoverable: false,
		},
		{
			// Key passphrase required but not provided
			pattern: /enter passphrase for key/i,
			message:
				'SSH key requires a passphrase. Use a key without a passphrase or add it to ssh-agent.',
			recoverable: false,
		},
	],

	network_error: [
		{
			// SSH connection refused - sshd not running or firewall blocking
			pattern: /ssh:.*connection refused/i,
			message: 'SSH connection refused. Ensure the SSH server is running on the remote host.',
			recoverable: true,
		},
		{
			// SSH connection timed out
			pattern: /ssh:.*connection timed out/i,
			message: 'SSH connection timed out. Check network connectivity and firewall rules.',
			recoverable: true,
		},
		{
			// SSH operation timed out
			pattern: /ssh:.*operation timed out/i,
			message: 'SSH operation timed out. The remote host may be unreachable.',
			recoverable: true,
		},
		{
			// SSH hostname resolution failure
			pattern: /ssh:.*could not resolve hostname/i,
			message: 'SSH could not resolve hostname. Check the remote host address.',
			recoverable: false,
		},
		{
			// SSH no route to host
			pattern: /ssh:.*no route to host/i,
			message: 'SSH connection failed. No network route to the remote host.',
			recoverable: true,
		},
		{
			// SSH connection reset
			pattern: /ssh:.*connection reset/i,
			message: 'SSH connection was reset. The remote host may have terminated the connection.',
			recoverable: true,
		},
		{
			// SSH network unreachable
			pattern: /ssh:.*network is unreachable/i,
			message: 'SSH connection failed. The network is unreachable.',
			recoverable: true,
		},
		{
			// Generic SSH connection closed
			pattern: /ssh:.*connection closed/i,
			message: 'SSH connection was closed unexpectedly.',
			recoverable: true,
		},
		{
			// SSH port not open (connection refused without ssh: prefix)
			pattern: /connect to host.*port.*connection refused/i,
			message: 'SSH connection refused. The SSH port may be blocked or the server is not running.',
			recoverable: true,
		},
	],

	// The agent's CLI is not on the remote (exit 127 from the remote shell). The
	// same type a local missing CLI gets, so the error dialog offers the same
	// Install action, which runs the install on the remote (parity B1.14).
	agent_not_installed: [
		{
			// Agent command not found (shell reports command not found)
			// bash/sh format: "bash: claude: command not found"
			// zsh format: "zsh: command not found: claude"
			pattern:
				/bash:.*claude.*command not found|sh:.*claude.*command not found|zsh:.*command not found:.*claude/i,
			message: 'Claude command not found. Ensure Claude Code is installed.',
			recoverable: true,
		},
		{
			// Agent command not found for other agents
			pattern:
				/bash:.*opencode.*command not found|sh:.*opencode.*command not found|zsh:.*command not found:.*opencode/i,
			message: 'OpenCode command not found. Ensure OpenCode is installed.',
			recoverable: true,
		},
		{
			// Agent command not found for kilo
			pattern:
				/bash:.*kilo.*command not found|sh:.*kilo.*command not found|zsh:.*command not found:.*kilo/i,
			message: 'Kilo command not found. Ensure Kilo is installed.',
			recoverable: true,
		},
		{
			// Agent command not found for codex
			pattern:
				/bash:.*codex.*command not found|sh:.*codex.*command not found|zsh:.*command not found:.*codex/i,
			message: 'Codex command not found. Ensure Codex is installed.',
			recoverable: true,
		},
		{
			// Agent binary missing (executable file not found at path)
			// More specific pattern: requires path-like structure before the binary name
			// Matches: "/usr/local/bin/claude: No such file or directory"
			// Does NOT match: "claude: error: File 'foo.txt': No such file or directory" (normal file errors)
			pattern: /\/[^\s:]*\/(claude|opencode|kilo|codex):\s*No such file or directory/i,
			message: 'Agent binary not found at the specified path. Ensure the agent is installed.',
			recoverable: true,
		},
	],

	agent_crashed: [
		// Windows remote host detection (issue #995).
		// Maestro builds the remote command for a POSIX shell. When the SSH
		// remote is Windows, its default shell (cmd.exe or PowerShell) cannot
		// run /bin/bash and the process dies with a bare exit 1. The phrases
		// below are emitted ONLY by Windows shells, never by a POSIX shell, so
		// POSIX remotes are never affected by these patterns.
		{
			// cmd.exe: "'/bin/bash' is not recognized as an internal or external command"
			pattern: /is not recognized as an internal or external command/i,
			message: WINDOWS_REMOTE_SHELL_MESSAGE,
			recoverable: false,
		},
		{
			// PowerShell: "The term '/bin/bash' is not recognized as the name of a cmdlet"
			pattern: /is not recognized as the name of a cmdlet/i,
			message: WINDOWS_REMOTE_SHELL_MESSAGE,
			recoverable: false,
		},
		{
			// cmd.exe / Windows API: "The system cannot find the path specified"
			pattern: /the system cannot find the path specified/i,
			message: WINDOWS_REMOTE_SHELL_MESSAGE,
			recoverable: false,
		},
		{
			// env: node: No such file or directory
			// This happens when the agent script uses #!/usr/bin/env node shebang
			// but node is not in PATH on the remote host. The $SHELL -lc wrapper
			// should normally fix this, but if SSH path setup fails, this error appears.
			pattern: /env:\s*(node|python|ruby|perl):\s*no such file or directory/i,
			message:
				'Runtime interpreter not found on remote host. Ensure node is installed and in PATH.',
			recoverable: false,
		},
		{
			// SSH broken pipe - connection dropped during command execution
			pattern: /ssh:.*broken pipe/i,
			message:
				'SSH connection dropped during command execution. The connection may have been interrupted.',
			recoverable: true,
		},
		{
			// SSH client died - may or may not have "ssh:" prefix
			pattern: /client_loop:\s*send disconnect/i,
			message:
				'SSH connection was disconnected. The session may have timed out or been interrupted.',
			recoverable: true,
		},
		{
			// SSH packet corruption or protocol error
			pattern: /ssh:.*packet corrupt|ssh:.*protocol error/i,
			message: 'SSH protocol error. The connection may be unstable.',
			recoverable: true,
		},
		{
			// Windows remote: OpenSSH handed our POSIX script to PowerShell or cmd.exe.
			// Neither can run `/bin/bash`, so the turn dies with shell noise that
			// reads like a missing binary. It is a host configuration problem, and
			// no amount of retrying or reinstalling the agent will move it.
			pattern:
				/['"]?\/bin\/bash['"]?\s+is not recognized|the term ['"]\/bin\/bash['"] is not recognized|is not a valid statement separator in this version/i,
			message: WINDOWS_REMOTE_SHELL_MESSAGE,
			recoverable: false,
		},
		{
			// Shell parse error - indicates profile/rc file syntax issues on the remote
			// zsh format: "zsh:35: parse error near `do'"
			// bash format: "bash: line 35: syntax error near unexpected token `do'"
			pattern: /zsh:\d+:\s*parse error|bash:\s*line\s*\d+:\s*syntax error/i,
			message: (match: RegExpMatchArray) =>
				`Shell profile syntax error on remote host: ${match[0]}. Check .zshrc or .bashrc on the remote server.`,
			recoverable: false,
		},
	],
};

// ============================================================================
// GitHub Copilot CLI Error Patterns
// ============================================================================

const COPILOT_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /authentication failed/i,
			message: 'Authentication failed. Sign in to GitHub again to continue.',
			recoverable: true,
		},
		{
			pattern: /not authenticated/i,
			message: 'Not authenticated with GitHub.',
			recoverable: true,
		},
		{
			pattern: /unauthorized/i,
			message: 'Unauthorized. Please check your GitHub authentication.',
			recoverable: true,
		},
		{
			pattern: /invalid.*token/i,
			message: 'The GitHub token was rejected. Sign in again to continue.',
			recoverable: true,
		},
	],

	rate_limited: [
		{
			pattern: /rate limit exceeded/i,
			message: 'GitHub API rate limit exceeded. Please wait and try again.',
			recoverable: true,
		},
		{
			pattern: /quota.*exceeded/i,
			message: 'API quota exceeded. Resume when quota resets.',
			recoverable: true,
		},
	],

	network_error: [
		{
			pattern: /connection failed/i,
			message: 'Connection failed. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /network error/i,
			message: 'Network error. Please check your connection.',
			recoverable: true,
		},
		{
			pattern: /timeout/i,
			message: 'Request timed out. Please try again.',
			recoverable: true,
		},
	],

	permission_denied: [
		{
			pattern: /permission denied/i,
			message: 'Permission denied. Check file and directory permissions.',
			recoverable: false,
		},
	],

	session_not_found: [
		{
			pattern: /session.*not found/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			pattern: /prompt.*too\s+long/i,
			message: 'Prompt is too long. Try a shorter message or start a new session.',
			recoverable: true,
		},
		{
			pattern: /context.*exceeded/i,
			message: 'Context limit exceeded. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /context.*too long/i,
			message: 'The conversation has exceeded the context limit. Start a new session.',
			recoverable: true,
		},
		{
			pattern: /maximum.*tokens/i,
			message: 'Maximum token limit reached. Start a new session to continue.',
			recoverable: true,
		},
		{
			pattern: /context window/i,
			message: 'Context window exceeded. Please start a new session.',
			recoverable: true,
		},
		{
			pattern: /token limit/i,
			message: 'Token limit reached. Consider starting a fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /input.*too large/i,
			message: 'Input is too large for the context window.',
			recoverable: true,
		},
	],

	agent_crashed: [
		{
			pattern: /no prompt provided.*interactive terminal/i,
			message:
				'GitHub Copilot was launched without a terminal. Interactive Copilot sessions require PTY mode.',
			recoverable: true,
		},
		{
			pattern: /unexpected error/i,
			message: 'An unexpected error occurred in the agent.',
			recoverable: true,
		},
	],
};

// ============================================================================
// Pattern Registry
// ============================================================================

const PI_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /invalid api key|authentication failed|unauthorized|not authenticated/i,
			message: 'Pi authentication failed. Check the selected provider credentials.',
			recoverable: true,
		},
	],
	rate_limited: [
		{
			pattern: /rate limit|too many requests|\b429\b|quota exceeded/i,
			message: 'Pi provider rate limit exceeded. Please wait and try again.',
			recoverable: true,
		},
	],
	token_exhaustion: [
		{
			pattern: /context.*(exceeded|too long)|maximum.*tokens|prompt.*too long/i,
			message: 'Pi context limit exceeded. Start a new session.',
			recoverable: true,
		},
	],
	network_error: [
		{
			pattern: /connection (failed|refused|reset)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Pi could not reach the selected provider. Check your network connection.',
			recoverable: true,
		},
	],
};

/**
 * Any agent that speaks the Agent Client Protocol. The vendor is unknown, so the
 * messages name no product. "Authentication required" is the message of the
 * protocol's own `auth_required` error (code -32000).
 */
const ACP_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern:
				/authentication required|auth_required|invalid api key|authentication failed|unauthorized|not authenticated/i,
			message:
				'The ACP agent is not signed in. Sign in with its own command, then send the message again.',
			recoverable: true,
		},
	],
	rate_limited: [
		{
			pattern: /rate limit|too many requests|\b429\b|quota exceeded/i,
			message: 'The ACP agent reported a rate limit. Please wait and try again.',
			recoverable: true,
		},
	],
	token_exhaustion: [
		{
			pattern: /context.*(exceeded|too long)|maximum.*tokens|prompt.*too long/i,
			message: 'The ACP agent reached its context limit. Start a new session.',
			recoverable: true,
		},
	],
	network_error: [
		{
			pattern: /connection (failed|refused|reset)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'The ACP agent could not reach its model provider. Check your network connection.',
			recoverable: true,
		},
	],
};

const QWEN_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /invalid api key|authentication failed|unauthorized|not authenticated|401/i,
			message: 'Qwen Code authentication failed. Re-authenticate your Qwen account or API key.',
			recoverable: true,
		},
	],
	rate_limited: [
		{
			pattern: /rate limit|too many requests|\b429\b|quota exceeded/i,
			message: 'Qwen Code rate limit exceeded. Please wait and try again.',
			recoverable: true,
		},
	],
	token_exhaustion: [
		{
			pattern: /context.*(exceeded|too long)|maximum.*tokens|prompt.*too long/i,
			message: 'Qwen Code context limit exceeded. Start a new session.',
			recoverable: true,
		},
	],
	network_error: [
		{
			pattern: /connection (failed|refused|reset)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Qwen Code could not reach the model provider. Check your network connection.',
			recoverable: true,
		},
	],
	agent_crashed: [
		{
			pattern: /\b(fatal|unexpected|internal|unhandled)\s+error\b/i,
			message: 'An unexpected error occurred in the agent.',
			recoverable: false,
		},
	],
	session_not_found: [
		{
			pattern: /session.*not found|no conversation found with session id/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
		{
			pattern: /invalid.*session/i,
			message: 'Invalid session. Starting fresh conversation.',
			recoverable: true,
		},
	],
};

const OMP_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern:
				/invalid api key|authentication failed|unauthorized|not authenticated|missing api key/i,
			message: 'Oh My Pi authentication failed. Check the selected provider credentials.',
			recoverable: true,
		},
	],
	rate_limited: [
		{
			pattern: /rate limit|too many requests|\b429\b|quota exceeded/i,
			message: 'Oh My Pi provider rate limit exceeded. Please wait and try again.',
			recoverable: true,
		},
	],
	token_exhaustion: [
		{
			pattern: /context.*(exceeded|too long)|maximum.*tokens|prompt.*too long/i,
			message: 'Oh My Pi context limit exceeded. Start a new session.',
			recoverable: true,
		},
	],
	network_error: [
		{
			pattern: /connection (failed|refused|reset)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND/i,
			message: 'Oh My Pi could not reach the selected provider. Check your network connection.',
			recoverable: true,
		},
	],
	agent_crashed: [
		{
			pattern: /panic|fatal error|unhandled exception|segmentation fault/i,
			message: 'Oh My Pi crashed unexpectedly. Check the logs and try again.',
			recoverable: true,
		},
	],
};

const GROK_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /(?:gateway|proxy).*(?:authentication (?:failed|required)|unauthorized|\b401\b)/i,
			message: 'Grok gateway authentication failed.',
			recoverable: true,
		},
		{
			pattern:
				/(?:invalid|missing|expired)\s+api[-_ ]key|api[-_ ]key.*(?:invalid|expired)|set XAI_API_KEY/i,
			message: 'Grok API key is missing, invalid or expired.',
			recoverable: true,
		},
		{
			pattern:
				/(?:session|access token|refresh token|credentials?) (?:has |have )?expired|re-authentication required/i,
			message: 'Grok credentials have expired.',
			recoverable: true,
		},
		{
			pattern: /not authenticated|authentication (?:failed|required)|auth required/i,
			message: 'Grok authentication is required or failed.',
			recoverable: true,
		},
		{
			// Prefer multi-token auth phrases over bare "401" / lone "unauthorized"
			// (those false-positive on non-auth failures and wrong recovery UX).
			pattern:
				/unauthorized.*(?:request|access)|(?:request|access).*unauthorized|unauthorized\s*\(401\)|http\s*401|status(?:\s+code)?\s*401/i,
			message: 'Grok rejected the configured credentials.',
			recoverable: true,
		},
		{
			pattern: /invalid.*credential|credential.*(invalid|expired)/i,
			message: 'Grok credentials are invalid or expired.',
			recoverable: true,
		},
		{
			pattern: /grok\s+login/i,
			message: 'Grok authentication is required.',
			recoverable: true,
		},
	],

	rate_limited: [
		{
			pattern: /rate[ _-]limit/i,
			message: 'Grok rate limit exceeded. Reset time is unknown unless reported separately.',
			recoverable: true,
		},
		{
			// Multi-token only; bare \b429\b is too broad for exit/stderr banks.
			pattern: /too many requests|http\s*429|status(?:\s+code)?\s*429/i,
			message: 'Grok rejected too many requests. Reset time is unknown unless reported separately.',
			recoverable: true,
		},
		{
			pattern: /quota.*(?:exceeded|exhausted)|usage[ _-]limit.*(?:reached|exceeded)/i,
			message: 'Grok quota exceeded. Reset time is unknown unless reported separately.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			pattern: /context (?:window|length|limit).*(?:exceeded|exhausted|full|too (?:long|large))/i,
			message: 'Context window exceeded. Please start a new session.',
			recoverable: true,
		},
		{
			pattern: /context.*(exceeded|too long)/i,
			message: 'Context limit exceeded. Start a new session.',
			recoverable: true,
		},
		{
			pattern:
				/maximum context.*(?:reached|exceeded)|\bcontext_length_exceeded\b|^\s*context_length\s*$/i,
			message: 'Maximum context reached. Start a new session to continue.',
			recoverable: true,
		},
		{
			pattern: /prompt.*too\s+long/i,
			message: 'Prompt is too long. Try a shorter message or start a new session.',
			recoverable: true,
		},
	],

	network_error: [
		{
			pattern:
				/(?:bad gateway|gateway timeout|service unavailable|http\s*50[234]|status(?:\s+code)?\s*50[234])/i,
			message: 'Grok upstream service is unavailable. Turn completion may be uncertain.',
			recoverable: true,
		},
		{
			pattern: /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET/,
			message: 'Network error. Please check your connection.',
			recoverable: true,
		},
		{
			pattern: /fetch failed/i,
			message: 'Network request failed. Please check your connection.',
			recoverable: true,
		},
		{
			pattern: /network error/i,
			message: 'Network error. Please check your connection.',
			recoverable: true,
		},
		{
			pattern: /connection (failed|refused|reset)/i,
			message: 'Connection failed. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /timed?\s?out/i,
			message: 'Grok request timed out. Turn completion may be uncertain.',
			recoverable: true,
		},
	],

	agent_crashed: [
		{
			// Verified: `grok -p "hi" -m nonexistent-model-xyz` emits
			// {"type":"error","message":"Couldn't set model '...': Invalid params:
			// \"unknown model id\". Run 'grok models' to see available models."}
			pattern: /couldn't set model|unknown model id/i,
			message:
				'Invalid model. Run "grok models" to see available models and check the model setting in configuration.',
			recoverable: true,
		},
	],

	permission_denied: [
		{
			pattern:
				/api[-_ ]key auth.*(?:disabled|not allowed)|model.*(?:not allowed|not permitted|denied|disabled|blocked)|(?:policy|administrator).*(?:denied|disabled|blocked)|http\s*403|status(?:\s+code)?\s*403/i,
			message: 'Grok account or model policy denied this request.',
			recoverable: false,
		},
		{
			pattern:
				/permission (?:denied|rejected|required)|PermissionRejected|HookDenied|tool.*not allowed|\brefusal\b/i,
			message: 'Grok refused the request or a required tool permission.',
			recoverable: false,
		},
	],

	unknown: [
		{
			pattern:
				/\b(?:turn|request|prompt) (?:was )?cancelled\b|\b(?:turn|request|prompt) (?:was )?canceled\b|PermissionCancelled|MidTurnAbort|removedFromQueue|stopReason:\s*cancelled/i,
			message: 'Grok turn was cancelled. Work may be incomplete.',
			recoverable: false,
		},
		{
			pattern:
				/Grok ACP transport:|Grok ACP session:|Grok.*(?:malformed|incomplete|without completing|without a successful terminal)/i,
			message: 'Grok did not complete the turn. Its transport or response is incomplete.',
			recoverable: false,
		},
	],

	session_not_found: [
		{
			// Verified: `grok -p "hi" --resume <bad-uuid> --output-format
			// streaming-json` (grok v0.2.93) prints nothing on stdout and exits 1
			// with stderr:
			//   "Session <uuid> not found locally, restoring from remote..."
			//   "Error: Failed to restore session from remote: fetching session
			//    record: session get failed: 404 Not Found"
			// Deliberately NOT matching the bare "Session ... not found locally"
			// line: it also precedes SUCCESSFUL remote restores, so only the
			// fatal "Failed to restore session" string identifies a dead session.
			pattern: /failed to restore session/i,
			message: 'Session not found. It may have been deleted. Starting fresh conversation.',
			recoverable: true,
		},
		{
			// The inner cause from the same failure, in case grok surfaces it
			// standalone in other output modes.
			pattern: /session get failed/i,
			message: 'Session not found. Starting fresh conversation.',
			recoverable: true,
		},
	],
};

/**
 * Match a notice only where agy prints it: at the start of a line, or after an error that wraps
 * it ("failed to generate: individual quota reached"), and with nothing but punctuation next.
 * A synopsis can name the same notice ("Fixed: Model quota reached error in billing"), and
 * `isFailedSynopsisResponse` discards a synopsis that matches. The wrapping text is bounded
 * because a failed run's whole stderr is matched, and an open scan is quadratic on a long line.
 */
function agyNotice(notice: string, tail = ''): RegExp {
	return new RegExp(
		`(?:^|\\b(?:error|failed)\\b[^\\n]{0,200}:\\s*)${notice}(?=\\s*(?:[.:(]|$))${tail}`,
		'im'
	);
}

/**
 * Antigravity CLI (`agy`) error patterns.
 *
 * Antigravity authenticates against a Google account and shares the Gemini
 * quota/credit system, so the auth and rate-limit wording below mirrors Google's
 * API surface. The headless-specific entries cover the two failure modes unique
 * to `-p` runs: the 5m default print timeout, and tool calls that get soft-denied
 * because the run was started without --dangerously-skip-permissions.
 */
const ANTIGRAVITY_ERROR_PATTERNS: AgentErrorPatterns = {
	auth_expired: [
		{
			pattern: /not (?:signed in|authenticated)/i,
			message: 'Not signed in. Run "agy" once interactively to complete the Google sign-in.',
			recoverable: true,
		},
		{
			// agy 1.6.
			pattern: agyNotice('you are not logged into antigravity'),
			message: 'Not signed in. Run "agy" once interactively to complete the Google sign-in.',
			recoverable: true,
		},
		{
			pattern: /(?:authentication|auth) (?:failed|required|expired)/i,
			message: 'Antigravity authentication failed. Run "agy" interactively to re-authenticate.',
			recoverable: true,
		},
		{
			pattern: /credentials.*(?:expired|invalid|not found)/i,
			message:
				'Cached Antigravity credentials are no longer valid. Sign in again from an interactive "agy" session.',
			recoverable: true,
		},
		{
			pattern: /\b401\b|unauthenticated/i,
			message: 'Unauthorized. Check the Google account signed in to Antigravity.',
			recoverable: true,
		},
	],

	rate_limited: [
		{
			pattern: /resource_exhausted/i,
			message: 'Antigravity quota exhausted. Wait for the quota to reset and try again.',
			recoverable: true,
		},
		{
			pattern: /rate limit|too many requests|\b429\b/i,
			message: 'Rate limited by Antigravity. Please wait and try again.',
			recoverable: true,
		},
		{
			pattern: /(?:quota|credits?).*(?:exceeded|exhausted|depleted)/i,
			message: 'Out of AI credits. Resume when your Antigravity quota resets.',
			recoverable: true,
		},
		{
			// agy 1.6. RESOURCE_EXHAUSTED comes first only when the server sent a status. The
			// message keeps "quota reached", which is what schedules the automatic retry, and the
			// reset time, which that retry reads.
			pattern: agyNotice(
				'(?:individual|third-party|model) quota reached',
				'(?:.*?\\bresets in ((?:\\d+[dhms]\\s*)+))?'
			),
			message: (match) =>
				match[1]
					? `Antigravity quota reached. Resets in ${match[1].trim()}.`
					: 'Antigravity quota reached. Wait for the quota to reset and try again.',
			recoverable: true,
		},
	],

	network_error: [
		{
			pattern: /print[- ]timeout|deadline exceeded/i,
			message:
				'The headless run exceeded its timeout. Raise the "Headless Timeout" option in the agent settings.',
			recoverable: true,
		},
		{
			pattern: /connection (?:refused|reset|failed)/i,
			message: 'Connection failed. Check your internet connection.',
			recoverable: true,
		},
		{
			pattern: /network (?:error|unreachable)/i,
			message: 'Network error. Please check your connection.',
			recoverable: true,
		},
		{
			pattern: /\btimed? ?out\b/i,
			message: 'Request timed out. Please try again.',
			recoverable: true,
		},
	],

	permission_denied: [
		{
			pattern: /soft[- ]denied|permission (?:denied|required)|tool.*not allowed/i,
			message:
				'A tool call was denied. Headless runs deny shell commands unless permissions are skipped.',
			recoverable: true,
		},
	],

	session_not_found: [
		{
			pattern: /conversation.*not found|unknown conversation/i,
			message: 'Conversation not found. Starting a fresh conversation.',
			recoverable: true,
		},
	],

	token_exhaustion: [
		{
			pattern: /context (?:window|length|limit).*(?:exceeded|too long)/i,
			message: 'Context window exceeded. Start a new conversation.',
			recoverable: true,
		},
		{
			pattern: /(?:input|prompt).*too (?:long|large)/i,
			message: 'The prompt is too large for the context window. Try a shorter message.',
			recoverable: true,
		},
		{
			pattern: /token limit|maximum.*tokens/i,
			message: 'Token limit reached. Start a new conversation to continue.',
			recoverable: true,
		},
	],

	agent_crashed: [
		{
			pattern: /internal (?:error|server error)|\b50[0234]\b/i,
			message: 'Antigravity returned an internal error. Please try again.',
			recoverable: true,
		},
		{
			pattern: /panic:|unexpected error/i,
			message: 'The Antigravity CLI crashed unexpectedly.',
			recoverable: true,
		},
		{
			// agy's whole answer to SIGINT or SIGTERM (verified 1.5.25): a result with
			// `error: "interrupted"` and `error: interrupted` on stderr. A Stop the user
			// pressed is never reported, so this is a kill from outside Maestro's Stop.
			// Anchored to the whole line so prose that mentions an interruption is not it.
			pattern: /^\s*(?:error:\s*)?interrupted\s*$/im,
			message: 'Antigravity was interrupted before it finished. Please send your message again.',
			recoverable: true,
		},
	],
};

const patternRegistry = new Map<ToolType, AgentErrorPatterns>([
	['claude-code', CLAUDE_ERROR_PATTERNS],
	['opencode', OPENCODE_ERROR_PATTERNS],
	// Kilo is a fork of OpenCode and fails with the same strings. The messages
	// are brand-neutral, so sharing the set is what keeps the two from drifting.
	['kilo', OPENCODE_ERROR_PATTERNS],
	['codex', CODEX_ERROR_PATTERNS],
	['factory-droid', FACTORY_DROID_ERROR_PATTERNS],
	['copilot-cli', COPILOT_ERROR_PATTERNS],
	['pi', PI_ERROR_PATTERNS],
	['qwen3-coder', QWEN_ERROR_PATTERNS],
	['omp', OMP_ERROR_PATTERNS],
	['grok', GROK_ERROR_PATTERNS],
	['antigravity', ANTIGRAVITY_ERROR_PATTERNS],
	['acp', ACP_ERROR_PATTERNS],
]);

/**
 * Get error patterns for an agent.
 *
 * Returns the registered error patterns for the specified agent ID.
 * If the agent ID is not recognized or has no patterns, returns an empty object.
 * A warning is logged for unknown agent IDs to help catch typos during development.
 *
 * @param agentId - The agent ID (e.g., 'claude-code', 'opencode', 'codex')
 * @returns Error patterns for the agent, or empty object if not found
 */
export function getErrorPatterns(agentId: ToolType | string): AgentErrorPatterns {
	// Validate the agent ID against the single source of truth
	if (!isValidAgentId(agentId)) {
		log('warn', `getErrorPatterns: Unknown agent ID "${agentId}".`);
	}

	const patterns = patternRegistry.get(agentId as ToolType);

	// Log debug info when no patterns are found for a valid-looking agent
	if (!patterns && isValidAgentId(agentId)) {
		log(
			'debug',
			`getErrorPatterns: No patterns registered for agent "${agentId}". This agent may not have error pattern support.`
		);
	}

	return patterns || {};
}

/**
 * Default minimum chunk length for the streaming-path length guard.
 *
 * During agent streaming, the vast majority of stdout/stderr chunks are
 * single-token noise ("the", "a", punctuation) that can never match an
 * error pattern. The shortest real error string we observe in
 * production is "timeout" (7 chars), which always arrives within a
 * larger log line. Skipping the regex bank for chunks under this
 * threshold is the bulk of the PR-D 1.8 win.
 *
 * Callers that test individual error strings in isolation (unit tests,
 * one-shot probes) can pass `minLength: 0` to opt out.
 *
 * See CLAUDE-PERFORMANCE.md§"Error-pattern regex bank".
 */
export const ERROR_PATTERN_DEFAULT_MIN_CHUNK_LENGTH = 7;

/**
 * Error types ordered by historical hit frequency (most-likely first).
 * Production telemetry shows rate_limited and network_error account for
 * ~70% of all matches; the auth/permission tail is rare. Iterating in
 * hit-frequency order means most matches succeed in the first 1-2
 * pattern types instead of the last 1-2.
 *
 * If telemetry shifts (new agent provider, new error class), reorder
 * here. Behavior is identical - first-match early-return is preserved.
 */
const ERROR_TYPES_BY_HIT_FREQUENCY: AgentErrorType[] = [
	'rate_limited',
	'network_error',
	'token_exhaustion',
	'auth_expired',
	'agent_crashed',
	'session_not_found',
	'permission_denied',
	'agent_not_installed',
];

export interface MatchErrorPatternOptions {
	/**
	 * Skip the regex bank entirely for chunks shorter than this. Pass `0`
	 * to disable (unit tests checking individual error strings should do
	 * this). Defaults to {@link ERROR_PATTERN_DEFAULT_MIN_CHUNK_LENGTH}.
	 */
	minLength?: number;
}

/**
 * Match a line against error patterns and return the error type
 * @param patterns - Error patterns to match against
 * @param line - The line to check
 * @param options - Tuning knobs (length guard threshold)
 * @returns Matched error info or null if no match
 */
export function matchErrorPattern(
	patterns: AgentErrorPatterns,
	line: string,
	options?: MatchErrorPatternOptions
): { type: AgentErrorType; message: string; recoverable: boolean } | null {
	// Guard against non-string input (e.g. when obj.message is an object)
	if (typeof line !== 'string') {
		return null;
	}

	// Length guard: token noise during streaming dominates by volume but
	// never contains an error pattern. Skipping the regex bank here is
	// the largest single CPU saving on the streaming path.
	const minLength = options?.minLength ?? ERROR_PATTERN_DEFAULT_MIN_CHUNK_LENGTH;
	if (line.length < minLength) {
		return null;
	}

	if (patterns === GROK_ERROR_PATTERNS) {
		// The native/ACP adapter owns structured envelopes. Never scan an answer,
		// tool result or malformed JSON frame as if its contents were stderr.
		line = stripJsonEventLines(line, { dropMalformed: true });
	}

	// Explicit Grok stops and permanent failures win over incidental throttle or
	// timeout words. Other providers retain their established matching order.
	const errorTypes: readonly AgentErrorType[] =
		patterns === GROK_ERROR_PATTERNS
			? [
					'unknown',
					'permission_denied',
					'auth_expired',
					'token_exhaustion',
					'agent_crashed',
					'session_not_found',
					'rate_limited',
					'network_error',
				]
			: ERROR_TYPES_BY_HIT_FREQUENCY;
	for (const errorType of errorTypes) {
		const typePatterns = patterns[errorType];
		if (!typePatterns) continue;

		for (const pattern of typePatterns) {
			const match = line.match(pattern.pattern);
			if (match) {
				// Support dynamic message functions that can use captured groups
				const message =
					typeof pattern.message === 'function' ? pattern.message(match) : pattern.message;

				// Log detailed info for SSH shell parse errors to help debug
				if (
					pattern.pattern.source.includes('parse error') ||
					pattern.pattern.source.includes('syntax error')
				) {
					log('info', '[ErrorPatterns] Shell parse error detected', {
						errorType,
						patternSource: pattern.pattern.source,
						matchedText: match[0],
						linePreview: line.substring(0, 200),
						lineLength: line.length,
					});
				}

				return {
					type: errorType,
					message,
					recoverable: pattern.recoverable,
				};
			}
		}
	}

	return null;
}

/**
 * Drop the lines of a structured (JSONL) stdout that parse as JSON objects,
 * keeping any plain text around them.
 *
 * Exit-time detection must not run the pattern bank over those lines. Each
 * event was already classified on its own as it streamed, and a JSON line is
 * one physical line, so a loose pattern like `/token.*limit/` matches across a
 * whole assistant message or command output. A turn that exited non-zero
 * after quoting the word "token" and later the word "limit" was reported as
 * "Context length exceeded" at 25% context.
 */
export function stripJsonEventLines(
	text: string,
	options?: {
		/** Also drop JSON-like array/object lines, including incomplete frames. */ dropMalformed?: boolean;
	}
): string {
	if (!text) return '';
	return text
		.split('\n')
		.filter((line) => {
			const trimmed = line.trim();
			if (options?.dropMalformed && /^[\[{]/.test(trimmed)) return false;
			if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return true;
			try {
				JSON.parse(trimmed);
				return false;
			} catch {
				return true;
			}
		})
		.join('\n');
}

/**
 * Register error patterns for an agent.
 *
 * @internal This function is primarily for testing purposes.
 * In production, patterns are registered statically at module load time
 * via the patternRegistry initialization. Use this function only in tests
 * to add custom patterns for testing scenarios.
 *
 * @param agentId - The agent ID
 * @param patterns - Error patterns for the agent
 */
export function registerErrorPatterns(agentId: ToolType, patterns: AgentErrorPatterns): void {
	patternRegistry.set(agentId, patterns);
}

/**
 * Clear the pattern registry.
 *
 * @internal This function is for testing purposes only.
 * It clears all registered patterns from the registry to ensure test isolation.
 * Never call this in production code as it would remove all error detection capability.
 */
export function clearPatternRegistry(): void {
	patternRegistry.clear();
}

/**
 * Match a line against SSH-specific error patterns.
 * This should be called in addition to agent-specific pattern matching
 * when a session is running via SSH remote execution.
 *
 * @param line - The line to check for SSH errors
 * @returns Matched error info or null if no match
 */
export function matchSshErrorPattern(
	line: string
): { type: AgentErrorType; message: string; recoverable: boolean } | null {
	return matchErrorPattern(SSH_ERROR_PATTERNS, line);
}

/**
 * Get the SSH error patterns object.
 * Useful for testing or combining with agent patterns.
 */
export function getSshErrorPatterns(): AgentErrorPatterns {
	return SSH_ERROR_PATTERNS;
}
