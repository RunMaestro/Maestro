import { describe, expect, it } from 'vitest';
import { SCREEN_REDACTION_OPTIONS, passesLuhn, redactSecrets } from '../../shared/redactSecrets';

describe('redactSecrets - typed placeholders', () => {
	it.each([
		['sk- provider key', 'use sk-ABCDEFGHIJKLMNOP1234 now', 'use [REDACTED_API_KEY] now'],
		[
			'sk-proj style key with dashes',
			'k sk-proj-abcDEF1234567890xyz end',
			'k [REDACTED_API_KEY] end',
		],
		[
			'xai- key after GROK_AUTH',
			'GROK_AUTH=xai-Q9zR4tKp7LmN2vXcQ9zR4tKp',
			'GROK_AUTH=[REDACTED_API_KEY]',
		],
		[
			'bare xai- key in an error line',
			'grok refused key xai-Q9zR4tKp7LmN2vXcQ9zR4tKp (401)',
			'grok refused key [REDACTED_API_KEY] (401)',
		],
		[
			'xai- key as a JSON value',
			'{"key":"xai-Q9zR4tKp7LmN2vXcQ9zR4tKp"}',
			'{"key":"[REDACTED_API_KEY]"}',
		],
		['ghp_ token', 'tok ghp_wxyzWXYZ0123456789abcd x', 'tok [REDACTED_API_KEY] x'],
		['github_pat_ token', 'a github_pat_11ABCDEFGHIJ0123456789KL b', 'a [REDACTED_API_KEY] b'],
		['slack token', 'xoxb-1234567890-abcdefghij here', '[REDACTED_API_KEY] here'],
		['AWS access key id', 'id AKIAIOSFODNN7EXAMPLE ok', 'id [REDACTED_AWS_ACCESS_KEY] ok'],
		['AWS temporary key id', 'id ASIAIOSFODNN7EXAMPLE ok', 'id [REDACTED_AWS_ACCESS_KEY] ok'],
		[
			'Authorization header',
			'Authorization: Bearer abcdefghij1234567890',
			'Authorization: Bearer [REDACTED_BEARER_TOKEN]',
		],
		['password: value', 'password: hunter2SecretPwd', 'password: [REDACTED_SECRET]'],
		['prefixed env key', 'OPENAI_API_KEY=sk-openai-secret-key', 'OPENAI_API_KEY=[REDACTED_SECRET]'],
		['quoted value', 'api_key: "two words"', 'api_key: [REDACTED_SECRET]'],
		[
			'aws secret access key',
			'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG',
			'aws_secret_access_key = [REDACTED_SECRET]',
		],
	])('%s', (_name, input, expected) => {
		const result = redactSecrets(input);
		expect(result.text).toBe(expected);
		expect(result.redacted).toBe(true);
	});

	it('redacts a JWT', () => {
		const jwt =
			'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
		expect(redactSecrets(`cookie ${jwt} end`).text).toBe('cookie [REDACTED_SECRET] end');
	});

	it('redacts a private key block, including one cut off without an END line', () => {
		const block =
			'-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
		expect(redactSecrets(`before\n${block}\nafter`).text).toBe('before\n[REDACTED_SECRET]\nafter');
		expect(redactSecrets('x -----BEGIN PRIVATE KEY-----\nMIIEvQ').text).toBe('x [REDACTED_SECRET]');
	});

	it('redacts Luhn-valid card numbers, grouped or not', () => {
		expect(redactSecrets('card 4111 1111 1111 1111 exp').text).toBe(
			'card [REDACTED_CREDIT_CARD] exp'
		);
		expect(redactSecrets('card 4111-1111-1111-1111').text).toBe('card [REDACTED_CREDIT_CARD]');
		expect(redactSecrets('amex 378282246310005.').text).toBe('amex [REDACTED_CREDIT_CARD].');
	});

	it('leaves digit runs that fail Luhn, are too short, or are one repeated digit', () => {
		for (const clean of [
			'order 4111 1111 1111 1112',
			'phone 1-800-555-1234',
			'id 0000 0000 0000 0000',
			'build 1234567890123456789012345',
		]) {
			expect(redactSecrets(clean)).toEqual({ text: clean, redacted: false });
		}
	});

	it('leaves git SHAs alone by default and redacts hex blobs only on request', () => {
		const sha = 'commit deadbeefdeadbeefdeadbeefdeadbeefdeadbeef landed';
		expect(redactSecrets(sha).text).toBe(sha);
		expect(redactSecrets(sha, { hexBlobs: true }).text).toBe('commit [REDACTED_SECRET] landed');
	});

	it('redacts one-time codes only on request, and keeps exit and status codes', () => {
		const otp = { oneTimeCodes: true };
		expect(redactSecrets('Your verification code is 482913', otp).text).toBe(
			'Your verification code is [REDACTED_CODE]'
		);
		expect(redactSecrets('Your Uber code: 4821. Never share it.', otp).text).toBe(
			'Your Uber code: [REDACTED_CODE]. Never share it.'
		);
		expect(redactSecrets('482913 is your Instagram code', otp).text).toBe(
			'[REDACTED_CODE] is your Instagram code'
		);
		expect(redactSecrets('Use G-482913 to verify', otp).text).toBe('Use [REDACTED_CODE] to verify');
		expect(redactSecrets('Security code 482-913', otp).text).toBe('Security code [REDACTED_CODE]');
		expect(redactSecrets('Your one-time password is 482913', otp).text).toBe(
			'Your one-time password is [REDACTED_CODE]'
		);
		expect(redactSecrets('Your temporary PIN: 4829', otp).text).toBe(
			'Your temporary PIN: [REDACTED_CODE]'
		);
		expect(redactSecrets('Your device code is WDJB-MJHT', otp).text).toBe(
			'Your device code is [REDACTED_CODE]'
		);
		for (const clean of [
			'process exited with exit code 1234',
			'status code 4040',
			'zip code 94110',
			'Your status code is 4040',
			'4040 is your status code',
			'Your zip code is 94110',
			'your code is well-known',
		]) {
			expect(redactSecrets(clean, otp).text).toBe(clean);
		}
		expect(redactSecrets('Your verification code is 482913').text).toBe(
			'Your verification code is 482913'
		);
	});

	it('leaves ordinary text untouched', () => {
		const clean = 'Refactor the auth module; the sk-abcd label and token count are fine.';
		expect(redactSecrets(clean)).toEqual({ text: clean, redacted: false });
		expect(redactSecrets('')).toEqual({ text: '', redacted: false });
	});

	it('leaves xai- words that are not keys untouched', () => {
		for (const clean of [
			'pip install xai-sdk',
			'the xai-grok-cli-integration-tests branch',
			'an xai-key placeholder',
			'xai-Q9zR4tKp7LmN2vXc is short',
		]) {
			expect(redactSecrets(clean)).toEqual({ text: clean, redacted: false });
		}
	});
});

