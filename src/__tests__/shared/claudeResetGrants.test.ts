import { describe, expect, it } from 'vitest';

import {
	asClaudeResetClaimResult,
	countClaudeResetGrants,
	describeClaudeClaimResult,
	describeClaudeGrantSpend,
	isClaimableGrant,
	listedClaudeResetGrants,
	nextClaudeGrantToSpend,
	parseClaudeResetGrants,
	type ClaudeResetGrant,
	type ClaudeResetGrantsDetail,
} from '../../shared/claudeResetGrants';

/** One grant as the live `cedar_ember` block sends it. */
const LIVE_GRANT = {
	id: 'full-reset-2611',
	label: 'One full limit reset (November 2026)',
	resets_total: 1,
	resets_left: 1,
	starts_at: '2026-11-01T00:00:00Z',
	ends_at: '2026-12-31T00:00:00Z',
	clears: ['seven_day', 'five_hour'],
	paused: false,
	usable_now: true,
	use_requires_limit: false,
	percent_used: { seven_day: 19, five_hour: 0 },
	type: 'full',
	gives_back_weekly: false,
};

function grant(overrides: Partial<ClaudeResetGrant> = {}): ClaudeResetGrant {
	return {
		id: 'g-1',
		label: 'Reset',
		resetsTotal: 1,
		resetsLeft: 1,
		clears: ['seven_day'],
		paused: false,
		usableNow: true,
		useRequiresLimit: false,
		percentUsed: { seven_day: 50 },
		givesBackWeekly: false,
		...overrides,
	};
}

function detail(grants: ClaudeResetGrant[], extra: Partial<ClaudeResetGrantsDetail> = {}) {
	return { eligible: true, atLimit: false, grants, ...extra };
}

describe('parseClaudeResetGrants', () => {
	it('maps the live block to camelCase', () => {
		const parsed = parseClaudeResetGrants({
			eligible: true,
			ineligible_reason: null,
			at_limit: false,
			grants: [LIVE_GRANT],
			next_grant_id: 'full-reset-2611',
			weekly_resets_at: '2026-12-05T22:59:59Z',
		});

		expect(parsed).toEqual({
			eligible: true,
			atLimit: false,
			grants: [
				{
					id: 'full-reset-2611',
					label: 'One full limit reset (November 2026)',
					resetsTotal: 1,
					resetsLeft: 1,
					startsAt: '2026-11-01T00:00:00Z',
					endsAt: '2026-12-31T00:00:00Z',
					clears: ['seven_day', 'five_hour'],
					paused: false,
					usableNow: true,
					useRequiresLimit: false,
					percentUsed: { seven_day: 19, five_hour: 0 },
					type: 'full',
					givesBackWeekly: false,
				},
			],
			nextGrantId: 'full-reset-2611',
			weeklyResetsAt: '2026-12-05T22:59:59Z',
		});
	});

	it('returns undefined when there is no block or eligibility is missing', () => {
		expect(parseClaudeResetGrants(undefined)).toBeUndefined();
		expect(parseClaudeResetGrants(null)).toBeUndefined();
		expect(parseClaudeResetGrants({ grants: [LIVE_GRANT] })).toBeUndefined();
	});

	it('keeps the ineligible reason the surface gate reports', () => {
		expect(
			parseClaudeResetGrants({ eligible: false, ineligible_reason: 'surface', grants: [] })
		).toEqual({ eligible: false, ineligibleReason: 'surface', atLimit: false, grants: [] });
	});

	it('drops grants that could never be claimed', () => {
		const parsed = parseClaudeResetGrants({
			eligible: true,
			grants: [
				{ ...LIVE_GRANT, id: 'Bad Id!' },
				{ ...LIVE_GRANT, id: 'no-count', resets_left: -1 },
				{ ...LIVE_GRANT, id: 'ok' },
			],
		});
		expect(parsed?.grants.map((g) => g.id)).toEqual(['ok']);
	});

	it('defaults use_requires_limit to true and drops out-of-range percents', () => {
		const { use_requires_limit: _omit, ...withoutFlag } = LIVE_GRANT;
		const parsed = parseClaudeResetGrants({
			eligible: true,
			grants: [{ ...withoutFlag, percent_used: { seven_day: 140, five_hour: 'x', other: 30 } }],
		});
		expect(parsed?.grants[0].useRequiresLimit).toBe(true);
		expect(parsed?.grants[0].percentUsed).toEqual({ other: 30 });
	});

	it('ignores a next-grant pointer that names no parsed grant', () => {
		const parsed = parseClaudeResetGrants({
			eligible: true,
			grants: [LIVE_GRANT],
			next_grant_id: 'missing',
		});
		expect(parsed?.nextGrantId).toBeUndefined();
	});
});

describe('countClaudeResetGrants', () => {
	it('is zero for an ineligible or absent block', () => {
		expect(countClaudeResetGrants(undefined)).toEqual({ available: 0, usableNow: 0 });
		expect(countClaudeResetGrants({ ...detail([grant()]), eligible: false })).toEqual({
			available: 0,
			usableNow: 0,
		});
	});

	it('skips paused and expired grants in available, and excludes cooldowns from usableNow', () => {
		const now = Date.parse('2026-12-01T12:00:00Z');
		const counts = countClaudeResetGrants(
			detail([
				grant({ id: 'a', resetsLeft: 2 }),
				grant({ id: 'b', usableNow: false }),
				grant({ id: 'c', paused: true, resetsLeft: 5 }),
				grant({ id: 'd', endsAt: '2026-12-01T11:00:00Z', resetsLeft: 3 }),
			]),
			now
		);
		expect(counts).toEqual({ available: 3, usableNow: 2 });

		const duringCooldown = countClaudeResetGrants(
			detail([grant({ id: 'a', resetsLeft: 2 })], { cooldownUntil: '2026-12-01T13:00:00Z' }),
			now
		);
		expect(duringCooldown).toEqual({ available: 2, usableNow: 0 });
	});
});

