/**
 * The two Claude reset-grant primitives: READ what the account holds, and WRITE
 * one back to clear its usage limit.
 *
 *   READ   GET  /api/oauth/usage?cedar_ember=1&skip_spend=1  (the `cedar_ember` block)
 *   WRITE  POST /api/organizations/{orgUuid}/reset_rate_limits
 *          <- { program: "cedar_ember", grant_id, request_id }
 *          -> { result, reason, resets_left, cleared, weekly_resets_at }
 *
 * Both are auth-bearing, so they live in main and hand the renderer only the
 * shapes in `src/shared/claudeResetGrants.ts`. Mirrors the Codex pair in
 * `codex-reset-credits.ts`.
 *
 * Two things the wire format makes easy to get wrong:
 *
 *  1. **`request_id` is the idempotency key.** It must be stable across retries
 *     of ONE logical spend, never minted per HTTP attempt, or a dropped
 *     connection could cost two resets for one click.
 *
 *  2. **A refusal is HTTP 200.** `already_used`, `not_limited`, `cooldown` and
 *     the rest arrive as a 2xx body; only `result: "reset"` means anything
 *     happened.
 */

import { randomUUID } from 'crypto';

import {
	asClaudeResetClaimResult,
	CLAUDE_RESET_GRANT_ID_PATTERN,
	CLAUDE_RESET_GRANT_PROGRAM,
	CLAUDE_RESET_REQUEST_ID_PATTERN,
	describeClaudeClaimResult,
	type ClaudeResetGrantConsumeResult,
	type ClaudeResetGrantsDetail,
} from '../../shared/claudeResetGrants';
import { fetchWithBodyTimeout } from '../utils/fetchWithTimeout';
import { logger } from '../utils/logger';
import { captureMessage } from '../utils/sentry';
import { readClaudeAccountIdentity } from './claude-account-identity';
import {
	CLAUDE_API_BASE_URL,
	claudeOAuthHeaders,
	readClaudeOAuthCredentials,
} from './claude-oauth';
import { fetchClaudeOAuthUsage, type ClaudeOAuthUsageFailure } from './claude-oauth-usage';

const LOG_CONTEXT = '[ClaudeResetGrants]';
const CLAIM_TIMEOUT_MS = 15_000;

export interface ClaudeResetGrantsReadResult {
	ok: boolean;
	detail?: ClaudeResetGrantsDetail;
	/** Ready-to-render explanation when `ok` is false. */
	error?: string;
}

/** READ: every reset grant this account holds. Resolves on every outcome. */
export async function fetchClaudeResetGrants(
	configDirKey: string,
	explicitConfigDir?: boolean
): Promise<ClaudeResetGrantsReadResult> {
	const result = await fetchClaudeOAuthUsage(configDirKey, undefined, explicitConfigDir);
	if (!result.ok) return { ok: false, error: describeReadFailure(result.reason) };
	if (!result.usage.resetGrants) {
		return { ok: true, detail: { eligible: false, atLimit: false, grants: [] } };
	}
	return { ok: true, detail: result.usage.resetGrants };
}

export interface ConsumeClaudeResetGrantOptions {
	configDirKey: string;
	grantId: string;
	/** Stable per logical spend; minted here when omitted. */
	idempotencyKey?: string;
	/** Whether CLAUDE_CONFIG_DIR was explicitly set for this dir's account. */
	explicitConfigDir?: boolean;
}

/**
 * WRITE: claim one grant, clearing the account's usage limit.
 *
 * Irreversible and finite: only ever reached from an explicit user action.
 */
