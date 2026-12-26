/**
 * Tests for error-patterns.ts
 *
 * Tests the error pattern matching and registry functionality
 * for detecting agent errors from output text.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	getErrorPatterns,
	matchErrorPattern,
	matchSshErrorPattern,
	getSshErrorPatterns,
	registerErrorPatterns,
	clearPatternRegistry,
	ERROR_PATTERN_DEFAULT_MIN_CHUNK_LENGTH,
	SSH_ERROR_PATTERNS,
	isClaudeLimitNotice,
	stripJsonEventLines,
	type AgentErrorPatterns,
} from '../../../main/parsers/error-patterns';
import { GrokOutputParser } from '../../../shared/maestro-lib/parsers/grok-output-parser';
import { GrokAcpEventAdapter } from '../../../shared/maestro-lib/grok/acp-events';
import { resolveTurnOutcome } from '../../../shared/maestro-lib/streaming/turn-outcome';
import { classifyRetryableError } from '../../../shared/retryClassification';

// Access per-agent patterns via the registry (single public API)
const CLAUDE_ERROR_PATTERNS = getErrorPatterns('claude-code');
const OPENCODE_ERROR_PATTERNS = getErrorPatterns('opencode');
const CODEX_ERROR_PATTERNS = getErrorPatterns('codex');
const GROK_ERROR_PATTERNS = getErrorPatterns('grok');
const ANTIGRAVITY_ERROR_PATTERNS = getErrorPatterns('antigravity');

describe('error-patterns', () => {
	describe('CLAUDE_ERROR_PATTERNS', () => {
		it('should define auth_expired patterns', () => {
			expect(CLAUDE_ERROR_PATTERNS.auth_expired).toBeDefined();
			expect(CLAUDE_ERROR_PATTERNS.auth_expired?.length).toBeGreaterThan(0);
		});

		it('should define token_exhaustion patterns', () => {
			expect(CLAUDE_ERROR_PATTERNS.token_exhaustion).toBeDefined();
			expect(CLAUDE_ERROR_PATTERNS.token_exhaustion?.length).toBeGreaterThan(0);
		});

		it('should define rate_limited patterns', () => {
			expect(CLAUDE_ERROR_PATTERNS.rate_limited).toBeDefined();
			expect(CLAUDE_ERROR_PATTERNS.rate_limited?.length).toBeGreaterThan(0);
		});

		it('should define network_error patterns', () => {
			expect(CLAUDE_ERROR_PATTERNS.network_error).toBeDefined();
			expect(CLAUDE_ERROR_PATTERNS.network_error?.length).toBeGreaterThan(0);
		});

		it('should define permission_denied patterns', () => {
			expect(CLAUDE_ERROR_PATTERNS.permission_denied).toBeDefined();
			expect(CLAUDE_ERROR_PATTERNS.permission_denied?.length).toBeGreaterThan(0);
		});

		it('should define agent_crashed patterns', () => {
			expect(CLAUDE_ERROR_PATTERNS.agent_crashed).toBeDefined();
			expect(CLAUDE_ERROR_PATTERNS.agent_crashed?.length).toBeGreaterThan(0);
		});
	});

	describe('OPENCODE_ERROR_PATTERNS', () => {
		it('should define patterns for opencode', () => {
			expect(OPENCODE_ERROR_PATTERNS).toBeDefined();
			expect(Object.keys(OPENCODE_ERROR_PATTERNS).length).toBeGreaterThan(0);
		});

		describe('rate_limited patterns', () => {
			// MAESTRO-17W: the OpenCode Go plan quota message.
			it('should match "Go usage limit exceeded" as a plan quota', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'Go usage limit exceeded');
				expect(result?.type).toBe('rate_limited');
				expect(result?.message).toBe('Usage limit reached. Please wait or check your plan quota.');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "quota exceeded"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'Monthly quota exceeded');
				expect(result?.type).toBe('rate_limited');
				expect(result?.message).toBe('Your API quota has been exceeded. Resume when quota resets.');
			});

			it('should still match a plain rate limit', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'rate limit hit');
				expect(result?.type).toBe('rate_limited');
				expect(result?.message).toBe('Rate limit exceeded. Please wait.');
			});
		});

		describe('network_error patterns', () => {
			it('should match "connection failed"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'connection failed');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "connection refused"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'connection refused');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "connection error"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'connection error');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "connection timed out"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'connection timed out');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ECONNREFUSED"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'Error: ECONNREFUSED');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ETIMEDOUT"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'Error: ETIMEDOUT');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "request timed out"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'request timed out');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "network error"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'network error occurred');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should NOT match normal text containing "connection" as part of a word or phrase', () => {
				// These are false positive cases that should NOT trigger errors
				const falsePositives = [
					'Retry Connection',
					'I will establish a connection',
					'the connection is healthy',
					'check the connection string',
					'database connection pool',
				];

				for (const text of falsePositives) {
					const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, text);
					expect(result).toBeNull();
				}
			});

			it('should NOT match normal text containing "timeout" as part of a phrase', () => {
				// These are false positive cases that should NOT trigger errors
				const falsePositives = [
					'set timeout to 30',
					'the timeout value is',
					'default timeout setting',
					'with a timeout of 5 seconds',
				];

				for (const text of falsePositives) {
					const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, text);
					expect(result).toBeNull();
				}
			});
		});

		describe('session_not_found patterns', () => {
			// Verified: opencode-ai v1.18.15, run locally.
			// `opencode run "hi" --session ses_<bad-id>` -> "Error: Session not found"
			// `opencode export ses_<bad-id>` -> "Error: Session not found: ses_<bad-id>"
			it('should match the bare "Error: Session not found"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'Error: Session not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('session_not_found');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "Session not found: ses_<id>"', () => {
				const result = matchErrorPattern(
					OPENCODE_ERROR_PATTERNS,
					'Session not found: ses_abc123def456'
				);
				expect(result?.type).toBe('session_not_found');
			});

			it('should NOT match unrelated lines that merely mention "session" and "not found" separately', () => {
				const falsePositives = [
					'the session config file was not found',
					'session store connection lost; retry not found necessary',
				];

				for (const text of falsePositives) {
					const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, text);
					expect(result).toBeNull();
				}
			});

			// Regression: a bare INVALID_ARGUMENT status describes any rejected
			// request, not just a corrupted stored session - e.g. an invalid model
			// id. Classifying every occurrence as session_not_found would tell the
			// user to abandon their conversation for a problem a fresh session
			// can't fix, since the same bad model id fails identically again.
			it('should NOT match an unrelated INVALID_ARGUMENT caused by something other than a dead session', () => {
				const result = matchErrorPattern(
					OPENCODE_ERROR_PATTERNS,
					'{ "error": { "code": 400, "message": "Model \'foo-bar\' is not a valid model", "status": "INVALID_ARGUMENT" } }'
				);
				expect(result).toBeNull();
			});
			it('should NOT match normal text mentioning arguments', () => {
				const falsePositives = [
					'passing an invalid argument name would fail',
					'the function takes three arguments',
					'validate arguments before use',
				];

				for (const text of falsePositives) {
					const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, text);
					expect(result).toBeNull();
				}
			});
			// Issue #307: Gemini rejects a malformed stored transcript with a bare
			// 400 INVALID_ARGUMENT, and every later prompt on that session fails
			// identically. Classifying it as session_not_found is what surfaces the
			// "Start New Session" recovery action instead of a futile retry.
			it('should match the Gemini "Request contains an invalid argument" 400', () => {
				const result = matchErrorPattern(
					OPENCODE_ERROR_PATTERNS,
					'Request contains an invalid argument.'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('session_not_found');
				expect(result?.recoverable).toBe(true);
			});
			it('should match the INVALID_ARGUMENT status from a provider response body', () => {
				const result = matchErrorPattern(
					OPENCODE_ERROR_PATTERNS,
					'{ "error": { "code": 400, "message": "Request contains an invalid argument.", "status": "INVALID_ARGUMENT" } }'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('session_not_found');
			});
			it('should still match "session not found"', () => {
				const result = matchErrorPattern(OPENCODE_ERROR_PATTERNS, 'session not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('session_not_found');
			});
		});
	});

	describe('CODEX_ERROR_PATTERNS', () => {
		it('should define auth_expired patterns', () => {
			expect(CODEX_ERROR_PATTERNS.auth_expired).toBeDefined();
			expect(CODEX_ERROR_PATTERNS.auth_expired?.length).toBeGreaterThan(0);
		});

		it('should define token_exhaustion patterns', () => {
			expect(CODEX_ERROR_PATTERNS.token_exhaustion).toBeDefined();
			expect(CODEX_ERROR_PATTERNS.token_exhaustion?.length).toBeGreaterThan(0);
		});

		it('should define rate_limited patterns', () => {
			expect(CODEX_ERROR_PATTERNS.rate_limited).toBeDefined();
			expect(CODEX_ERROR_PATTERNS.rate_limited?.length).toBeGreaterThan(0);
		});

		it('should define network_error patterns', () => {
			expect(CODEX_ERROR_PATTERNS.network_error).toBeDefined();
			expect(CODEX_ERROR_PATTERNS.network_error?.length).toBeGreaterThan(0);
		});

		it('should define permission_denied patterns', () => {
			expect(CODEX_ERROR_PATTERNS.permission_denied).toBeDefined();
			expect(CODEX_ERROR_PATTERNS.permission_denied?.length).toBeGreaterThan(0);
		});

		it('should define agent_crashed patterns', () => {
			expect(CODEX_ERROR_PATTERNS.agent_crashed).toBeDefined();
			expect(CODEX_ERROR_PATTERNS.agent_crashed?.length).toBeGreaterThan(0);
		});
	});

	describe('getErrorPatterns', () => {
		it('should return claude-code patterns', () => {
			const patterns = getErrorPatterns('claude-code');
			expect(patterns).toBe(CLAUDE_ERROR_PATTERNS);
		});

		it('should return opencode patterns', () => {
			const patterns = getErrorPatterns('opencode');
			expect(patterns).toBe(OPENCODE_ERROR_PATTERNS);
		});

		it('should return codex patterns', () => {
			const patterns = getErrorPatterns('codex');
			expect(patterns).toBe(CODEX_ERROR_PATTERNS);
		});

		it('should return empty object for unknown agent', () => {
			const patterns = getErrorPatterns('unknown-agent');
			expect(patterns).toEqual({});
		});
	});

	describe('matchErrorPattern', () => {
		describe('auth_expired patterns', () => {
			it('should match "Invalid API key"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Error: Invalid API key');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('auth_expired');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "Authentication failed"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Authentication failed');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('auth_expired');
			});

			it('should match "please run claude login"', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'Session expired. Please run `claude login` to authenticate.'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('auth_expired');
			});

			it('should match "unauthorized" case-insensitively', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'UNAUTHORIZED');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('auth_expired');
			});
		});

		describe('token_exhaustion patterns', () => {
			it('should match "Prompt is too long" with token counts and show dynamic message', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'prompt is too long: 206491 tokens > 200000 maximum'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
				expect(result?.recoverable).toBe(true);
				// Should show the actual token counts in the message
				expect(result?.message).toContain('206,491');
				expect(result?.message).toContain('200,000');
				expect(result?.message).toBe(
					'Prompt is too long: 206,491 tokens exceeds the 200,000 token limit. Start a new session.'
				);
			});

			it('should match token exhaustion with different token counts', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'prompt is too long: 150000 tokens > 128000 maximum'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
				expect(result?.message).toContain('150,000');
				expect(result?.message).toContain('128,000');
			});

			it('should match "Prompt is too long" without token counts (fallback)', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Prompt is too long');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
				expect(result?.recoverable).toBe(true);
				// Fallback should use generic message
				expect(result?.message).toBe(
					'Prompt is too long. Try a shorter message or start a new session.'
				);
			});

			it('should match "prompt too long" case-insensitively', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'Error: prompt too long for this model'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
			});

			it('should match "context too long"', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'Error: The context is too long for the model.'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "maximum tokens"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Exceeded maximum tokens allowed.');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
			});

			it('should match "context window"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Context window limit exceeded.');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('token_exhaustion');
			});
		});

		describe('rate_limited patterns', () => {
			it('should match "rate limit"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Rate limit exceeded');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('rate_limited');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "too many requests"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Too many requests');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('rate_limited');
			});

			it('should match "overloaded"', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'The service is overloaded. Please try again.'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('rate_limited');
			});

			it('should match "529" (overloaded status)', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Error 529: Service overloaded');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('rate_limited');
			});

			it('should mark quota exceeded as recoverable', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'quota exceeded');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('rate_limited');
				expect(result?.recoverable).toBe(true);
			});
		});

		describe('network_error patterns', () => {
			it('should match "connection failed"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Connection failed');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "timeout"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Request timeout');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ECONNREFUSED"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Error: ECONNREFUSED');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ENOTFOUND"', () => {
				const result = matchErrorPattern(
					CLAUDE_ERROR_PATTERNS,
					'getaddrinfo ENOTFOUND api.anthropic.com'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});
		});

		describe('permission_denied patterns', () => {
			it('should match "permission denied"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Permission denied');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
				expect(result?.recoverable).toBe(false);
			});

			it('should match "not allowed"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'This operation is not allowed.');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
			});

			it('should match "403 forbidden"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, '403 Forbidden');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
			});
		});

		describe('agent_crashed patterns', () => {
			it('should match "unexpected error"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'An unexpected error occurred');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "internal error"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Internal error');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
			});

			it('should match "fatal error"', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Fatal error');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
			});
		});

		describe('non-matching lines', () => {
			it('should return null for normal output', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'Hello, how can I help you today?');
				expect(result).toBeNull();
			});

			it('should return null for empty string', () => {
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, '');
				expect(result).toBeNull();
			});

			it('should return null for empty patterns', () => {
				const result = matchErrorPattern({}, 'rate limit exceeded');
				expect(result).toBeNull();
			});

			it('should return null for non-string line input', () => {
				// Runtime guard: obj.message may be an object instead of string
				const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, {
					type: 'error',
				} as unknown as string);
				expect(result).toBeNull();
			});

			it('should return null for null/undefined line input', () => {
				expect(matchErrorPattern(CLAUDE_ERROR_PATTERNS, null as unknown as string)).toBeNull();
				expect(matchErrorPattern(CLAUDE_ERROR_PATTERNS, undefined as unknown as string)).toBeNull();
			});
		});

		describe('Codex-specific patterns', () => {
			describe('auth_expired patterns', () => {
				it('should match "invalid api key"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'invalid api key');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('auth_expired');
				});

				it('should match "authentication failed"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'authentication failed');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('auth_expired');
				});

				it('should match "unauthorized"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'unauthorized');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('auth_expired');
				});

				// Real Codex 0.175 outputs from a host whose ChatGPT sign-in lapsed.
				it.each([
					'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
					'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
				])('names a dead ChatGPT sign-in, not an API key, for %s', (line) => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, line);
					expect(result?.type).toBe('auth_expired');
					expect(result?.message).toMatch(/sign-in expired.*codex login/i);
				});

				it.each([
					'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: a67f30f24b8ac0e5-DFW',
					'workspace routing discovery unauthorized (401)',
				])('names a signed-out Codex for %s', (line) => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, line);
					expect(result?.type).toBe('auth_expired');
					expect(result?.message).toMatch(/not signed in.*codex login/i);
				});
			});

			describe('rate_limited patterns', () => {
				it('should match "rate limit"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'rate limit exceeded');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('rate_limited');
				});

				it('should match "too many requests"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'too many requests');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('rate_limited');
				});

				it('should match "429" (HTTP status code)', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'Error 429: Rate limited');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('rate_limited');
				});

				it('should match "quota exceeded"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'quota exceeded');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('rate_limited');
					expect(result?.recoverable).toBe(true);
				});
			});

			describe('token_exhaustion patterns', () => {
				it('should match "context length"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'context length exceeded');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('token_exhaustion');
				});

				it('should match "maximum tokens"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'maximum tokens reached');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('token_exhaustion');
				});

				it('should match "token limit"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'token limit exceeded');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('token_exhaustion');
				});
			});

			describe('network_error patterns', () => {
				it('should match "connection failed"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'connection failed');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('network_error');
				});

				it('should match "timeout"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'request timeout');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('network_error');
				});

				it('should match "ECONNREFUSED"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'ECONNREFUSED');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('network_error');
				});
			});

			describe('permission_denied patterns', () => {
				it('should match "permission denied"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'permission denied');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('permission_denied');
					expect(result?.recoverable).toBe(false);
				});

				it('should match "access denied"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'access denied');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('permission_denied');
				});
			});

			describe('agent_crashed patterns', () => {
				it('should match "unexpected error"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'unexpected error');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('agent_crashed');
				});

				it('should match "internal error"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'internal error');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('agent_crashed');
				});

				it('should match "fatal"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'fatal error occurred');
					expect(result).not.toBeNull();
					expect(result?.type).toBe('agent_crashed');
				});
			});

			describe('session_not_found patterns', () => {
				// Real stderr emitted by `codex exec resume <id>` (codex-cli 0.130.0)
				// when the rollout file backing the thread is missing. Regression
				// guard for #1042 - must NOT fall through to agent_crashed.
				it('should match Codex "no rollout found for thread id" resume failure', () => {
					const stderr =
						'Error: thread/resume: thread/resume failed: no rollout found for thread id 019e4aa3-5e01-73e1-9f61-d3961386dafd (code -32600)';
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, stderr);
					expect(result).not.toBeNull();
					expect(result?.type).toBe('session_not_found');
					expect(result?.recoverable).toBe(true);
				});

				it('should match "rollout not found"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'rollout not found');
					expect(result?.type).toBe('session_not_found');
				});

				it('should match generic "session not found"', () => {
					const result = matchErrorPattern(CODEX_ERROR_PATTERNS, 'session not found');
					expect(result?.type).toBe('session_not_found');
				});
			});
		});

		describe('Grok-specific patterns', () => {
			describe('session_not_found patterns', () => {
				// Real stderr from `grok -p "hi" --resume <bad-uuid>
				// --output-format streaming-json` (grok v0.2.93). Stdout carries
				// no JSON error event for this failure, so the stderr string is
				// the only signal.
				it('should match the Grok "Failed to restore session" resume failure', () => {
					const stderr =
						'Error: Failed to restore session from remote: fetching session record: session get failed: 404 Not Found';
					const result = matchErrorPattern(GROK_ERROR_PATTERNS, stderr);
					expect(result).not.toBeNull();
					expect(result?.type).toBe('session_not_found');
					expect(result?.recoverable).toBe(true);
				});

				it('should match the standalone "session get failed" cause', () => {
					const result = matchErrorPattern(
						GROK_ERROR_PATTERNS,
						'session get failed: 404 Not Found'
					);
					expect(result?.type).toBe('session_not_found');
				});

				it('should NOT match the informational "not found locally" restore line', () => {
					// This line also precedes successful remote restores.
					const result = matchErrorPattern(
						GROK_ERROR_PATTERNS,
						'Session 019f47fb-2316-7f21-98db-55907d4ddb60 not found locally, restoring from remote...'
					);
					expect(result).toBeNull();
				});
			});

			describe('auth_expired patterns', () => {
				it('should match multi-token authentication failures', () => {
					expect(
						matchErrorPattern(GROK_ERROR_PATTERNS, 'Not authenticated. Please run grok login')?.type
					).toBe('auth_expired');
					expect(
						matchErrorPattern(GROK_ERROR_PATTERNS, 'Authentication failed on remote host')?.type
					).toBe('auth_expired');
					expect(
						matchErrorPattern(GROK_ERROR_PATTERNS, 'HTTP 401 Unauthorized request')?.type
					).toBe('auth_expired');
				});

				it('should NOT match bare 401 status alone', () => {
					// Bare codes misclassify unrelated failures into auth recovery UX.
					expect(matchErrorPattern(GROK_ERROR_PATTERNS, 'Error 401')).toBeNull();
					expect(matchErrorPattern(GROK_ERROR_PATTERNS, 'status 401')).not.toBeNull();
				});
			});

			describe('rate_limited patterns', () => {
				it('should match multi-token rate limit failures', () => {
					expect(matchErrorPattern(GROK_ERROR_PATTERNS, 'Rate limit exceeded')?.type).toBe(
						'rate_limited'
					);
					expect(matchErrorPattern(GROK_ERROR_PATTERNS, 'Too many requests, slow down')?.type).toBe(
						'rate_limited'
					);
					expect(matchErrorPattern(GROK_ERROR_PATTERNS, 'HTTP 429 from API')?.type).toBe(
						'rate_limited'
					);
				});

				it('should NOT match bare 429 status alone', () => {
					expect(matchErrorPattern(GROK_ERROR_PATTERNS, 'Error 429')).toBeNull();
				});
			});

			describe('agent_crashed patterns', () => {
				// Real message from `grok -p "hi" -m nonexistent-model-xyz`
				// (grok v0.2.93).
				it('should match the Grok bad-model failure', () => {
					const message =
						"Couldn't set model 'nonexistent-model-xyz': Invalid params: \"unknown model id\". Run 'grok models' to see available models.";
					const result = matchErrorPattern(GROK_ERROR_PATTERNS, message);
					expect(result).not.toBeNull();
					expect(result?.type).toBe('agent_crashed');
					expect(result?.recoverable).toBe(true);
				});
			});
		});
	});

	describe('SSH_ERROR_PATTERNS', () => {
		it('should define permission_denied patterns', () => {
			expect(SSH_ERROR_PATTERNS.permission_denied).toBeDefined();
			expect(SSH_ERROR_PATTERNS.permission_denied?.length).toBeGreaterThan(0);
		});

		it('should define network_error patterns', () => {
			expect(SSH_ERROR_PATTERNS.network_error).toBeDefined();
			expect(SSH_ERROR_PATTERNS.network_error?.length).toBeGreaterThan(0);
		});

		it('should define agent_crashed patterns', () => {
			expect(SSH_ERROR_PATTERNS.agent_crashed).toBeDefined();
			expect(SSH_ERROR_PATTERNS.agent_crashed?.length).toBeGreaterThan(0);
		});

		describe('permission_denied patterns', () => {
			it('should match "ssh: permission denied"', () => {
				const result = matchSshErrorPattern('ssh: Permission denied (publickey)');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
				expect(result?.recoverable).toBe(false);
			});

			it('should match "Permission denied (publickey"', () => {
				const result = matchSshErrorPattern('Permission denied (publickey,keyboard-interactive)');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
			});

			it('should match "host key verification failed"', () => {
				const result = matchSshErrorPattern('Host key verification failed.');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
			});

			it('should match "no matching host key type found"', () => {
				const result = matchSshErrorPattern(
					'no matching host key type found. Their offer: ssh-rsa'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
			});

			it('should match "enter passphrase for key"', () => {
				const result = matchSshErrorPattern('Enter passphrase for key "/home/user/.ssh/id_rsa":');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('permission_denied');
			});
		});

		describe('network_error patterns', () => {
			it('should match "ssh: connection refused"', () => {
				const result = matchSshErrorPattern(
					'ssh: connect to host example.com port 22: Connection refused'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "ssh: connection timed out"', () => {
				const result = matchSshErrorPattern(
					'ssh: connect to host example.com port 22: Connection timed out'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ssh: operation timed out"', () => {
				const result = matchSshErrorPattern(
					'ssh: connect to host example.com port 22: Operation timed out'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ssh: could not resolve hostname"', () => {
				const result = matchSshErrorPattern(
					'ssh: Could not resolve hostname example.com: nodename nor servname provided'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
				expect(result?.recoverable).toBe(false); // DNS errors are not recoverable by retry
			});

			it('should match "ssh: no route to host"', () => {
				const result = matchSshErrorPattern(
					'ssh: connect to host example.com port 22: No route to host'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ssh: connection reset"', () => {
				const result = matchSshErrorPattern(
					'ssh: connect to host example.com port 22: Connection reset by peer'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ssh: network is unreachable"', () => {
				const result = matchSshErrorPattern(
					'ssh: connect to host example.com port 22: Network is unreachable'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "ssh: connection closed"', () => {
				const result = matchSshErrorPattern('ssh: Connection closed by 192.168.1.1');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});

			it('should match "connect to host...connection refused"', () => {
				const result = matchSshErrorPattern(
					'connect to host example.com port 22: Connection refused'
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('network_error');
			});
		});

		describe('agent_crashed patterns', () => {
			// A missing CLI on the remote reads as a local one does (parity B1.14).
			it('should match "bash: command not found"', () => {
				const result = matchSshErrorPattern('bash: claude: command not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "zsh: command not found"', () => {
				const result = matchSshErrorPattern('zsh: command not found: claude');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
			});

			it('should match "sh: command not found"', () => {
				const result = matchSshErrorPattern('sh: claude: command not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
			});

			it('should match "bash: opencode: command not found"', () => {
				const result = matchSshErrorPattern('bash: opencode: command not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
			});

			it('should match "bash: codex: command not found"', () => {
				const result = matchSshErrorPattern('bash: codex: command not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
			});

			it('should NOT match generic "command not found:" without shell prefix', () => {
				// Generic "command not found:" is too broad and was removed to avoid false positives
				const result = matchSshErrorPattern('command not found: something');
				expect(result).toBeNull();
			});

			it('should match "no such file or directory" for agent binaries', () => {
				const result = matchSshErrorPattern('/usr/local/bin/claude: No such file or directory');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
			});

			it('should match "ssh: broken pipe"', () => {
				const result = matchSshErrorPattern('ssh: Broken pipe');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
				expect(result?.recoverable).toBe(true);
			});

			it('should match "ssh: client_loop: send disconnect"', () => {
				const result = matchSshErrorPattern('client_loop: send disconnect: Broken pipe');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
			});

			it('should match "ssh: packet corrupt"', () => {
				const result = matchSshErrorPattern('ssh: packet corrupt');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
			});

			it('should match "ssh: protocol error"', () => {
				const result = matchSshErrorPattern('ssh: protocol error');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
			});
		});

		describe('Windows remote host (issue #995)', () => {
			// Maestro builds the remote command for a POSIX shell
			// (/bin/bash --norc --noprofile). On a Windows SSH remote the default
			// shell (cmd.exe or PowerShell) cannot run it and the agent dies with a
			// bare exit 1. These cases prove the cryptic crash now maps to a clear,
			// actionable message naming the host-side fix (OpenSSH DefaultShell).
			it('should map cmd.exe "is not recognized as an internal or external command" to the actionable message', () => {
				const result = matchSshErrorPattern(
					"'/bin/bash' is not recognized as an internal or external command, operable program or batch file."
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
				expect(result?.recoverable).toBe(false);
				expect(result?.message).toContain('Windows shell');
				expect(result?.message).toContain('DefaultShell');
			});

			it('should map PowerShell "is not recognized as the name of a cmdlet" to the actionable message', () => {
				const result = matchSshErrorPattern(
					"/bin/bash : The term '/bin/bash' is not recognized as the name of a cmdlet, function, script file, or operable program."
				);
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
				expect(result?.message).toContain('Windows shell');
				expect(result?.message).toContain('DefaultShell');
			});

			it('should map Windows "The system cannot find the path specified" to the actionable message', () => {
				const result = matchSshErrorPattern('The system cannot find the path specified.');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_crashed');
				expect(result?.message).toContain('Windows shell');
				expect(result?.message).toContain('DefaultShell');
			});

			it('should NOT apply the Windows message to a POSIX remote failure (POSIX remotes unaffected)', () => {
				// A real POSIX-remote "command not found" still maps to its own
				// agent-specific message, never the Windows-remote message.
				const result = matchSshErrorPattern('bash: claude: command not found');
				expect(result).not.toBeNull();
				expect(result?.type).toBe('agent_not_installed');
				expect(result?.message).toContain('Claude command not found');
				expect(result?.message).not.toContain('Windows shell');
			});

			it('should return null for normal POSIX output mentioning bash (no false positive)', () => {
				const result = matchSshErrorPattern('Running /bin/bash to set up the environment');
				expect(result).toBeNull();
			});
		});

		describe('non-matching lines', () => {
			it('should return null for normal SSH output', () => {
				const result = matchSshErrorPattern('Connected to example.com');
				expect(result).toBeNull();
			});

			it('should return null for empty string', () => {
				const result = matchSshErrorPattern('');
				expect(result).toBeNull();
			});

			it('should return null for normal agent output', () => {
				const result = matchSshErrorPattern('Hello, how can I help you today?');
				expect(result).toBeNull();
			});

			it('should return null for unrelated file errors', () => {
				// Should not match generic "no such file" - only agent-specific
				const result = matchSshErrorPattern('cat: somefile.txt: No such file or directory');
				expect(result).toBeNull();
			});

			it('should return null for normal Claude file access errors', () => {
				// This was a bug - the old pattern matched any "claude.*no such file"
				// which would incorrectly trigger for normal file read errors
				const result = matchSshErrorPattern(
					'claude: error: File somefile.txt: No such file or directory'
				);
				expect(result).toBeNull();
			});

			it('should return null for Claude working with files that dont exist', () => {
				// Another variant of the bug - file errors containing "claude" somewhere
				const result = matchSshErrorPattern(
					'Error reading claude-config.json: No such file or directory'
				);
				expect(result).toBeNull();
			});
		});
	});

	describe('matchSshErrorPattern', () => {
		it('should return error info for SSH errors', () => {
			const result = matchSshErrorPattern('ssh: Connection refused');
			expect(result).not.toBeNull();
			expect(result?.type).toBe('network_error');
			expect(result?.message).toContain('SSH');
			expect(result?.recoverable).toBe(true);
		});

		it('should return null for non-SSH errors', () => {
			const result = matchSshErrorPattern('Some normal output');
			expect(result).toBeNull();
		});
	});

	describe('getSshErrorPatterns', () => {
		it('should return SSH_ERROR_PATTERNS', () => {
			expect(getSshErrorPatterns()).toBe(SSH_ERROR_PATTERNS);
		});
	});

	describe('registerErrorPatterns', () => {
		afterEach(() => {
			clearPatternRegistry();
			// Re-register default patterns
			registerErrorPatterns('claude-code', CLAUDE_ERROR_PATTERNS);
			registerErrorPatterns('opencode', OPENCODE_ERROR_PATTERNS);
			registerErrorPatterns('codex', CODEX_ERROR_PATTERNS);
			registerErrorPatterns('grok', GROK_ERROR_PATTERNS);
			registerErrorPatterns('antigravity', ANTIGRAVITY_ERROR_PATTERNS);
		});

		it('should register custom patterns', () => {
			const customPatterns: AgentErrorPatterns = {
				auth_expired: [
					{
						pattern: /custom auth error/i,
						message: 'Custom auth error',
						recoverable: true,
					},
				],
			};

			registerErrorPatterns('factory-droid', customPatterns);
			const patterns = getErrorPatterns('factory-droid');
			expect(patterns).toBe(customPatterns);
		});

		it('should override existing patterns', () => {
			const newPatterns: AgentErrorPatterns = {
				auth_expired: [
					{
						pattern: /new pattern/i,
						message: 'New pattern',
						recoverable: true,
					},
				],
			};

			registerErrorPatterns('claude-code', newPatterns);
			const patterns = getErrorPatterns('claude-code');
			expect(patterns).toBe(newPatterns);
		});
	});

	describe('clearPatternRegistry', () => {
		afterEach(() => {
			// Re-register default patterns
			registerErrorPatterns('claude-code', CLAUDE_ERROR_PATTERNS);
			registerErrorPatterns('opencode', OPENCODE_ERROR_PATTERNS);
			registerErrorPatterns('codex', CODEX_ERROR_PATTERNS);
			registerErrorPatterns('grok', GROK_ERROR_PATTERNS);
			registerErrorPatterns('antigravity', ANTIGRAVITY_ERROR_PATTERNS);
		});

		it('should clear all registered patterns', () => {
			clearPatternRegistry();
			expect(getErrorPatterns('claude-code')).toEqual({});
			expect(getErrorPatterns('opencode')).toEqual({});
		});
	});

	// PR-D 1.8: streaming-path optimizations
	describe('matchErrorPattern length guard + priority ordering', () => {
		it('exposes a default minimum chunk length', () => {
			expect(ERROR_PATTERN_DEFAULT_MIN_CHUNK_LENGTH).toBeGreaterThan(0);
			// Real error strings (timeout=7) should not be skipped by default.
			expect(ERROR_PATTERN_DEFAULT_MIN_CHUNK_LENGTH).toBeLessThanOrEqual(7);
		});

		it('skips the regex bank for chunks shorter than the threshold', () => {
			// "abc" is 3 chars - below threshold. Even if the patterns somehow
			// matched, the length guard short-circuits before any regex runs.
			const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'abc');
			expect(result).toBeNull();
		});

		it('honors a caller-supplied minLength override (0 disables the guard)', () => {
			// "rate limit" - would match rate_limited under the default guard
			// because it's 10 chars. With minLength: 0 the same behavior holds;
			// just verifying the option is wired.
			const noGuard = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'rate limit exceeded', {
				minLength: 0,
			});
			expect(noGuard).not.toBeNull();
			expect(noGuard?.type).toBe('rate_limited');
		});

		it('honors a caller-supplied minLength that is higher than default', () => {
			// "rate limit exceeded" is 19 chars - well above default. Pass a
			// minLength of 100 to force the guard to short-circuit.
			const guarded = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'rate limit exceeded', {
				minLength: 100,
			});
			expect(guarded).toBeNull();
		});

		it('returns null for empty string regardless of guard', () => {
			expect(matchErrorPattern(CLAUDE_ERROR_PATTERNS, '')).toBeNull();
			expect(matchErrorPattern(CLAUDE_ERROR_PATTERNS, '', { minLength: 0 })).toBeNull();
		});

		it('priority ordering keeps first-match early-return contract', () => {
			// Multiple patterns can match overlapping strings; the function
			// must return the first hit it finds, ordered by error type.
			// The new hit-frequency order puts rate_limited first; verify
			// that a rate-limit-only string returns rate_limited (not
			// something else if patterns happen to overlap).
			const result = matchErrorPattern(CLAUDE_ERROR_PATTERNS, 'rate limit exceeded');
			expect(result?.type).toBe('rate_limited');
		});
	});
});

describe('Codex upstream HTTP status classification', () => {
	const codex = getErrorPatterns('codex');

	it('classifies a generic upstream status as a retryable provider failure', () => {
		const m = matchErrorPattern(codex, 'unexpected status 404 Not Found: {"detail":"Not Found"}', {
			minLength: 0,
		});
		expect(m?.type).toBe('network_error');
	});

	// network_error is matched BEFORE auth_expired, so an auth status caught by
	// the generic matcher would tell the user to "retry" a bad API key forever.
	it.each(['401 Unauthorized', '403 Forbidden'])(
		'leaves %s to the auth bank instead of calling it a provider blip',
		(status) => {
			const m = matchErrorPattern(codex, `unexpected status ${status}`, { minLength: 0 });
			expect(m?.type).toBe('auth_expired');
		}
	);
});

/**
 * Model choices that fail every turn must never read as a credential problem:
 * the fix offered for auth_expired is to sign in again, and each Codex login
 * revokes the other Codex clients' tokens (the 2026-12-14 alias retirement).
 */
