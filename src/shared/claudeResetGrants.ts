/**
 * Claude usage-limit reset grants: the shape of the thing, and the rules for
 * spending one.
 *
 * Anthropic grants Claude plans a small number of limit resets (a monthly
 * weekly reset, launch promotions, tenure bonuses). Claude Code exposes them in
 * its `/rate-limit-options` screen under the program name `cedar_ember`. Two
 * primitives back the whole feature, both in
 * `src/main/agents/claude-reset-grants.ts`:
 *
 *   READ   GET  https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1
 *               -> { five_hour, seven_day, ..., cedar_ember: { grants: [...] } }
 *   WRITE  POST https://api.anthropic.com/api/organizations/{org}/reset_rate_limits
 *               <- { program: "cedar_ember", grant_id, request_id }
 *               -> { result, reason, resets_left, cleared, weekly_resets_at }
 *
 * The READ is the same call that carries the plan's usage percentages, so the
 * usage sampler gets the grant inventory for free (see `claude-oauth-usage.ts`).
 *
 * This module is pure and import-free so both processes can share the types and
 * the spend rules. The auth-bearing HTTP lives in main and never crosses IPC.
 *
 * Unlike Codex credits, each grant names the windows it clears and reports how
 * full each of them is (`percent_used`), so "would this reset change anything?"
 * is answered per grant rather than by an account-wide applicable count.
 */

/** Program id Claude Code sends with every claim. */
export const CLAUDE_RESET_GRANT_PROGRAM = 'cedar_ember';

/** Grant ids Claude Code accepts. Anything else is refused before it is sent. */
export const CLAUDE_RESET_GRANT_ID_PATTERN = /^[a-z0-9_-]{1,40}$/;

/** Claim request ids Claude Code accepts (also the idempotency key). */
export const CLAUDE_RESET_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** What kind of reset a grant performs, as the API names it. */
export type ClaudeResetGrantType = 'session' | 'weekly' | 'full';

/** One reset grant. */
export interface ClaudeResetGrant {
	/** Opaque id, the `grant_id` the claim takes. */
	id: string;
	/** Display label, e.g. `One full limit reset (November 2026)`. */
	label: string;
	resetsTotal: number;
	resetsLeft: number;
	/** ISO timestamp the grant becomes usable. */
	startsAt?: string;
	/** ISO timestamp the grant lapses. Absent means it does not lapse. */
	endsAt?: string;
	/** Usage windows a claim clears, e.g. `seven_day`. */
	clears: string[];
	paused: boolean;
	/** Whether a claim would be accepted right now. */
	usableNow: boolean;
	/** True when the grant can only be spent while the account is at a limit. */
	useRequiresLimit: boolean;
	/** How full each window the grant clears is, 0-100, keyed by window name. */
	percentUsed: Record<string, number>;
	type?: ClaudeResetGrantType;
	/** True when spending this grant also restores the weekly allowance. */
	givesBackWeekly: boolean;
	/** Server's reason code when the grant cannot be used right now. */
	unavailableReason?: string;
}

/** The whole `cedar_ember` block. */
export interface ClaudeResetGrantsDetail {
	/** False when the account's plan has no reset program at all. */
	eligible: boolean;
	ineligibleReason?: string;
	/** True while the account is at a usage limit. */
	atLimit: boolean;
	grants: ClaudeResetGrant[];
	/** The grant the server would spend next, when it names one. */
	nextGrantId?: string;
	weeklyResetsAt?: string;
	/** While set and in the future, claims are refused with `cooldown`. */
	cooldownUntil?: string;
}

/** The inventory count that rides every usage snapshot. */
export interface ClaudeResetGrantCounts {
	/** Resets left across every unpaused grant. */
	available: number;
	/** Resets that a claim would accept right now. */
	usableNow: number;
}

/** The server's verdict on a claim. */
export type ClaudeResetClaimResult =
	| 'reset'
	| 'already_used'
	| 'not_limited'
	| 'cooldown'
	| 'ineligible'
	| 'unavailable';

/** Outcome of a claim attempt, ready for a surface to report. */
export interface ClaudeResetGrantConsumeResult {
	/** True only when the server confirms the reset happened. */
	ok: boolean;
	/** The server's result, or a local failure kind. */
	result: ClaudeResetClaimResult | 'auth_error' | 'rate_limited' | 'error';
	/** Usage windows the claim cleared. */
	cleared: string[];
	/** Resets left on the grant afterwards, when the server says. */
	resetsLeft?: number;
	/** Human-readable outcome, ready to render. */
	message?: string;
}

const CLAIM_RESULTS: readonly ClaudeResetClaimResult[] = [
	'reset',
	'already_used',
	'not_limited',
	'cooldown',
	'ineligible',
	'unavailable',
];