describe('isClaimableGrant', () => {
	it('needs resets left, unpaused, usable now, unexpired, and outside cooldown', () => {
		const now = Date.parse('2026-12-01T12:00:00Z');
		expect(isClaimableGrant(grant(), now)).toBe(true);
		expect(isClaimableGrant(grant({ resetsLeft: 0 }), now)).toBe(false);
		expect(isClaimableGrant(grant({ paused: true }), now)).toBe(false);
		expect(isClaimableGrant(grant({ usableNow: false }), now)).toBe(false);
		expect(isClaimableGrant(grant({ endsAt: '2026-12-01T12:00:00Z' }), now)).toBe(false);
		expect(isClaimableGrant(grant(), now, '2026-12-01T13:00:00Z')).toBe(false);
	});
});

describe('listedClaudeResetGrants / nextClaudeGrantToSpend', () => {
	const SELECTION_NOW = Date.parse('2026-12-01T12:00:00Z');
	const late = grant({ id: 'late', endsAt: '2027-02-01T00:00:00Z' });
	const soon = grant({ id: 'soon', endsAt: '2026-12-10T00:00:00Z' });
	const forever = grant({ id: 'forever' });
	const spent = grant({ id: 'spent', resetsLeft: 0 });

	it('lists grants with resets left, soonest to lapse first, non-lapsing last', () => {
		expect(listedClaudeResetGrants(detail([forever, late, spent, soon])).map((g) => g.id)).toEqual([
			'soon',
			'late',
			'forever',
		]);
	});

	it('spends the server-named grant when it is claimable', () => {
		expect(
			nextClaudeGrantToSpend(detail([soon, late], { nextGrantId: 'late' }), SELECTION_NOW)?.id
		).toBe('late');
	});

	it('falls back to the soonest-to-lapse claimable grant regardless of wall-clock date', () => {
		const blocked = grant({ id: 'blocked', usableNow: false, endsAt: '2026-12-02T00:00:00Z' });
		expect(
			nextClaudeGrantToSpend(
				detail([late, blocked, soon], { nextGrantId: 'blocked' }),
				SELECTION_NOW
			)?.id
		).toBe('soon');
		expect(nextClaudeGrantToSpend(undefined, SELECTION_NOW)).toBeUndefined();
	});
});

describe('describeClaudeGrantSpend', () => {
	const NOW = Date.parse('2026-12-01T12:00:00Z');

	it('refuses during a cooldown', () => {
		const spend = describeClaudeGrantSpend(grant(), NOW, '2026-12-01T13:00:00Z');
		expect(spend).toMatchObject({ verdict: 'unavailable', canSpend: false });
	});

	it('ignores a cooldown that has passed', () => {
		expect(describeClaudeGrantSpend(grant(), NOW, '2026-12-01T11:00:00Z').verdict).toBe(
			'effective'
		);
	});

	it('names the at-limit rule for a grant that needs a limit', () => {
		const spend = describeClaudeGrantSpend(
			grant({ usableNow: false, useRequiresLimit: true }),
			NOW
		);
		expect(spend.canSpend).toBe(false);
		expect(spend.reason).toContain('reaches a limit');
	});

	it('is unknown when no cleared window has a reading', () => {
		expect(describeClaudeGrantSpend(grant({ percentUsed: {} }), NOW)).toMatchObject({
			verdict: 'unknown',
			canSpend: true,
		});
		expect(
			describeClaudeGrantSpend(
				grant({ clears: ['seven_day', 'five_hour'], percentUsed: { seven_day: 0 } }),
				NOW
			)
		).toMatchObject({
			verdict: 'unknown',
			canSpend: true,
		});
		expect(describeClaudeGrantSpend(grant({ endsAt: '2026-12-01T11:59:59Z' }), NOW)).toMatchObject({
			verdict: 'unavailable',
			canSpend: false,
		});
	});

	it('is wasteful when every cleared window is empty', () => {
		expect(describeClaudeGrantSpend(grant({ percentUsed: { seven_day: 0 } }), NOW)).toMatchObject({
			verdict: 'wasteful',
			canSpend: true,
		});
	});

	it('is effective when an empty window still gives back the weekly allowance', () => {
		expect(
			describeClaudeGrantSpend(grant({ percentUsed: { seven_day: 0 }, givesBackWeekly: true }), NOW)
				.verdict
		).toBe('effective');
	});
});

describe('claim results', () => {
	it('narrows unknown results to unavailable', () => {
		expect(asClaudeResetClaimResult('reset')).toBe('reset');
		expect(asClaudeResetClaimResult('cooldown')).toBe('cooldown');
		expect(asClaudeResetClaimResult('something_new')).toBe('unavailable');
		expect(asClaudeResetClaimResult(undefined)).toBe('unavailable');
	});

	it('describes every outcome', () => {
		expect(describeClaudeClaimResult('reset')).toBe('Usage limit reset.');
		expect(describeClaudeClaimResult('error')).toContain('may or may not');
		expect(describeClaudeClaimResult('unavailable')).toContain('not available');
	});
});