describe('Codex model and Daybreak refusals', () => {
	const codex = getErrorPatterns('codex');

	it.each([
		// Codex's own refusal before sending the turn.
		'Error: Daybreak is unavailable for model gpt-6.3-astra',
		// The server's answer when the CLI let it through.
		"unexpected status 403 Forbidden: Daybreak isn't available for this model",
		'{"error":{"code":403,"message":"Daybreak is not available for this model"}}',
		// Observed 2026-12-15: an explicit program on a model that does not take it.
		'Falling back from WebSockets to HTTPS transport. unexpected status 403 Forbidden: The requested Cyber access program is not authorized for this model.',
		'unexpected status 403 Forbidden: {"detail":"The requested Cyber access program is not authorized for this model."}, url: https://chatgpt.com/backend-api/codex/responses',
	])('files a Daybreak refusal as a model problem, not auth: %s', (line) => {
		const m = matchErrorPattern(codex, line, { minLength: 0 });
		expect(m?.type).toBe('agent_crashed');
		expect(m?.message).toMatch(/set Cyber Access to Standard/);
		expect(m?.message).toMatch(/Signing in again will not fix this/);
	});

	it('files a Daybreak program the account is not enrolled in as an enrollment problem', () => {
		// Observed 2026-12-15: Daybreak Red on an account without Daybreak access.
		const line =
			'{"type":"error","error":{"message":"You do not have Daybreak access. If you\u2019re doing authorized security work, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.","type":"invalid_request_error","param":"access_programs.cyber","code":"invalid_access_program"},"status":400}';
		const m = matchErrorPattern(codex, line, { minLength: 0 });
		expect(m?.type).toBe('agent_crashed');
		expect(m?.message).toMatch(/not enrolled in Daybreak/);
	});

	it.each([
		"The 'gpt-daybreak-blue-latest' model is not supported when using Codex with a ChatGPT account.",
		'unexpected status 400 Bad Request: {"detail":"The \'gpt-daybreak-red-latest\' model is not supported when using Codex with a ChatGPT account."}',
	])('files a retired or account-gated model as a model problem: %s', (line) => {
		const m = matchErrorPattern(codex, line, { minLength: 0 });
		expect(m?.type).toBe('agent_crashed');
		expect(m?.message).toMatch(/not available to this ChatGPT account/);
	});

	it('still files a plain 403 as auth', () => {
		expect(matchErrorPattern(codex, '403 Forbidden', { minLength: 0 })?.type).toBe('auth_expired');
	});
});

