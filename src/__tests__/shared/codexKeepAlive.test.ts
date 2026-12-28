import { describe, expect, it } from 'vitest';

import {
	buildCodexLoginAgeScript,
	codexKeepAliveEnabled,
	isCodexLoginEnded,
	readCodexLoginAges,
} from '../../shared/codexKeepAlive';

describe('codexKeepAliveEnabled', () => {
	it('is on for a Codex agent until it is switched off, and never on for another provider', () => {
		expect(codexKeepAliveEnabled({ toolType: 'codex' })).toBe(true);
		expect(codexKeepAliveEnabled({ toolType: 'codex', codexKeepAlive: true })).toBe(true);
		expect(codexKeepAliveEnabled({ toolType: 'codex', codexKeepAlive: false })).toBe(false);
		expect(codexKeepAliveEnabled({ toolType: 'claude-code', codexKeepAlive: true })).toBe(false);
	});
});

describe('buildCodexLoginAgeScript', () => {
	it('expands the home folder on the host and quotes everything else', () => {
		const script = buildCodexLoginAgeScript([undefined, '~/.codex-work', "/srv/it's; rm -rf"]);
		expect(script).toContain('_d="${CODEX_HOME:-$HOME/.codex}"');
		expect(script).toContain('_d="$HOME/.codex-work"');
		expect(script).toContain(`_d='/srv/it'\\''s; rm -rf'`);
	});

	it('never prints what is in the login file', () => {
		expect(buildCodexLoginAgeScript([undefined])).not.toMatch(/\b(cat|head|grep|sed|jq)\b/);
	});
});

describe('readCodexLoginAges', () => {
	it('reads the logins that exist, by position, past a login banner', () => {
		const files = readCodexLoginAges(
			[
				'Welcome',
				'@@maestro-codex-login 0 60',
				'/home/u/.codex',
				'/home/u/.codex/auth.json',
				'@@maestro-codex-login 2 700000',
				'/home/u/.codex-b',
				'/home/u/.codex/auth.json',
				'',
			].join('\n')
		);
		expect([...files]).toEqual([
			[0, { dir: '/home/u/.codex', path: '/home/u/.codex/auth.json', ageMs: 60_000 }],
			[2, { dir: '/home/u/.codex-b', path: '/home/u/.codex/auth.json', ageMs: 700_000_000 }],
		]);
	});

	it('drops an entry cut short', () => {
		expect(readCodexLoginAges('@@maestro-codex-login 0 60\n/home/u/.codex').size).toBe(0);
	});
});

describe('isCodexLoginEnded', () => {
	it('tells a refused login from a failure to reach OpenAI', () => {
		expect(
			isCodexLoginEnded(
				'account/read failed: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.'
			)
		).toBe(true);
		expect(isCodexLoginEnded('account/read: no response in 30000ms')).toBe(false);
		expect(isCodexLoginEnded('error sending request for url')).toBe(false);
	});
});