export async function consumeClaudeResetGrant(
	opts: ConsumeClaudeResetGrantOptions
): Promise<ClaudeResetGrantConsumeResult> {
	const fail = (
		result: ClaudeResetGrantConsumeResult['result'],
		message?: string
	): ClaudeResetGrantConsumeResult => ({
		ok: false,
		result,
		cleared: [],
		message: message ?? describeClaudeClaimResult(result),
	});

	const requestId = opts.idempotencyKey?.trim() || randomUUID();
	if (
		!CLAUDE_RESET_GRANT_ID_PATTERN.test(opts.grantId) ||
		!CLAUDE_RESET_REQUEST_ID_PATTERN.test(requestId)
	) {
		return fail('error', 'That reset could not be identified.');
	}

	const credentials = await readClaudeOAuthCredentials(
		opts.configDirKey,
		undefined,
		opts.explicitConfigDir
	);
	if (!credentials.ok) return fail('auth_error', describeReadFailure(credentials.reason));
	const identity = await readClaudeAccountIdentity(opts.configDirKey);
	if (!identity?.organizationUuid) {
		return fail(
			'auth_error',
			'This Claude account has no organization on record. Run `claude /login` for it.'
		);
	}

	try {
		return await fetchWithBodyTimeout(
			`${CLAUDE_API_BASE_URL}/api/organizations/${encodeURIComponent(identity.organizationUuid)}/reset_rate_limits`,
			async (response) => {
				if (!response.ok) {
					if (response.status === 401 || response.status === 403) return fail('auth_error');
					if (response.status === 429) return fail('rate_limited');
					if (response.status < 500) {
						void captureMessage('claude reset-grant claim refused', 'warning', {
							status: response.status,
						});
					}
					return fail('error', `Claude reset request returned HTTP ${response.status}.`);
				}

				let raw: unknown;
				try {
					raw = await response.json();
				} catch {
					return fail('error', 'Claude returned an unreadable response to the reset.');
				}
				if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
					return fail('error', 'Claude returned an unreadable response to the reset.');
				}
				const body = raw as Record<string, unknown>;

				const result = asClaudeResetClaimResult(body.result);
				const cleared = Array.isArray(body.cleared)
					? body.cleared.filter((c): c is string => typeof c === 'string')
					: [];
				const resetsLeft =
					typeof body.resets_left === 'number' && Number.isInteger(body.resets_left)
						? body.resets_left
						: undefined;

				if (result === 'reset') {
					logger.info('Redeemed Claude reset grant', LOG_CONTEXT, {
						configDirKey: opts.configDirKey,
						cleared,
					});
					return {
						ok: true,
						result,
						cleared,
						...(resetsLeft !== undefined ? { resetsLeft } : {}),
						message: describeClaudeClaimResult(result),
					};
				}
				logger.warn('Claude reset grant was not applied', LOG_CONTEXT, {
					configDirKey: opts.configDirKey,
					result,
				});
				return {
					ok: false,
					result,
					cleared,
					...(resetsLeft !== undefined ? { resetsLeft } : {}),
					message: describeClaudeClaimResult(result),
				};
			},
			{
				method: 'POST',
				headers: claudeOAuthHeaders(credentials.accessToken, {
					'Content-Type': 'application/json',
				}),
				body: JSON.stringify({
					program: CLAUDE_RESET_GRANT_PROGRAM,
					grant_id: opts.grantId,
					request_id: requestId,
				}),
			},
			CLAIM_TIMEOUT_MS
		);
	} catch {
		// The request may have landed: the outcome is undecided, not failed.
		return fail('error');
	}
}

/** Why a read could not happen, in the user's terms. */
function describeReadFailure(reason: ClaudeOAuthUsageFailure): string {
	switch (reason) {
		case 'missing':
			return 'No claude.ai sign-in is stored for this account.';
		case 'expired':
			return 'The stored sign-in has expired. Refresh usage to renew it.';
		case 'scope':
			return 'This account signs in with a token that cannot read usage (claude setup-token).';
		case 'rejected':
			return 'Claude rejected the sign-in for this account. Run `claude /login` for it.';
		case 'network':
			return 'Could not reach Claude to read reset grants.';
		case 'http':
		case 'malformed':
		default:
			return 'Claude returned an unexpected answer for reset grants.';
	}
}