/**
 * `isClaudeLimitNotice` gates the one place a SUCCESSFUL result event is treated
 * as a failure, so its false-positive behavior matters more than its recall: a
 * wrong `true` turns a normal answer into a phantom outage and hands the turn to
 * the retry scheduler.
 */
describe('isClaudeLimitNotice', () => {
	it.each([
		"You've hit your session limit · resets 11:40am (America/Chicago)",
		'You\u2019ve hit your session limit - resets 11:40am (America/Chicago)',
		"You've hit your weekly limit · resets Monday at 9am (America/Chicago)",
		"You've hit your 5-hour limit",
		'Claude AI usage limit reached|1755500000',
		'  Claude AI usage limit reached  ',
	])('recognizes the standalone notice: %s', (text) => {
		expect(isClaudeLimitNotice(text)).toBe(true);
	});

	it('requires the notice to START the string, not appear inside prose', () => {
		expect(
			isClaudeLimitNotice("Once you've hit your session limit, Maestro schedules a retry.")
		).toBe(false);
		expect(isClaudeLimitNotice('The CLI prints "Claude AI usage limit reached" and stops.')).toBe(
			false
		);
	});

	it('rejects a long body that merely opens with the wording', () => {
		// A real notice is one short line. An answer that begins with the phrase and
		// then explains it for a paragraph is prose, and this is the length cap that
		// tells them apart.
		const essay = `You've hit your session limit is the message Claude Code prints. ${'Here is why that happens and what Maestro does about it. '.repeat(
			8
		)}`;
		expect(essay.length).toBeGreaterThan(300);
		expect(isClaudeLimitNotice(essay)).toBe(false);
	});

	it('rejects empty, blank, and non-string input', () => {
		expect(isClaudeLimitNotice('')).toBe(false);
		expect(isClaudeLimitNotice('   \n  ')).toBe(false);
		expect(isClaudeLimitNotice(undefined as unknown as string)).toBe(false);
		expect(isClaudeLimitNotice(null as unknown as string)).toBe(false);
	});

	it('does not fire on limit kinds Claude never paints a plan banner for', () => {
		expect(isClaudeLimitNotice("You've hit your disk limit")).toBe(false);
		expect(isClaudeLimitNotice('Rate limit exceeded')).toBe(false);
	});
});

