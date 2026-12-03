import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readCredentialsMock, readIdentityMock, fetchUsageMock, fetchMock, captureMessageMock } =
	vi.hoisted(() => ({
		readCredentialsMock: vi.fn(),
		readIdentityMock: vi.fn(),
		fetchUsageMock: vi.fn(),
		fetchMock: vi.fn(),
		captureMessageMock: vi.fn(),
	}));

vi.mock('../../../main/agents/claude-oauth', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/agents/claude-oauth')>()),
	readClaudeOAuthCredentials: readCredentialsMock,
}));
vi.mock('../../../main/agents/claude-account-identity', () => ({
	readClaudeAccountIdentity: readIdentityMock,
}));
vi.mock('../../../main/agents/claude-oauth-usage', () => ({
	fetchClaudeOAuthUsage: fetchUsageMock,
}));
vi.mock('../../../main/utils/sentry', () => ({ captureMessage: captureMessageMock }));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	consumeClaudeResetGrant,
	fetchClaudeResetGrants,
} from '../../../main/agents/claude-reset-grants';

const CONFIG_DIR = '/Users/test/.claude';
const ORG = '69e417ec-08ca-417c-a435-0ae061aee8b3';

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

describe('claude-reset-grants', () => {
	const originalFetch = global.fetch;

	beforeEach(() => {
		readCredentialsMock.mockReset().mockResolvedValue({ ok: true, accessToken: 'tok' });
		readIdentityMock.mockReset().mockResolvedValue({ organizationUuid: ORG });
		fetchUsageMock.mockReset();
		fetchMock.mockReset();
		captureMessageMock.mockReset().mockResolvedValue(undefined);
		global.fetch = fetchMock as unknown as typeof fetch;
	});

	afterEach(() => {
		global.fetch = originalFetch;
		vi.useRealTimers();
	});

	describe('fetchClaudeResetGrants (READ)', () => {
		it('returns the grant block the usage read carried', async () => {
			const resetGrants = { eligible: true, atLimit: false, grants: [] };
			fetchUsageMock.mockResolvedValue({ ok: true, usage: { resetGrants } });

			const result = await fetchClaudeResetGrants(CONFIG_DIR);

			expect(fetchUsageMock).toHaveBeenCalledWith(CONFIG_DIR, undefined, undefined);
			expect(result).toEqual({ ok: true, detail: resetGrants });
		});

		it('forwards explicitConfigDir to the usage read', async () => {
			fetchUsageMock.mockResolvedValue({ ok: true, usage: { resetGrants: undefined } });
			await fetchClaudeResetGrants(CONFIG_DIR, true);
			expect(fetchUsageMock).toHaveBeenCalledWith(CONFIG_DIR, undefined, true);
		});

		it('reads an absent block as an ineligible empty list', async () => {
			fetchUsageMock.mockResolvedValue({ ok: true, usage: {} });

			expect(await fetchClaudeResetGrants(CONFIG_DIR)).toEqual({
				ok: true,
				detail: { eligible: false, atLimit: false, grants: [] },
			});
		});

		it.each([
			['missing', 'No claude.ai sign-in'],
			['expired', 'expired'],
			['scope', 'setup-token'],
			['rejected', 'claude /login'],
			['network', 'Could not reach'],
			['http', 'unexpected answer'],
		])('explains a %s failure', async (reason, text) => {
			fetchUsageMock.mockResolvedValue({ ok: false, reason });

			const result = await fetchClaudeResetGrants(CONFIG_DIR);

			expect(result.ok).toBe(false);
			expect(result.error).toContain(text);
		});
	});

	describe('consumeClaudeResetGrant (WRITE)', () => {
		it('posts the claim to the org with the caller key as request_id', async () => {
			fetchMock.mockResolvedValue(
				jsonResponse({ result: 'reset', resets_left: 0, cleared: ['seven_day'] })
			);

			const result = await consumeClaudeResetGrant({
				configDirKey: CONFIG_DIR,
				grantId: 'full-reset-2611',
				idempotencyKey: 'spend-key-1',
			});

			expect(result).toEqual({
				ok: true,
				result: 'reset',
				cleared: ['seven_day'],
				resetsLeft: 0,
				message: 'Usage limit reset.',
			});
			const [url, init] = fetchMock.mock.calls[0];
			expect(url).toBe(`https://api.anthropic.com/api/organizations/${ORG}/reset_rate_limits`);
			expect(init.method).toBe('POST');
			expect(init.headers.Authorization).toBe('Bearer tok');
			// Maestro names itself; it never borrows Claude Code's User-Agent.
			expect(init.headers['User-Agent']).toBe('Maestro');
			expect(JSON.parse(init.body)).toEqual({
				program: 'cedar_ember',
				grant_id: 'full-reset-2611',
				request_id: 'spend-key-1',
			});
		});

		it('mints a request id when the caller passes none', async () => {
			fetchMock.mockResolvedValue(jsonResponse({ result: 'reset', cleared: [] }));

			await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			const body = JSON.parse(fetchMock.mock.calls[0][1].body);
			expect(body.request_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		});

		it('treats an HTTP 200 refusal as a failure', async () => {
			fetchMock.mockResolvedValue(jsonResponse({ result: 'not_limited', resets_left: 1 }));

			const result = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(result).toMatchObject({ ok: false, result: 'not_limited', resetsLeft: 1 });
			expect(result.message).toContain('reaches a limit');
		});

		it('refuses a malformed grant id or request id before any request', async () => {
			const badGrant = await consumeClaudeResetGrant({
				configDirKey: CONFIG_DIR,
				grantId: '../../etc',
			});
			const badKey = await consumeClaudeResetGrant({
				configDirKey: CONFIG_DIR,
				grantId: 'g-1',
				idempotencyKey: 'has spaces',
			});

			expect(badGrant).toMatchObject({ ok: false, result: 'error' });
			expect(badKey).toMatchObject({ ok: false, result: 'error' });
			expect(readCredentialsMock).not.toHaveBeenCalled();
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('fails as auth_error without a usable token or an org', async () => {
			readCredentialsMock.mockResolvedValueOnce({ ok: false, reason: 'expired' });
			const noToken = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			readIdentityMock.mockResolvedValueOnce({ email: 'a@b.com' });
			const noOrg = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(noToken).toMatchObject({ ok: false, result: 'auth_error' });
			expect(noOrg).toMatchObject({ ok: false, result: 'auth_error' });
			expect(noOrg.message).toContain('no organization');
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('reports a thrown request as undecided, not failed', async () => {
			fetchMock.mockRejectedValue(new Error('socket hang up'));

			const result = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(result).toMatchObject({ ok: false, result: 'error' });
			expect(result.message).toContain('may or may not');
		});

		it.each([
			[401, 'auth_error'],
			[403, 'auth_error'],
			[429, 'rate_limited'],
			[500, 'error'],
		])('maps HTTP %s to %s', async (status, kind) => {
			fetchMock.mockResolvedValue(jsonResponse({}, status));

			const result = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(result).toMatchObject({ ok: false, result: kind });
			expect(captureMessageMock).not.toHaveBeenCalled();
		});

		it('reports an unexpected 4xx to Sentry', async () => {
			fetchMock.mockResolvedValue(jsonResponse({}, 400));

			const result = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(result.message).toContain('HTTP 400');
			expect(captureMessageMock).toHaveBeenCalledWith(
				'claude reset-grant claim refused',
				'warning',
				{ status: 400 }
			);
		});

		it('fails on an unreadable body', async () => {
			fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

			const result = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(result).toMatchObject({ ok: false, result: 'error' });
			expect(result.message).toContain('unreadable');
		});

		it('fails cleanly when the HTTP 200 body is JSON null', async () => {
			fetchMock.mockResolvedValue(jsonResponse(null, 200));

			const result = await consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });

			expect(result).toMatchObject({ ok: false, result: 'error' });
			expect(result.message).toContain('unreadable');
		});

		it('returns the undecided-spend error when the claim body stalls past CLAIM_TIMEOUT_MS', async () => {
			vi.useFakeTimers();
			fetchMock.mockResolvedValue({
				ok: true,
				status: 200,
				json: () => new Promise(() => {}),
			} as Response);

			const pending = consumeClaudeResetGrant({ configDirKey: CONFIG_DIR, grantId: 'g-1' });
			await vi.advanceTimersByTimeAsync(15_000);
			const result = await pending;

			expect(result).toMatchObject({ ok: false, result: 'error' });
			expect(result.message).toContain('may or may not');
		});
	});
});