/** Narrow the server's `result` field; anything unknown is `unavailable`, as Claude Code does. */
export function asClaudeResetClaimResult(value: unknown): ClaudeResetClaimResult {
	return CLAIM_RESULTS.includes(value as ClaudeResetClaimResult)
		? (value as ClaudeResetClaimResult)
		: 'unavailable';
}

/**
 * Parse the `cedar_ember` block of a usage response.
 *
 * Field-by-field tolerant, like Claude Code's own parser: the block is an
 * internal, unversioned shape, and one renamed field must cost that field, not
 * the account's whole grant list. A grant without a valid id is dropped (it
 * could never be claimed). Returns undefined when there is no block at all.
 */
export function parseClaudeResetGrants(raw: unknown): ClaudeResetGrantsDetail | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const block = raw as Record<string, unknown>;
	if (typeof block.eligible !== 'boolean') return undefined;

	const grants: ClaudeResetGrant[] = [];
	for (const entry of Array.isArray(block.grants) ? block.grants : []) {
		const grant = parseGrant(entry);
		if (grant) grants.push(grant);
	}
	const nextGrantId = readString(block.next_grant_id);

	return {
		eligible: block.eligible,
		...(readString(block.ineligible_reason)
			? { ineligibleReason: readString(block.ineligible_reason) }
			: {}),
		atLimit: block.at_limit === true,
		grants,
		// Only trust a next-grant pointer that names a grant we actually parsed.
		...(nextGrantId && grants.some((g) => g.id === nextGrantId) ? { nextGrantId } : {}),
		...(readString(block.weekly_resets_at)
			? { weeklyResetsAt: readString(block.weekly_resets_at) }
			: {}),
		...(readString(block.cooldown_until)
			? { cooldownUntil: readString(block.cooldown_until) }
			: {}),
	};
}

function parseGrant(entry: unknown): ClaudeResetGrant | null {
	if (!entry || typeof entry !== 'object') return null;
	const r = entry as Record<string, unknown>;
	const id = typeof r.id === 'string' ? r.id : '';
	if (!CLAUDE_RESET_GRANT_ID_PATTERN.test(id)) return null;
	const resetsLeft = readCount(r.resets_left);
	if (resetsLeft === undefined) return null;

	const percentUsed: Record<string, number> = {};
	if (r.percent_used && typeof r.percent_used === 'object') {
		for (const [window, value] of Object.entries(r.percent_used as Record<string, unknown>)) {
			if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) {
				percentUsed[window] = value;
			}
		}
	}
	const type =
		r.type === 'session' || r.type === 'weekly' || r.type === 'full' ? r.type : undefined;

	return {
		id,
		label: readString(r.label) ?? 'Usage reset',
		resetsTotal: readCount(r.resets_total) ?? resetsLeft,
		resetsLeft,
		...(readString(r.starts_at) ? { startsAt: readString(r.starts_at) } : {}),
		...(readString(r.ends_at) ? { endsAt: readString(r.ends_at) } : {}),
		clears: Array.isArray(r.clears)
			? r.clears.filter((c): c is string => typeof c === 'string')
			: [],
		paused: r.paused === true,
		usableNow: r.usable_now === true,
		// Claude Code defaults this to true: unknown means "only at a limit".
		useRequiresLimit: r.use_requires_limit !== false,
		percentUsed,
		...(type ? { type } : {}),
		givesBackWeekly: r.gives_back_weekly === true,
		...(readString(r.unavailable_reason)
			? { unavailableReason: readString(r.unavailable_reason) }
			: {}),
	};
}

/** Inventory counts for the usage snapshot. */
export function countClaudeResetGrants(
	detail: ClaudeResetGrantsDetail | undefined,
	nowMs = Date.now()
): ClaudeResetGrantCounts {
	if (!detail?.eligible) return { available: 0, usableNow: 0 };
	let available = 0;
	let usableNow = 0;
	for (const grant of detail.grants) {
		if (grant.paused || isExpiredGrant(grant, nowMs)) continue;
		available += grant.resetsLeft;
		if (isClaimableGrant(grant, nowMs, detail.cooldownUntil)) usableNow += grant.resetsLeft;
	}
	return { available, usableNow };
}

/** Whether a claim for this grant would be accepted right now. */
export function isClaimableGrant(
	grant: ClaudeResetGrant,
	nowMs = Date.now(),
	cooldownUntil?: string
): boolean {
	return (
		grant.resetsLeft > 0 &&
		!grant.paused &&
		grant.usableNow &&
		!isExpiredGrant(grant, nowMs) &&
		!isCoolingDown(cooldownUntil, nowMs)
	);
}

/** Grants with resets left, soonest-to-lapse first so the perishable one goes first. */
export function listedClaudeResetGrants(
	detail: ClaudeResetGrantsDetail | undefined
): ClaudeResetGrant[] {
	if (!detail?.eligible) return [];
	return detail.grants.filter((g) => g.resetsLeft > 0 && !g.paused).sort(compareByEnd);
}

