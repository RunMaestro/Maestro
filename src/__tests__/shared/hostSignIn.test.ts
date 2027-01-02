import { describe, expect, it } from 'vitest';
import {
	buildHostLoginCommand,
	buildSignInCheckScript,
	canHostSignIn,
	isProviderSignInUrl,
	needsHostSignIn,
	parseHostSignInCommand,
	parseSignInTarget,
	parseSignInTargets,
	readAccountList,
	readSignInCheck,
	type SignInTarget,
} from '../../shared/hostSignIn';

const claude = (account: string): SignInTarget => ({
	toolType: 'claude-code',
	account,
	remoteId: 'r1',
});
const codex = (account: string): SignInTarget => ({ toolType: 'codex', account, remoteId: 'r1' });
const agy: SignInTarget = { toolType: 'antigravity', account: '.gemini', remoteId: 'r1' };

/** What a host prints, one block per target. */
function hostOutput(blocks: string[], finished = true): string {
	return [
		...blocks.map((block, index) => `@@maestro-sign-in ${index} ${block}`),
		...(finished ? ['@@maestro-sign-in end'] : []),
	].join('\n');
}

describe('sign-in targets', () => {
	it('refuses a name that is not an account directory, or could end a shell word', () => {
		for (const account of [
			'.ssh',
			'.codex',
			'../.claude',
			'.claude-$(id)',
			'.claude-a b',
			'.claude-"x"',
			'',
		]) {
			expect(parseSignInTarget(claude(account)), account).toBeNull();
		}
		expect(parseSignInTarget(claude('.claude-work'))).toEqual(claude('.claude-work'));
		expect(parseSignInTarget(agy)).toEqual(agy);
		expect(parseSignInTarget({ ...agy, account: '.gemini-work' })).toBeNull();
	});

	it('refuses a provider with no status command, and a missing host', () => {
		expect(parseSignInTarget({ ...claude('.claude'), toolType: 'grok' })).toBeNull();
		expect(parseSignInTarget({ ...claude('.claude'), remoteId: ' ' })).toBeNull();
	});

	it('reads a stored list, dropping what is damaged and what repeats', () => {
		expect(parseSignInTargets([claude('.claude'), null, claude('.claude'), codex('.x')])).toEqual([
			claude('.claude'),
		]);
		expect(parseSignInTargets('nonsense')).toEqual([]);
	});
});

describe('buildSignInCheckScript', () => {
	it('leaves the variable unset for the default account and names the others', () => {
		const script = buildSignInCheckScript([claude('.claude'), codex('.codex-work')]);
		expect(script).toContain('env -u CLAUDE_CONFIG_DIR claude auth status');
		expect(script).toContain('CODEX_HOME="$HOME/.codex-work" codex login status');
	});

	it('only asks: it never makes a directory, logs in, or prints a Keychain secret', () => {
		const script = buildSignInCheckScript([claude('.claude'), codex('.codex')]);
		expect(script).not.toMatch(/mkdir|auth login|login --|find-generic-password[^;&]* -[wg]/);
	});
});

describe('readSignInCheck', () => {
	it('reads who is signed in and when the login ends', () => {
		const status = JSON.stringify({
			loggedIn: true,
			email: 'a@example.com',
			loginExpiresAt: '2027-01-02T03:04:05Z',
		});
		expect(
			readSignInCheck([claude('.claude')], hostOutput([`ran-0 /usr/bin/claude\n${status}`]))
		).toEqual([
			{
				...claude('.claude'),
				state: 'signed-in',
				email: 'a@example.com',
				expiresAt: '2027-01-02T03:04:05.000Z',
				binaryPath: '/usr/bin/claude',
			},
		]);
	});

	it('flags a host signed in as someone else, ignoring case', () => {
		const output = hostOutput(['ran-0 /c\n{"loggedIn":true,"email":"B@example.com"}']);
		const read = (expected: string) =>
			readSignInCheck([claude('.claude')], output, [expected])[0].state;
		expect(read('a@example.com')).toBe('other-account');
		expect(read('b@example.com')).toBe('signed-in');
	});

	it('tells a locked Mac Keychain from a missing login', () => {
		const signedOut = 'ran-1 /c\n{"loggedIn":false}';
		const states = readSignInCheck(
			[claude('.claude'), claude('.claude-work')],
			hostOutput([signedOut, `${signedOut}\nmaestro-keychain-locked`])
		).map((status) => status.state);
		expect(states).toEqual(['signed-out', 'keychain-locked']);
	});

	it('does not read a Codex crash as signed out', () => {
		const states = readSignInCheck(
			[codex('.codex'), codex('.codex-a'), codex('.codex-b')],
			hostOutput(['ran-0 /c\nLogged in', 'ran-1 /c\nNot logged in', 'ran-1 /c\npanic: config'])
		).map((status) => status.state);
		expect(states).toEqual(['signed-in', 'signed-out', 'unknown']);
	});

	it('reads who agy is signed in as, and an agy too old to say as unknown', () => {
		const read = (block: string, expected?: string) =>
			readSignInCheck([agy], hostOutput([block]), [expected])[0];
		const signedIn = 'ran-0 /c\nSigned in as a@example.com (Google OAuth).';
		expect(read(signedIn, 'a@example.com')).toMatchObject({
			state: 'signed-in',
			email: 'a@example.com',
		});
		expect(read(signedIn, 'b@example.com').state).toBe('other-account');
		expect(read("ran-1 /c\nError: not signed in; run 'agy login' to sign in").state).toBe(
			'signed-out'
		);
		expect(read('ran-2 /c\nflag provided but not defined: -status').state).toBe('unknown');
	});

	it('reports a missing CLI and a missing account directory', () => {
		const states = readSignInCheck(
			[claude('.claude'), claude('.claude-work')],
			hostOutput(['not-installed', 'not-set-up /c'])
		).map((status) => status.state);
		expect(states).toEqual(['not-installed', 'not-set-up']);
	});

	it('drops a CLI path that would type keystrokes into the login terminal', () => {
		for (const path of ['/bin/claude\u0003', '/bin/\u001b[A', "/bin/cl'aude", 'claude']) {
			const [status] = readSignInCheck([codex('.codex')], hostOutput([`ran-0 ${path}\nok`]));
			expect(status.binaryPath, path).toBeUndefined();
		}
	});

	it('does not trust the last block of a run that was cut short', () => {
		const states = readSignInCheck(
			[codex('.codex'), codex('.codex-a'), codex('.codex-b')],
			hostOutput(['ran-0 /c\nLogged in', 'ran-0 /c'], false)
		).map((status) => status.state);
		expect(states).toEqual(['signed-in', 'unknown', 'unknown']);
	});
});