describe('redactSecrets - options', () => {
	it('placeholder replaces the whole match, key included', () => {
		expect(
			redactSecrets('the password: x1 and Bearer abcdefghij1234567890', { placeholder: '#' }).text
		).toBe('the # and #');
	});

	it('labels relabel a kind but keep the prefix', () => {
		const out = redactSecrets(
			'Authorization: Bearer abcdefghij1234567890 ghp_wxyzWXYZ0123456789abcd',
			{
				labels: { bearer: '[REDACTED]', github_token: '[REDACTED_GITHUB_TOKEN]' },
			}
		);
		expect(out.text).toBe('Authorization: Bearer [REDACTED] [REDACTED_GITHUB_TOKEN]');
	});

	it('redacts GCP, npm, Hugging Face, PyPI, PGP private key blocks, and URI credentials', () => {
		const gcpKey = 'AIzaSyD-1234567890abcdefghijklmnopqrstu';
		const npmTok = 'npm_abcdefghijklmnopqrstuvwxyz123456';
		const hfTok = 'hf_abcdefghijklmnopqrstuvwxyz123456';
		const pypiTok = 'pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTA';
		const pgpBlock =
			'-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGP1234567890==\n-----END PGP PRIVATE KEY BLOCK-----';
		const uri = 'postgres://admin:SuperSecretPass99@db.internal:5432/prod';

		expect(redactSecrets(`gcp ${gcpKey}`).text).toBe('gcp [REDACTED_API_KEY]');
		expect(redactSecrets(`npm ${npmTok}`).text).toBe('npm [REDACTED_API_KEY]');
		expect(redactSecrets(`hf ${hfTok}`).text).toBe('hf [REDACTED_API_KEY]');
		expect(redactSecrets(`pypi ${pypiTok}`).text).toBe('pypi [REDACTED_API_KEY]');
		expect(redactSecrets(`before\n${pgpBlock}\nafter`).text).toBe(
			'before\n[REDACTED_SECRET]\nafter'
		);
		expect(redactSecrets(`db ${uri} ok`).text).toBe(
			'db postgres://[REDACTED_SECRET]@db.internal:5432/prod ok'
		);
		// Empty-username URI credentials (`scheme://:password@host`)
		expect(redactSecrets('cache redis://:hunter2@localhost:6379/0 ok').text).toBe(
			'cache redis://[REDACTED_SECRET]@localhost:6379/0 ok'
		);
		// GCP API key ending with a trailing hyphen
		const gcpTrailingHyphen = `${['AIza', 'A'.repeat(34)].join('')}-`;
		expect(redactSecrets(`key ${gcpTrailingHyphen}`).text).toBe('key [REDACTED_API_KEY]');
		// Ordinary HTTPS URL with port (no @ credentials) must remain untouched
		expect(redactSecrets('visit https://example.com:8443/docs').redacted).toBe(false);

		// Long URI credentials (>128-char username and >256-char JWT-shaped password) are still redacted
		const longUser = 'u'.repeat(140);
		const longJwtPass = `eyJ${'a'.repeat(40)}.${'b'.repeat(200)}.${'c'.repeat(80)}`;
		expect(
			redactSecrets(`connect postgres://${longUser}:secretPass@db.internal:5432/prod done`).text
		).toBe('connect postgres://[REDACTED_SECRET]@db.internal:5432/prod done');
		expect(
			redactSecrets(`connect https://svc:${longJwtPass}@api.internal:8443/v1/items done`).text
		).toBe('connect https://[REDACTED_SECRET]@api.internal:8443/v1/items done');
		expect(
			redactSecrets(`connect https://${longUser}:${longJwtPass}@api.internal:8443/v1/items done`)
				.text
		).toBe('connect https://[REDACTED_SECRET]@api.internal:8443/v1/items done');
		// Password containing '@' redacts through the final '@' in the authority
		expect(redactSecrets('connect https://user:pa@ss@host.internal/path done').text).toBe(
			'connect https://[REDACTED_SECRET]@host.internal/path done'
		);
		// URL with query email but no authority credentials stays unchanged
		expect(redactSecrets('visit https://example.com:8443?email=dev@example.com').redacted).toBe(
			false
		);
		// RFC 3986 permits apostrophe in URI userinfo; passwords containing `'` are scrubbed
		expect(redactSecrets("connect https://demo:o'brienSecret@example.invalid/docs done").text).toBe(
			'connect https://[REDACTED_SECRET]@example.invalid/docs done'
		);
		expect(
			redactSecrets(`connect "postgres://svc:pa'ss'word@db.internal:5432/prod" done`).text
		).toBe('connect "postgres://[REDACTED_SECRET]@db.internal:5432/prod" done');
		// Single-quoted URL without credentials still terminates at closing quote without eating later '@'
		expect(redactSecrets("url='https://example.com:8443',email='dev@example.com'").redacted).toBe(
			false
		);
		// Single-quoted URL WITH credentials still redacts credentials cleanly
		expect(redactSecrets("url='https://demo:secretPass@example.invalid/docs'").text).toBe(
			"url='https://[REDACTED_SECRET]@example.invalid/docs'"
		);
		// Single-quoted URL with apostrophe(s) inside userinfo/password redacts full password without eating past closing quote
		expect(redactSecrets("connect 'https://demo:pa'ss@example.invalid/docs' done").text).toBe(
			"connect 'https://[REDACTED_SECRET]@example.invalid/docs' done"
		);
		expect(redactSecrets("connect 'https://demo:pa'ss'word@example.invalid/docs' done").text).toBe(
			"connect 'https://[REDACTED_SECRET]@example.invalid/docs' done"
		);
		expect(redactSecrets("connect 'https://demo:pa'@example.invalid/docs' done").text).toBe(
			"connect 'https://[REDACTED_SECRET]@example.invalid/docs' done"
		);
		expect(
			redactSecrets("connect 'https://demo:pa'ss@host.invalid:8443',email='dev@example.com'").text
		).toBe("connect 'https://[REDACTED_SECRET]@host.invalid:8443',email='dev@example.com'");
		expect(redactSecrets("{'https://example.com:8443':'dev@example.com'}").redacted).toBe(false);
	});
});