describe('stripJsonEventLines', () => {
	it('drops lines that parse as JSON objects and keeps plain text around them', () => {
		const stdout = [
			'{"type":"item.completed","text":"token budget hit the limit"}',
			'Error: rate limit exceeded',
			'{"type":"turn.completed"}',
		].join('\n');
		expect(stripJsonEventLines(stdout)).toBe('Error: rate limit exceeded');
	});

	it('keeps a brace-wrapped line that is not valid JSON', () => {
		expect(stripJsonEventLines('{not json}')).toBe('{not json}');
	});

	it('returns an empty string for empty input', () => {
		expect(stripJsonEventLines('')).toBe('');
	});

	it('stops a loose pattern from matching across one JSON event line', () => {
		const patterns = getErrorPatterns('codex');
		const event = '{"type":"agent_message","text":"the token count is under the limit"}';
		expect(matchErrorPattern(patterns, event)).not.toBeNull();
		expect(matchErrorPattern(patterns, stripJsonEventLines(event))).toBeNull();
	});
});

describe('Grok canonical error boundary', () => {
	const patterns = getErrorPatterns('grok');

	// Synthetic native 0.x/1.x and ACP 0.11.4 envelopes, not live captures.
	describe.each(['native', 'acp'] as const)('%s error messages', (route) => {
		it.each([
			['Session has expired', 'Grok credentials have expired.'],
			['Refresh token expired', 'Grok credentials have expired.'],
			['Invalid API key. Please run grok login', 'Grok API key is missing, invalid or expired.'],
			['Set XAI_API_KEY to continue', 'Grok API key is missing, invalid or expired.'],
			['Gateway authentication failed (401)', 'Grok gateway authentication failed.'],
			['Proxy unauthorized request', 'Grok gateway authentication failed.'],
			['Invalid credentials', 'Grok credentials are invalid or expired.'],
			['Please run grok login --device-auth', 'Grok authentication is required.'],
		])('keeps credential remedies neutral for %s', (message, expected) => {
			const wire =
				route === 'native'
					? { type: 'error', message }
					: { jsonrpc: '2.0', id: 7, error: { code: -32000, message } };
			// The bank accepts extracted diagnostics, never a raw JSON envelope.
			expect(matchErrorPattern(patterns, JSON.stringify(wire))).toBeNull();
			const result =
				route === 'native'
					? new GrokOutputParser().detectErrorFromLine(JSON.stringify(wire))
					: matchErrorPattern(patterns, wire.error!.message);
			expect(result).toMatchObject({ type: 'auth_expired', message: expected, recoverable: true });
			expect(result?.message).not.toMatch(/grok login|\/login|sign in|log in|re-authenticate/i);
		});

		it.each([
			['API key auth is disabled', 'permission_denied', false],
			['Model is not allowed by administrator', 'permission_denied', false],
			['Policy denied the request', 'permission_denied', false],
			['HTTP 403 Forbidden', 'permission_denied', false],
			['PermissionRejected', 'permission_denied', false],
			['HookDenied', 'permission_denied', false],
			['Tool execution not allowed', 'permission_denied', false],
			['Provider refusal', 'permission_denied', false],
			['PermissionCancelled', 'unknown', false],
			['MidTurnAbort', 'unknown', false],
			['Request was canceled', 'unknown', false],
			['removedFromQueue', 'unknown', false],
			['Grok ACP transport: malformed frame', 'unknown', false],
			['Grok ACP session: process lost', 'unknown', false],
			['Grok closed without a successful terminal', 'unknown', false],
			['Context window full', 'token_exhaustion', true],
			['context_length_exceeded', 'token_exhaustion', true],
			['Prompt is too long', 'token_exhaustion', true],
			['Unknown model id', 'agent_crashed', true],
			['Failed to restore session', 'session_not_found', true],
		] as const)('prioritizes %s over incidental throttling', (message, type, recoverable) => {
			const diagnostic = `${message}; HTTP 429 rate limit exceeded; request timed out`;
			const wire =
				route === 'native'
					? { type: 'error', message: diagnostic }
					: { jsonrpc: '2.0', id: 'prompt', error: { code: -32603, message: diagnostic } };
			const result =
				route === 'native'
					? new GrokOutputParser().detectErrorFromLine(JSON.stringify(wire))
					: matchErrorPattern(patterns, wire.error!.message);
			expect(result).toMatchObject({ type, recoverable });
			expect(result?.message).not.toMatch(/grok login|sign in|log in/i);
		});
	});

	it.each(['Rate limit exceeded', 'Too many requests', 'Quota exhausted', 'Usage limit reached'])(
		'leaves reset time unknown for %s',
		(message) => {
			const result = matchErrorPattern(patterns, message);
			expect(result).toMatchObject({ type: 'rate_limited', recoverable: true });
			expect(result?.message).toContain('Reset time is unknown unless reported separately.');
		}
	);

	it.each(['Bad gateway', 'HTTP 503', 'ECONNRESET', 'fetch failed', 'Request timed out'])(
		'classifies %s without claiming completed work',
		(message) => {
			expect(matchErrorPattern(patterns, message)).toMatchObject({
				type: 'network_error',
				recoverable: true,
			});
		}
	);

	it.each(['Context window: 200000 tokens', 'Maximum context: 256000', 'context_length: 1000'])(
		'does not mistake context capacity for exhaustion: %s',
		(message) => expect(matchErrorPattern(patterns, message)).toBeNull()
	);

	it.each([
		'text',
		'thought',
		'tool_call',
		'tool_call_update',
		'end',
		'acp-answer',
		'acp-tool',
		'acp-request',
		'acp-result',
	])('ignores quoted failure phrases inside %s JSON', (kind) => {
		const quoted =
			'Invalid API key; permission denied; rate limit exceeded; resets in 2h; try again later';
		const update = {
			sessionUpdate: kind === 'acp-tool' ? 'tool_call_update' : 'agent_message_chunk',
			toolCallId: 'tool',
			status: 'completed',
			content:
				kind === 'acp-tool'
					? [{ type: 'content', content: { type: 'text', text: quoted } }]
					: { type: 'text', text: quoted },
		};
		const wire =
			kind === 'acp-result'
				? { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', text: quoted } }
				: kind.startsWith('acp-')
					? {
							jsonrpc: '2.0',
							method: 'session/update',
							...(kind === 'acp-request' ? { id: 1 } : {}),
							params: { sessionId: 'session', update },
						}
					: {
							type: kind,
							data: quoted,
							rawInput: { command: quoted },
							rawOutput: quoted,
							stopReason: 'end_turn',
						};
		const line = JSON.stringify(wire);
		expect(matchErrorPattern(patterns, line)).toBeNull();
		if (!kind.startsWith('acp-'))
			expect(new GrokOutputParser().detectErrorFromLine(line)).toBeNull();
	});

	it.each([
		'{"message":"Invalid API key',
		'  ["rate limit exceeded"]',
		'{PermissionRejected}',
		'[Request cancelled',
	])('never interprets a broken or array frame as stderr: %s', (line) => {
		expect(matchErrorPattern(patterns, line)).toBeNull();
		expect(new GrokOutputParser().detectErrorFromLine(line)).toBeNull();
	});

	it('retains only the plain diagnostic among valid and truncated JSONL', () => {
		const lines = [
			'{"type":"text","data":"PermissionRejected"}',
			'  {"type":"tool_call_update","rawOutput":"Invalid API key',
			'HTTP 503 Service unavailable',
			'["Request cancelled"]',
		].join('\r\n');
		expect(matchErrorPattern(patterns, lines)).toMatchObject({ type: 'network_error' });
		expect(stripJsonEventLines(lines, { dropMalformed: true })).toBe(
			'HTTP 503 Service unavailable\r'
		);
		// Other providers retain the default treatment of non-object/invalid JSON.
		expect(stripJsonEventLines(lines)).toContain('Invalid API key');
		expect(stripJsonEventLines(lines)).toContain('["Request cancelled"]');
	});

	describe.each(['native', 'acp'] as const)('%s settlement at the retry boundary', (route) => {
		it.each([
			['cancelled', 'cancelled', 'interrupted'],
			['refusal', 'refused', 'crashed'],
			['max_tokens', 'incomplete', 'crashed'],
			['error', 'failed', 'crashed'],
		] as const)(
			'preserves %s despite partial output and a clean exit',
			(stopReason, status, outcome) => {
				const parser = new GrokOutputParser();
				const event =
					route === 'native'
						? parser.parseJsonObject({ type: 'end', stopReason, sessionId: 'session' })!
						: new GrokAcpEventAdapter({ sessionId: 'session', turnId: 'turn' }).settle({
								stopReason,
							})[0];
				expect(event.type).toBe('error');
				expect(parser.isResultMessage(event)).toBe(false);
				expect(event.terminal?.status).toBe(status);
				const resolved = resolveTurnOutcome(
					{
						exitCode: 0,
						signal: null,
						interrupted: false,
						stderrText: '',
						stdoutText: '',
						explicitError: undefined,
						capturedAnswerText: 'Partial work',
						resultMessageSeen: true,
						terminal: event.terminal,
					},
					parser,
					{ providerId: 'grok', sessionId: 'session' }
				);
				expect(resolved.outcome).toBe(outcome);
				expect(resolved.terminal).toEqual(event.terminal);
				expect(
					classifyRetryableError({
						agentId: 'grok',
						type: 'rate_limited',
						message: 'HTTP 429; try again later',
						recoverable: true,
						terminal: resolved.terminal,
					})
				).toBeNull();
			}
		);
	});

	// Wording from agy 1.6.4. Unmatched, a used-up quota read as a crash.
	it.each([
		['Individual quota reached.', 'rate_limited'],
		['third-party quota reached', 'rate_limited'],
		['Model quota reached', 'rate_limited'],
		['You are not logged into Antigravity.', 'auth_expired'],
		['failed to generate: individual quota reached', 'rate_limited'],
		['Error: You are not logged into Antigravity.', 'auth_expired'],
		['Fixed the Model quota reached error in billing', undefined],
		['Fixed: Model quota reached error in billing', undefined],
		['Fixed: Model quota reached.', undefined],
		['Fixed: You are not logged into Antigravity shown after sign-in', undefined],
		['Fixed a bug for users who are not logged into Antigravity', undefined],
	])('classifies the agy message "%s" as %s', (message, type) => {
		expect(matchErrorPattern(getErrorPatterns('antigravity'), message)?.type).toBe(type);
	});

	it('looks for an agy notice only a short way past the error that wraps it', () => {
		const type = (gap: number) =>
			matchErrorPattern(
				getErrorPatterns('antigravity'),
				`failed ${'x'.repeat(gap)}: individual quota reached`
			)?.type;

		expect(type(150)).toBe('rate_limited');
		expect(type(300)).toBeUndefined();
	});

	it('keeps the reset time agy names, which the automatic retry waits for', () => {
		const message = (text: string) =>
			matchErrorPattern(getErrorPatterns('antigravity'), text)?.message;

		expect(
			message(
				'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h51m1s. (response may be truncated)'
			)
		).toBe('Antigravity quota reached. Resets in 2h51m1s.');
		expect(message('Individual quota reached.')).toBe(
			'Antigravity quota reached. Wait for the quota to reset and try again.'
		);
	});

	it.each(['claude-code', 'codex', 'antigravity'])(
		'preserves %s auth and throttle classification',
		(agentId) => {
			const legacy = getErrorPatterns(agentId);
			expect(matchErrorPattern(legacy, 'Authentication failed')?.type).toBe('auth_expired');
			expect(matchErrorPattern(legacy, 'Rate limit exceeded')?.type).toBe('rate_limited');
		}
	);
});