describe('readAccountList', () => {
	it('reads the names between the noise a login shell prints', () => {
		const output = 'Welcome\r\n@@maestro-account .claude\r\n@@maestro-account end\r\n';
		expect(readAccountList(output)).toEqual(new Set(['.claude']));
	});

	it('is no answer when the host stopped early', () => {
		expect(readAccountList('@@maestro-account .claude\n')).toBeNull();
		expect(readAccountList('')).toBeNull();
	});
});

describe('which states get a login', () => {
	it('queues only hosts with no login, and never offers one where a login works', () => {
		expect(needsHostSignIn('signed-out')).toBe(true);
		expect(needsHostSignIn('not-set-up')).toBe(true);
		expect(needsHostSignIn('other-account')).toBe(false);
		expect(needsHostSignIn('keychain-locked')).toBe(false);
		expect(canHostSignIn('other-account')).toBe(true);
		expect(canHostSignIn('keychain-locked')).toBe(true);
		for (const state of [
			'signed-in',
			'token',
			'token-exposed',
			'unknown',
			'unreachable',
			'not-installed',
		] as const) {
			expect(canHostSignIn(state), state).toBe(false);
		}
		expect(canHostSignIn(undefined)).toBe(false);
	});
});

describe('buildHostLoginCommand', () => {
	it('makes a named account directory and fills in the email', () => {
		expect(
			buildHostLoginCommand(claude('.claude-work'), {
				email: 'a@example.com',
				binaryPath: '/opt/claude',
			})
		).toBe(
			`mkdir -p "$HOME/.claude-work" && exec env CLAUDE_CONFIG_DIR="$HOME/.claude-work" '/opt/claude' auth login --email 'a@example.com'`
		);
	});

	it('uses the device-code login for Codex, which has no browser on the host', () => {
		expect(buildHostLoginCommand(codex('.codex'))).toBe(
			'exec env -u CODEX_HOME codex login --device-auth'
		);
	});

	it('sets no account variable for Antigravity, which has none', () => {
		expect(buildHostLoginCommand(agy)).toBe('exec env agy login --no-browser');
	});
});

describe('isProviderSignInUrl', () => {
	it('accepts only the HTTPS pages of the provider that is signing in', () => {
		expect(isProviderSignInUrl('claude-code', 'https://claude.ai/oauth/authorize?x=1')).toBe(true);
		expect(isProviderSignInUrl('codex', 'https://auth.openai.com/codex/device')).toBe(true);
		for (const url of [
			'http://claude.ai/oauth/authorize',
			'https://claude.ai.evil.example/oauth/authorize',
			'https://notclaude.ai/oauth/authorize',
			'https://claude.ai@evil.example/oauth/authorize',
			'https://claude.ai:8443/oauth/authorize',
			'https://other.claude.ai/oauth/authorize',
			'https://claude.ai/share/anything?next=/oauth/authorize',
			'https://claude.ai/oauth/autho',
			'https://auth.openai.com/oauth',
			'not a url',
		]) {
			expect(isProviderSignInUrl('claude-code', url), url).toBe(false);
		}
	});

	it("opens Google's shared sign-in page only when it returns to Antigravity", () => {
		const page = 'https://accounts.google.com/o/oauth2/auth?client_id=x';
		const back = `&redirect_uri=${encodeURIComponent('https://antigravity.google/oauth-callback')}`;
		const evil = `&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`;
		expect(isProviderSignInUrl('antigravity', page + back)).toBe(true);
		for (const query of ['', evil, back + evil, evil + back]) {
			expect(isProviderSignInUrl('antigravity', page + query), query).toBe(false);
		}
	});
});

describe('parseHostSignInCommand', () => {
	it('takes a target only for the actions that need one', () => {
		expect(parseHostSignInCommand({ action: 'check' })).toEqual({
			ok: true,
			request: { action: 'check' },
		});
		expect(parseHostSignInCommand({ action: 'include', target: claude('.claude') })).toEqual({
			ok: true,
			request: { action: 'include', target: claude('.claude') },
		});
		expect(parseHostSignInCommand({ action: 'include' }).ok).toBe(false);
		expect(parseHostSignInCommand({ action: 'login' }).ok).toBe(false);
	});
});