describe('redactSecrets - passwords in prose (prosePasswords)', () => {
	it.each([
		[
			'The password for all three files is: juniper-meadow-amber59',
			'The password for all three files is: [REDACTED_SECRET]',
		],
		['my password is hunter2.', 'my password is [REDACTED_SECRET].'],
		["the passphrase was 'blue horse'", 'the passphrase was [REDACTED_SECRET]'],
		['PW = Tr0ub4dor&3', 'PW = [REDACTED_SECRET]'],
		['password for the VPN: s3cret!x', 'password for the VPN: [REDACTED_SECRET]'],
	])('redacts %j', (input, expected) => {
		expect(redactSecrets(input, SCREEN_REDACTION_OPTIONS).text).toBe(expected);
	});

	it.each([
		'Your password is incorrect.',
		'The password is case-sensitive',
		'Your password was changed',
		'The password reset link is: https://example.com/reset?x=1',
	])('leaves prose about a password alone: %j', (input) => {
		expect(redactSecrets(input, SCREEN_REDACTION_OPTIONS)).toEqual({
			text: input,
			redacted: false,
		});
	});

	it('is off by default, so prompts and logs keep their prose', () => {
		const input = 'The password for all three files is: juniper-meadow-amber59';
		expect(redactSecrets(input).text).toBe(input);
	});
});

