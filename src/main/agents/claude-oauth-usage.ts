/**
 * Read one Claude account's plan usage straight from Anthropic's OAuth usage
 * endpoint, the same call Claude Code's `/usage` and `/rate-limit-options`
 * screens make:
 *
 *   GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1
 *
 * It answers in well under a second, where the `maestro-p --status` probe
 * starts a whole Claude Code TUI and scrapes its screen. It also carries the
 * account's reset grants (`cedar_ember`), which the screen never shows.
 *
 * This is the FIRST choice, not the only one: it needs a stored, unexpired
 * claude.ai token with the profile scope (see `claude-oauth.ts`), and the
 * endpoint is internal and unversioned. Every failure resolves to
 * `{ ok: false }` so the sampler falls back to the TUI probe, which works on
 * any Claude Code version and refreshes an expired token as a side effect.
 */

import {
	parseClaudeResetGrants,
	type ClaudeResetGrantsDetail,
} from '../../shared/claudeResetGrants';
import { fetchWithBodyTimeout } from '../utils/fetchWithTimeout';
import {
	CLAUDE_API_BASE_URL,
	claudeOAuthHeaders,
	readClaudeOAuthCredentials,
	type ClaudeOAuthUnavailableReason,
} from './claude-oauth';

const USAGE_ENDPOINT = `${CLAUDE_API_BASE_URL}/api/oauth/usage?cedar_ember=1&skip_spend=1`;
export const CLAUDE_OAUTH_USAGE_DEFAULT_TIMEOUT_MS = 10_000;

export interface ClaudeOAuthUsageWindow {
	percent: number;
	resetsAt?: string;
}

export interface ClaudeOAuthUsage {
	/** The 5-hour window. Absent when the plan reports none. */
	session?: ClaudeOAuthUsageWindow;
	weekAllModels: ClaudeOAuthUsageWindow;
	/** The separately metered model window, labeled with the model's name. */
	weekSonnetOnly: ClaudeOAuthUsageWindow & { label?: string };
	/** Reset grants, when the response carried the block. */
	resetGrants?: ClaudeResetGrantsDetail;
}

export type ClaudeOAuthUsageFailure =
	| ClaudeOAuthUnavailableReason
	/** The endpoint refused the token (401/403). */
	| 'rejected'
	/** Offline, DNS, TLS, or timeout. */
	| 'network'
	/** Any other non-2xx answer. */
	| 'http'
	/** A 2xx body we could not read usage from. */
	| 'malformed';

export type ClaudeOAuthUsageResult =
	| { ok: true; usage: ClaudeOAuthUsage }
	| { ok: false; reason: ClaudeOAuthUsageFailure; status?: number };

export async function fetchClaudeOAuthUsage(
	configDirKey: string,
	timeoutMs = CLAUDE_OAUTH_USAGE_DEFAULT_TIMEOUT_MS,
	explicitConfigDir?: boolean
): Promise<ClaudeOAuthUsageResult> {
	const startedAt = Date.now();
	const credentials = await readCredentialsWithinBudget(configDirKey, explicitConfigDir, timeoutMs);
	if (credentials === 'timeout') return { ok: false, reason: 'network' };
	if (!credentials.ok) return { ok: false, reason: credentials.reason };
	const remainingMs = timeoutMs - (Date.now() - startedAt);
	if (remainingMs <= 0) return { ok: false, reason: 'network' };

	try {
		return await fetchWithBodyTimeout(
			USAGE_ENDPOINT,
			async (response) => {
				if (!response.ok) {
					return {
						ok: false,
						reason: response.status === 401 || response.status === 403 ? 'rejected' : 'http',
						status: response.status,
					};
				}

				let body: unknown;
				try {
					body = await response.json();
				} catch {
					return { ok: false, reason: 'malformed' };
				}
				const usage = parseClaudeOAuthUsage(body);
				return usage ? { ok: true, usage } : { ok: false, reason: 'malformed' };
			},
			{ headers: claudeOAuthHeaders(credentials.accessToken) },
			remainingMs
		);
	} catch {
		return { ok: false, reason: 'network' };
	}
}

/**
 * Map the response onto the snapshot's three windows. Returns null when the
 * weekly window is missing, the one reading every plan reports: a response
 * without it is not one we understand, and the TUI probe is the better answer.
 */
export function parseClaudeOAuthUsage(body: unknown): ClaudeOAuthUsage | null {
	if (!body || typeof body !== 'object') return null;
	const b = body as Record<string, unknown>;
	const weekAllModels = readWindow(b.seven_day);
	if (!weekAllModels) return null;

	const session = readWindow(b.five_hour);
	const resetGrants = parseClaudeResetGrants(b.cedar_ember);
	return {
		...(session ? { session } : {}),
		weekAllModels,
		weekSonnetOnly: readModelWeek(b),
		...(resetGrants ? { resetGrants } : {}),
	};
}

/** `{ utilization, resets_at }` to a window, or null when absent or unreadable. */
function readWindow(value: unknown): ClaudeOAuthUsageWindow | null {
	if (!value || typeof value !== 'object') return null;
	const w = value as Record<string, unknown>;
	if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
	return {
		percent: clampPercent(w.utilization),
		...(typeof w.resets_at === 'string' && w.resets_at ? { resetsAt: w.resets_at } : {}),
	};
}

/**
 * The per-model weekly window. Current responses describe it in `limits[]` as
 * a `weekly_scoped` entry naming the model (`Fable`); older ones as a
 * `seven_day_sonnet` / `seven_day_opus` window. A plan with neither gets a 0%
 * reading, which is what the `/usage` screen shows for it.
 */
function readModelWeek(b: Record<string, unknown>): ClaudeOAuthUsage['weekSonnetOnly'] {
	if (Array.isArray(b.limits)) {
		for (const entry of b.limits) {
			if (!entry || typeof entry !== 'object') continue;
			const limit = entry as Record<string, unknown>;
			if (limit.kind !== 'weekly_scoped' || typeof limit.percent !== 'number') continue;
			const scope = limit.scope as { model?: { display_name?: unknown } } | null | undefined;
			const label = scope?.model?.display_name;
			return {
				percent: clampPercent(limit.percent),
				...(typeof limit.resets_at === 'string' && limit.resets_at
					? { resetsAt: limit.resets_at }
					: {}),
				...(typeof label === 'string' && label ? { label } : {}),
			};
		}
	}
	const sonnet = readWindow(b.seven_day_sonnet);
	if (sonnet) return { ...sonnet, label: 'Sonnet only' };
	const opus = readWindow(b.seven_day_opus);
	if (opus) return { ...opus, label: 'Opus' };
	return { percent: 0 };
}

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, Math.round(value)));
}

async function readCredentialsWithinBudget(
	configDirKey: string,
	explicitConfigDir: boolean | undefined,
	timeoutMs: number
): Promise<Awaited<ReturnType<typeof readClaudeOAuthCredentials>> | 'timeout'> {
	if (timeoutMs <= 0) return 'timeout';
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			readClaudeOAuthCredentials(configDirKey, undefined, explicitConfigDir, timeoutMs),
			new Promise<'timeout'>((resolve) => {
				timer = setTimeout(() => resolve('timeout'), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
