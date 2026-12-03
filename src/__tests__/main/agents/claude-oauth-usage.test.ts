import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readCredentialsMock, fetchMock } = vi.hoisted(() => ({
	readCredentialsMock: vi.fn(),
	fetchMock: vi.fn(),
}));

vi.mock('../../../main/agents/claude-oauth', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/agents/claude-oauth')>()),
	readClaudeOAuthCredentials: readCredentialsMock,
}));

import {
	fetchClaudeOAuthUsage,
	parseClaudeOAuthUsage,
} from '../../../main/agents/claude-oauth-usage';

/** Trimmed from a live `/api/oauth/usage?cedar_ember=1` response. */
const LIVE_BODY = {
	five_hour: null,
	seven_day: { utilization: 19.0, resets_at: '2026-12-05T22:59:59.780674+00:00' },
	seven_day_opus: null,
	seven_day_sonnet: null,
	limits: [
		{ kind: 'weekly_all', percent: 19, resets_at: '2026-12-05T22:59:59+00:00', scope: null },
		{
			kind: 'weekly_scoped',
			percent: 0,
			resets_at: '2026-12-05T22:59:59.780805+00:00',
			scope: { model: { id: null, display_name: 'Fable' }, surface: null },
		},
	],
	cedar_ember: {
		eligible: true,
		ineligible_reason: null,
		at_limit: false,
		exhausted: [],
		grants: [
			{
				id: 'full-reset-2611',
				label: 'One full limit reset (November 2026)',
				resets_total: 1,
				resets_left: 1,
				ends_at: '2026-12-10T22:00:00+00:00',
				clears: ['seven_day'],
				paused: false,
				usable_now: true,
				use_requires_limit: false,
				percent_used: { seven_day: 19 },
				type: 'weekly',
				gives_back_weekly: false,
			},
		],
		next_grant_id: 'full-reset-2611',
	},
};

function jsonResponse(status: number, body: unknown): Response {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
	} as Response;
}

describe('parseClaudeOAuthUsage', () => {
	it('maps the live shape onto the snapshot windows and grants', () => {
		const usage = parseClaudeOAuthUsage(LIVE_BODY);
		expect(usage).toMatchObject({
			weekAllModels: { percent: 19, resetsAt: '2026-12-05T22:59:59.780674+00:00' },
			weekSonnetOnly: {
				percent: 0,
				resetsAt: '2026-12-05T22:59:59.780805+00:00',
				label: 'Fable',
			},
		});
		// No 5-hour window reported: no session row, never a 0% placeholder.
		expect(usage).not.toHaveProperty('session');
		expect(usage?.resetGrants?.grants.map((g) => g.id)).toEqual(['full-reset-2611']);
	});

	it('reads the 5-hour window when present and rounds utilization', () => {
		const usage = parseClaudeOAuthUsage({
			...LIVE_BODY,
			five_hour: { utilization: 42.6, resets_at: '2026-11-30T17:00:00Z' },
		});
		expect(usage?.session).toEqual({ percent: 43, resetsAt: '2026-11-30T17:00:00Z' });
	});

	it('falls back to the older seven_day_sonnet window for the model week', () => {
		const { limits: _limits, ...older } = LIVE_BODY;
		const usage = parseClaudeOAuthUsage({ ...older, seven_day_sonnet: { utilization: 7 } });
		expect(usage?.weekSonnetOnly).toEqual({ percent: 7, label: 'Sonnet only' });
	});

	it('rejects a body without the weekly window', () => {
		expect(parseClaudeOAuthUsage({ five_hour: null })).toBeNull();
		expect(parseClaudeOAuthUsage(null)).toBeNull();
	});
});

describe('fetchClaudeOAuthUsage', () => {
	const originalFetch = global.fetch;

	beforeEach(() => {
		readCredentialsMock.mockReset();
		fetchMock.mockReset();
		global.fetch = fetchMock as unknown as typeof fetch;
	});

	afterEach(() => {
		global.fetch = originalFetch;
		vi.useRealTimers();
	});

	it('reports why when no usable sign-in is stored, without a request', async () => {
		readCredentialsMock.mockResolvedValue({ ok: false, reason: 'expired' });
		await expect(fetchClaudeOAuthUsage('/Users/test/.claude')).resolves.toEqual({
			ok: false,
			reason: 'expired',
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('reads usage with the stored token', async () => {
		readCredentialsMock.mockResolvedValue({ ok: true, accessToken: 'tok' });
		fetchMock.mockResolvedValue(jsonResponse(200, LIVE_BODY));

		const result = await fetchClaudeOAuthUsage('/Users/test/.claude');

		expect(result.ok).toBe(true);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1');
		expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer tok' });
	});

	it.each([
		[401, 'rejected'],
		[403, 'rejected'],
		[500, 'http'],
	])('maps HTTP %i to %s', async (status, reason) => {
		readCredentialsMock.mockResolvedValue({ ok: true, accessToken: 'tok' });
		fetchMock.mockResolvedValue(jsonResponse(status, {}));
		await expect(fetchClaudeOAuthUsage('/k')).resolves.toEqual({ ok: false, reason, status });
	});

	it('reports a network failure as network', async () => {
		readCredentialsMock.mockResolvedValue({ ok: true, accessToken: 'tok' });
		fetchMock.mockRejectedValue(new Error('ENOTFOUND'));
		await expect(fetchClaudeOAuthUsage('/k')).resolves.toEqual({ ok: false, reason: 'network' });
	});

	it('reports a body it cannot read as malformed', async () => {
		readCredentialsMock.mockResolvedValue({ ok: true, accessToken: 'tok' });
		fetchMock.mockResolvedValue(jsonResponse(200, { unrelated: true }));
		await expect(fetchClaudeOAuthUsage('/k')).resolves.toEqual({ ok: false, reason: 'malformed' });
	});

	it('aborts and returns network when the response body never finishes arriving', async () => {
		readCredentialsMock.mockResolvedValue({ ok: true, accessToken: 'tok' });
		fetchMock.mockResolvedValue({
			ok: true,
			status: 200,
			json: () => new Promise(() => {}),
		} as Response);

		await expect(fetchClaudeOAuthUsage('/k', 15)).resolves.toEqual({
			ok: false,
			reason: 'network',
		});
	});

	it('returns network without sending an HTTP request when credential read exhausts the budget', async () => {
		vi.useFakeTimers();
		readCredentialsMock.mockImplementation(async () => {
			vi.advanceTimersByTime(1_000);
			return { ok: true, accessToken: 'tok' };
		});

		await expect(fetchClaudeOAuthUsage('/k', 1_000)).resolves.toEqual({
			ok: false,
			reason: 'network',
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('returns network without sending an HTTP request when credential read stalls past the budget', async () => {
		vi.useFakeTimers();
		readCredentialsMock.mockImplementation(() => new Promise(() => {}));

		const pending = fetchClaudeOAuthUsage('/k', 1_000);
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(pending).resolves.toEqual({ ok: false, reason: 'network' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('gives the HTTP request only the budget remaining after the credential read', async () => {
		vi.useFakeTimers();
		readCredentialsMock.mockImplementation(async () => {
			vi.advanceTimersByTime(400);
			return { ok: true, accessToken: 'tok' };
		});
		fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
			});
		});

		const pending = fetchClaudeOAuthUsage('/k', 1_000);
		await vi.advanceTimersByTimeAsync(600);
		await expect(pending).resolves.toEqual({ ok: false, reason: 'network' });
	});
});