describe('passesLuhn', () => {
	it('validates known numbers', () => {
		expect(passesLuhn('4111111111111111')).toBe(true);
		expect(passesLuhn('4111111111111112')).toBe(false);
		expect(passesLuhn('41x1')).toBe(false);
	});
});

describe('redactSecrets - adversarial input stays linear (ReDoS)', () => {
	const K = 64 * 1024;
	const adversarial: Record<string, string> = {
		'hyphen chain': 'a-'.repeat(K / 2),
		'hyphen chain ending in a key name': `${'a-'.repeat(K / 2)}password`,
		'underscore chain': 'a_'.repeat(K / 2),
		'repeated eyJ- (JWT starts)': 'eyJ-'.repeat(K / 4),
		'JWT-like dotted runs': 'eyJaaaaaaaaaa.'.repeat(Math.floor(K / 14)),
		'repeated sk-': 'sk-'.repeat(Math.floor(K / 3)),
		'repeated xoxb-': 'xoxb-'.repeat(Math.floor(K / 5)),
		'repeated xai-': 'xai-'.repeat(K / 4),
		'xai- before one long word': `xai-${'a'.repeat(K)}-`,
		'repeated Bearer': 'Bearer '.repeat(Math.floor(K / 7)),
		'PEM header parts': '-----BEGIN A '.repeat(Math.floor(K / 13)),
		'unterminated PEM headers': '-----BEGIN PRIVATE KEY-----'.repeat(Math.floor(K / 27)),
		'spaced digits': '1 '.repeat(K / 2),
		'dashed digits': '1-'.repeat(K / 2),
		'repeated token=': 'token='.repeat(K / 6),
		'hex-ish hyphen chain': 'ab-'.repeat(Math.floor(K / 3)),
		'one long word': 'a'.repeat(K),
		'your-word chain': 'your code '.repeat(K / 10),
		'code with no digits': 'verification code '.repeat(K / 18),
		'digits before is your': '1234 is your '.repeat(K / 13),
		'repeated URI cred prefix': '://user:pass'.repeat(Math.floor(K / 12)),
		'repeated PGP header': '-----BEGIN PGP PRIVATE KEY BLOCK-----'.repeat(Math.floor(K / 37)),
		'password with no value': 'password for the '.repeat(Math.floor(K / 17)),
		'repeated password is': 'password is '.repeat(Math.floor(K / 12)),
	};

	// A linear pass over 64 KB takes about 20 ms on a laptop and about 60 ms on
	// a loaded Windows CI runner, so a tight wall-clock budget fails there
	// without any regression. A pattern that backtracks quadratically takes
	// seconds at this size, which is what this guards against.
	const BUDGET_MS = 1000;

	it.each(Object.entries(adversarial))(`%s redacts in under ${BUDGET_MS} ms`, (_name, input) => {
		const start = performance.now();
		redactSecrets(input, { hexBlobs: true, ...SCREEN_REDACTION_OPTIONS });
		expect(performance.now() - start).toBeLessThan(BUDGET_MS);
	});
});