/**
 * Which grant to spend when the caller did not name one: the server's own
 * `next_grant_id` when it is claimable, otherwise the soonest-to-lapse
 * claimable grant.
 */
export function nextClaudeGrantToSpend(
	detail: ClaudeResetGrantsDetail | undefined,
	nowMs = Date.now()
): ClaudeResetGrant | undefined {
	const claimable = listedClaudeResetGrants(detail).filter((g) =>
		isClaimableGrant(g, nowMs, detail?.cooldownUntil)
	);
	return claimable.find((g) => g.id === detail?.nextGrantId) ?? claimable[0];
}

function isExpiredGrant(grant: ClaudeResetGrant, nowMs: number): boolean {
	const endsMs = parseIsoMs(grant.endsAt);
	return endsMs !== null && endsMs <= nowMs;
}

function isCoolingDown(cooldownUntil: string | undefined, nowMs: number): boolean {
	const cooldownMs = parseIsoMs(cooldownUntil);
	return cooldownMs !== null && cooldownMs > nowMs;
}

function compareByEnd(a: ClaudeResetGrant, b: ClaudeResetGrant): number {
	const aMs = parseIsoMs(a.endsAt);
	const bMs = parseIsoMs(b.endsAt);
	if (aMs === null && bMs === null) return 0;
	if (aMs === null) return 1;
	if (bMs === null) return -1;
	return aMs - bMs;
}

/** How a claim would go, and whether it is worth doing. Same verdicts as Codex. */
export type ClaudeGrantSpendVerdict = 'unavailable' | 'effective' | 'wasteful' | 'unknown';

export interface ClaudeGrantSpendDescription {
	verdict: ClaudeGrantSpendVerdict;
	/** True when a surface may offer the control at all. */
	canSpend: boolean;
	/** One sentence naming the outcome or the obstacle. Always present. */
	reason: string;
}

/**
 * The single place the spend rules are decided for one grant, so the button,
 * its confirmation dialog, and any automation cannot disagree.
 *
 * `wasteful` still allows the spend (the user's grant, their call); it buys an
 * honest confirmation. Automation must refuse anything but `effective`.
 */
export function describeClaudeGrantSpend(
	grant: ClaudeResetGrant,
	nowMs: number,
	cooldownUntil?: string
): ClaudeGrantSpendDescription {
	if (isCoolingDown(cooldownUntil, nowMs)) {
		return {
			verdict: 'unavailable',
			canSpend: false,
			reason: 'Resets are cooling down on this account. Try again later.',
		};
	}
	if (isExpiredGrant(grant, nowMs)) {
		return {
			verdict: 'unavailable',
			canSpend: false,
			reason: 'This reset has expired.',
		};
	}
	if (!isClaimableGrant(grant, nowMs, cooldownUntil)) {
		return {
			verdict: 'unavailable',
			canSpend: false,
			reason: grant.useRequiresLimit
				? 'This reset can only be used once the account reaches a limit.'
				: 'This reset cannot be used right now.',
		};
	}
	const rawReadings = grant.clears.map((window) => grant.percentUsed[window]);
	const numericReadings = rawReadings.filter((p): p is number => typeof p === 'number');
	if (numericReadings.some((p) => p > 0)) {
		return {
			verdict: 'effective',
			canSpend: true,
			reason: 'Redeeming clears this account’s usage limit immediately.',
		};
	}
	if (rawReadings.length === 0 || numericReadings.length < rawReadings.length) {
		return {
			verdict: 'unknown',
			canSpend: true,
			reason: 'Cannot tell how much of the limit this reset would give back.',
		};
	}
	if (!grant.givesBackWeekly) {
		return {
			verdict: 'wasteful',
			canSpend: true,
			reason: 'Nothing this reset clears is in use yet. The reset would be spent for nothing.',
		};
	}
	return {
		verdict: 'effective',
		canSpend: true,
		reason: 'Redeeming clears this account’s usage limit immediately.',
	};
}

/** Name a claim outcome in the user's terms. */
export function describeClaudeClaimResult(result: ClaudeResetGrantConsumeResult['result']): string {
	switch (result) {
		case 'reset':
			return 'Usage limit reset.';
		case 'already_used':
			return 'That reset was already used.';
		case 'not_limited':
			return 'This reset can only be used once the account reaches a limit.';
		case 'cooldown':
			return 'Resets are cooling down on this account. Try again later.';
		case 'ineligible':
			return 'This account is not eligible for limit resets.';
		case 'auth_error':
			return 'Claude rejected the sign-in for this account. Run `claude /login` for it.';
		case 'rate_limited':
			return 'Too many requests. Try again in a minute.';
		case 'error':
			return 'The reset request failed. It may or may not have been spent.';
		case 'unavailable':
		default:
			return 'That reset is not available right now.';
	}
}

function parseIsoMs(iso: string | undefined): number | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function readString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function readCount(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
