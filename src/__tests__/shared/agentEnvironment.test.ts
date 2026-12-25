/**
 * Tests for shared/agentEnvironment - the three-layer env merge and the
 * secret masking that goes with displaying it.
 */

import { describe, it, expect } from 'vitest';
import {
	conductorEnvReport,
	envSourceLabel,
	isEnvRecord,
	isSecretEnvKey,
	maskEnvRecords,
	maskEnvValue,
	maskEnvVarValues,
	resolveAgentEnvironment,
	isBlankEnvValue,
	isBlankEnvKey,
	isEnvVarSet,
	isValidEnvVarName,
	stripBlankEnvVars,
	applyEnvVarMerges,
	withKeptEnvVars,
	hostEnvironmentNote,
	resolveHostedAgentEnvironment,
} from '../../shared/agentEnvironment';

describe('resolveAgentEnvironment', () => {
	it('returns an empty list when no layer sets anything', () => {
		expect(resolveAgentEnvironment({})).toEqual([]);
	});

	it('applies precedence: session over global, with the provider layer replaced', () => {
		const resolved = resolveAgentEnvironment({
			global: { MODEL: 'global' },
			agent: { MODEL: 'provider' },
			session: { MODEL: 'session' },
		});

		expect(resolved).toEqual([
			{ key: 'MODEL', value: 'session', source: 'session', shadowedBy: ['global'] },
		]);
	});

	it('lets a lower layer win when higher layers are silent', () => {
		const resolved = resolveAgentEnvironment({ global: { A: '1' }, session: {} });
		expect(resolved).toEqual([{ key: 'A', value: '1', source: 'global', shadowedBy: [] }]);
	});

	it('reports the provider layer when only global is overridden', () => {
		const [entry] = resolveAgentEnvironment({
			global: { URL: 'a' },
			agent: { URL: 'b' },
		});
		expect(entry).toMatchObject({ value: 'b', source: 'agent', shadowedBy: ['global'] });
	});

	// The spawner hands a process the agent's own vars OR the provider's, never
	// both, so a provider key the agent does not set must not appear.
	it('drops the provider layer once the agent has a vars record, even an empty one', () => {
		const resolved = resolveAgentEnvironment({
			global: { A: '1' },
			agent: { B: '2' },
			session: { C: '3' },
		});
		expect(resolved.map((e) => e.key)).toEqual(['A', 'C']);
		expect(resolveAgentEnvironment({ agent: { B: '2' }, session: {} })).toEqual([]);
	});

	it('layers the provider set over global when the agent has no vars record', () => {
		const resolved = resolveAgentEnvironment({ global: { A: '1' }, agent: { B: '2' } });
		expect(resolved.map((e) => e.key)).toEqual(['A', 'B']);
	});

	// `FOO=` is a real setting that blanks a lower layer, not an absent one.
	it('keeps an empty-string override', () => {
		const [entry] = resolveAgentEnvironment({
			global: { TOKEN: 'set' },
			session: { TOKEN: '' },
		});
		expect(entry).toMatchObject({ value: '', source: 'session', shadowedBy: ['global'] });
	});

	it('sorts by key so the list is stable between renders', () => {
		const resolved = resolveAgentEnvironment({ global: { Z: '1', A: '2', M: '3' } });
		expect(resolved.map((e) => e.key)).toEqual(['A', 'M', 'Z']);
	});
});

describe('isSecretEnvKey', () => {
	it('flags credential-shaped keys', () => {
		for (const key of [
			'ANTHROPIC_API_KEY',
			'OPENAI_TOKEN',
			'MY_SECRET',
			'DB_PASSWORD',
			'AWS_CREDENTIAL_FILE',
			'CLAUDE_CODE_OAUTH_TOKEN',
		]) {
			expect(isSecretEnvKey(key), key).toBe(true);
		}
	});

	it('leaves configuration keys visible', () => {
		for (const key of ['ANTHROPIC_BASE_URL', 'NODE_ENV', 'PATH', 'MAESTRO_PROFILE', 'HTTP_PROXY']) {
			expect(isSecretEnvKey(key), key).toBe(false);
		}
	});

	// These match the secret pattern but name a mode or a path. Masking them
	// would hide exactly what the user opened this view to check.
	it('exempts keys that describe a credential rather than being one', () => {
		expect(isSecretEnvKey('CLAUDE_AUTH_TYPE')).toBe(false);
		expect(isSecretEnvKey('SSH_KEY_PATH')).toBe(false);
		expect(isSecretEnvKey('MY_TOKEN_PATH')).toBe(false);
		// ...but the token itself is still a secret.
		expect(isSecretEnvKey('MY_AUTH_TOKEN')).toBe(true);
	});

	it('is case-insensitive', () => {
		expect(isSecretEnvKey('anthropic_api_key')).toBe(true);
	});

	it.each([
		'GROK_AUTH',
		'GROK_MODELS_BASE_URL',
		'GROK_CLI_CHAT_PROXY_BASE_URL',
		'GROK_XAI_API_BASE_URL',
	])('treats %s as an opaque credential, including lowercase names', (key) => {
		expect(isSecretEnvKey(key)).toBe(true);
		expect(isSecretEnvKey(key.toLowerCase())).toBe(true);
		expect(maskEnvValue('synthetic-sensitive-tail', key.toLowerCase())).toBe('••••••••');
	});

	it('keeps ordinary Grok configuration visible without broadening URL masking', () => {
		for (const key of ['GROK_HOME', 'GROK_MODEL', 'ANTHROPIC_BASE_URL', 'NODE_ENV']) {
			expect(isSecretEnvKey(key), key).toBe(false);
		}
	});
});

describe('maskEnvValue', () => {
	it('keeps a distinguishing tail on a long value', () => {
		const masked = maskEnvValue('sk-ant-api03-abcdefghijklmnop');
		expect(masked.endsWith('mnop')).toBe(true);
		expect(masked).not.toContain('sk-ant');
	});

	it('masks a short value entirely', () => {
		expect(maskEnvValue('abc123')).toBe('••••••');
		expect(maskEnvValue('abc123')).not.toContain('a');
	});

	it('never renders as blank for an empty value', () => {
		expect(maskEnvValue('')).toBe('•');
	});

	it.each([
		'{"accessToken":"synthetic-access","refreshToken":"synthetic-refresh-tail"}',
		'{"accessToken":"synthetic-malformed-tail',
		'synthetic-opaque-non-json-tail',
	])('hides the entire inline bundle without exposing its suffix: %s', (value) => {
		const masked = maskEnvValue(value, 'GROK_AUTH');
		expect(masked).toBe('••••••••');
		expect(masked).not.toContain(value.slice(-4));
	});

	describe.each(['GROK_MODELS_BASE_URL', 'GROK_CLI_CHAT_PROXY_BASE_URL', 'GROK_XAI_API_BASE_URL'])(
		'%s gateway masking',
		(key) => {
			it.each([
				'https://synthetic-user:synthetic-password@gateway.invalid/v1',
				'https://gateway.invalid/v1?credential=synthetic-query-tail',
				'https://gateway.invalid/synthetic-private-path-tail',
				'https://[malformed/synthetic-malformed-tail',
				'https://gateway.invalid/v1',
			])('keeps userinfo, query, path and malformed URL content opaque: %s', (value) => {
				const masked = maskEnvValue(value, key);
				expect(masked).toBe('••••••••');
				expect(masked).not.toContain(value.slice(-4));
			});
		}
	);

	describe.each([
		'GROK_AUTH',
		'GROK_MODELS_BASE_URL',
		'GROK_CLI_CHAT_PROXY_BASE_URL',
		'GROK_XAI_API_BASE_URL',
	])('%s empty and short values', (key) => {
		it.each(['', 'x', ' \t '])('remains wholly masked for %j', (value) => {
			expect(maskEnvValue(value, key)).toBe('••••••••');
		});
	});

	it.each(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'])(
		'preserves legacy secret tails when the caller supplies %s',
		(key) => {
			expect(maskEnvValue('synthetic-provider-key-abcd', key)).toBe('••••••••abcd');
			expect(maskEnvValue('short', key)).toBe('•••••');
			expect(maskEnvValue('', key)).toBe('•');
		}
	);
});

describe('maskEnvVarValues', () => {
	const vars = {
		NPM_TOKEN: 'npm_synthetic0123456789abcdefghijklmnopqrst',
		HF_TOKEN: 'hf_synthetic0123456789abcdefghijklmnopqrstuv',
		MY_API: 'https://internal.synthetic.invalid/v2?key=synthetic-query-secret',
		EDITOR: 'vim',
	};

	it('masks every value and keeps every name, secret-looking or not', () => {
		const masked = maskEnvVarValues(vars);

		expect(Object.keys(masked)).toEqual(['NPM_TOKEN', 'HF_TOKEN', 'MY_API', 'EDITOR']);
		expect(masked.NPM_TOKEN).toBe(`[redacted, ${vars.NPM_TOKEN.length} chars]`);
		expect(masked.HF_TOKEN).toBe(`[redacted, ${vars.HF_TOKEN.length} chars]`);
		expect(masked.MY_API).toBe(`[redacted, ${vars.MY_API.length} chars]`);
		expect(masked.EDITOR).toBe('[redacted, 3 chars]');
	});

	it('leaves no fragment of any value in the result', () => {
		const text = JSON.stringify(maskEnvVarValues(vars));

		for (const value of Object.values(vars)) {
			expect(text).not.toContain(value);
			// No tail either: the last four characters are as much a leak as the head.
			expect(text).not.toContain(value.slice(-4));
		}
	});

	it('shows no tail of a short secret, unlike maskEnvValue', () => {
		// Nine characters is over maskEnvValue's eight-character cutoff, so it would ship four of nine.
		expect(maskEnvValue('hunter123', 'DB_PASSWORD')).toBe('••••••••r123');
		expect(maskEnvVarValues({ DB_PASSWORD: 'hunter123' })).toEqual({
			DB_PASSWORD: '[redacted, 9 chars]',
		});
	});

	it('reports an empty value as set but empty', () => {
		expect(maskEnvVarValues({ FOO: '' })).toEqual({ FOO: '[redacted, 0 chars]' });
	});

	it('masks a value that is not a string without a length', () => {
		const masked = maskEnvVarValues({ PORT: 8080, NESTED: { token: 'x' }, NOTHING: null });

		expect(masked).toEqual({ PORT: '[redacted]', NESTED: '[redacted]', NOTHING: '[redacted]' });
	});

	it('returns a new object and leaves the input alone', () => {
		const input = { NPM_TOKEN: 'npm_synthetic' };
		const masked = maskEnvVarValues(input);

		expect(masked).not.toBe(input);
		expect(input).toEqual({ NPM_TOKEN: 'npm_synthetic' });
	});

	it('returns an empty record for an empty record', () => {
		expect(maskEnvVarValues({})).toEqual({});
	});
});

describe('isEnvRecord', () => {
	const record = { NPM_TOKEN: 'npm_synthetic' };

	it.each([
		'shellEnvVars',
		'shellEnvVarsDisabled',
		'customEnvVars',
		'customEnvVarsDisabled',
		'remoteEnv',
		'remoteEnvDisabled',
		'env',
		'environment',
		'CUSTOMENVVARS',
		'CustomEnvVarsDisabled',
	])('is true for a plain object under %s', (key) => {
		expect(isEnvRecord(key, record)).toBe(true);
	});

	it('is true for an empty record and for an object with no prototype', () => {
		expect(isEnvRecord('customEnvVars', {})).toBe(true);
		expect(isEnvRecord('customEnvVars', Object.assign(Object.create(null), record))).toBe(true);
	});

	it.each(['model', 'customPath', 'customArgs', 'envelope', 'environmentName', 'envName', ''])(
		'is false for a plain object under %j: the name does not say env',
		(key) => {
			expect(isEnvRecord(key, record)).toBe(false);
		}
	);

	it.each([
		['a string', 'production'],
		['an array', ['A=1']],
		['null', null],
		['undefined', undefined],
		['a number', 8080],
		['a boolean', true],
	])('is false for %s under a name that says env', (_label, value) => {
		expect(isEnvRecord('env', value)).toBe(false);
		expect(isEnvRecord('customEnvVars', value)).toBe(false);
	});
});

describe('maskEnvRecords', () => {
	const customEnvVars = {
		NPM_TOKEN: 'npm_synthetic0123456789abcdefghijklmnopqrst',
		HF_TOKEN: 'hf_synthetic0123456789abcdefghijklmnopqrstuv',
		MY_API: 'https://internal.synthetic.invalid/v2?key=synthetic-query-secret',
		EDITOR: 'vim',
	};
	const masked = {
		NPM_TOKEN: `[redacted, ${customEnvVars.NPM_TOKEN.length} chars]`,
		HF_TOKEN: `[redacted, ${customEnvVars.HF_TOKEN.length} chars]`,
		MY_API: `[redacted, ${customEnvVars.MY_API.length} chars]`,
		EDITOR: '[redacted, 3 chars]',
	};

	it('masks an env record in an agent config and leaves every other field as it is', () => {
		const config = {
			model: 'gpt-4',
			customPath: '/usr/local/bin/claude',
			customEnvVars,
			customEnvVarsDisabled: { PARKED: 'parked-synthetic' },
		};

		expect(maskEnvRecords(config)).toEqual({
			model: 'gpt-4',
			customPath: '/usr/local/bin/claude',
			customEnvVars: masked,
			customEnvVarsDisabled: { PARKED: '[redacted, 16 chars]' },
		});
	});

	it('masks env records nested in objects and arrays, whatever holds them', () => {
		const settings = {
			shellEnvVars: customEnvVars,
			sshRemotes: [
				{ name: 'box', port: 22, remoteEnv: { DB_URL: 'postgres://u:p@h/db' } },
				{ name: 'other', remoteEnvDisabled: { OLD: 'old-synthetic' } },
			],
			deep: { a: { b: { env: { X: 'deep-synthetic' } } } },
		};

		expect(maskEnvRecords(settings)).toEqual({
			shellEnvVars: masked,
			sshRemotes: [
				{ name: 'box', port: 22, remoteEnv: { DB_URL: '[redacted, 19 chars]' } },
				{ name: 'other', remoteEnvDisabled: { OLD: '[redacted, 13 chars]' } },
			],
			deep: { a: { b: { env: { X: '[redacted, 14 chars]' } } } },
		});
	});

	it('leaves no value, and no tail of one, anywhere in the result', () => {
		const text = JSON.stringify(maskEnvRecords({ customEnvVars, nested: { env: customEnvVars } }));

		for (const value of Object.values(customEnvVars)) {
			expect(text).not.toContain(value);
			expect(text).not.toContain(value.slice(-4));
		}
		// The names are the point: support can see what is set.
		for (const name of Object.keys(customEnvVars)) expect(text).toContain(name);
	});

	it('masks a bare value by the key it is stored under', () => {
		expect(maskEnvRecords(customEnvVars, 'customEnvVars')).toEqual(masked);
		expect(maskEnvRecords(customEnvVars, 'customEnvVarsDisabled')).toEqual(masked);
		// A name that does not say env is not a record, and a record is not guessed from its shape.
		expect(maskEnvRecords(customEnvVars, 'model')).toEqual(customEnvVars);
		expect(maskEnvRecords(customEnvVars)).toEqual(customEnvVars);
	});

	it('does not mask a string, array or null that merely sits under an env name', () => {
		expect(maskEnvRecords({ env: 'production', customEnvVars: null, envVars: ['A=1'] })).toEqual({
			env: 'production',
			customEnvVars: null,
			envVars: ['A=1'],
		});
	});

	it('returns a copy and leaves the input, nested records included, untouched', () => {
		const config = {
			model: 'gpt-4',
			customEnvVars: { ...customEnvVars },
			list: [{ env: { A: 'a' } }],
		};
		const before = JSON.stringify(config);

		const result = maskEnvRecords(config) as typeof config;

		expect(result).not.toBe(config);
		expect(result.customEnvVars).not.toBe(config.customEnvVars);
		expect(JSON.stringify(config)).toBe(before);
	});

	it('copies a config with nothing to mask, without sharing its nested objects', () => {
		const config = { model: 'gpt-4', options: { theme: 'dark' }, tags: ['a', 'b'] };

		const result = maskEnvRecords(config) as typeof config;

		expect(result).toEqual(config);
		expect(result).not.toBe(config);
		expect(result.options).not.toBe(config.options);
		expect(result.tags).not.toBe(config.tags);
	});

	it('works on a frozen input', () => {
		const config = Object.freeze({ customEnvVars: Object.freeze({ ...customEnvVars }) });

		expect(maskEnvRecords(config)).toEqual({ customEnvVars: masked });
	});

	it('masks a record with no prototype', () => {
		const bare = Object.assign(Object.create(null), { NPM_TOKEN: 'npm_synthetic' });

		expect(maskEnvRecords({ customEnvVars: bare })).toEqual({
			customEnvVars: { NPM_TOKEN: '[redacted, 13 chars]' },
		});
	});

	it('passes primitives and objects that are not plain through as they are', () => {
		const when = new Date(0);
		const map = new Map([['A', 'a']]);

		expect(maskEnvRecords('text')).toBe('text');
		expect(maskEnvRecords(42)).toBe(42);
		expect(maskEnvRecords(null)).toBeNull();
		expect(maskEnvRecords(undefined)).toBeUndefined();
		const result = maskEnvRecords({ when, map }) as { when: Date; map: Map<string, string> };
		expect(result.when).toBe(when);
		expect(result.map).toBe(map);
	});
});

describe('resolveHostedAgentEnvironment', () => {
	it('lists only the agent own variables, and names the host layers it lacks', () => {
		const hosted = resolveHostedAgentEnvironment({ MODEL: 'opus' });
		expect(hosted.vars).toEqual([
			{ key: 'MODEL', value: 'opus', source: 'session', shadowedBy: [] },
		]);
		expect(hosted.hostLayers).toEqual(['global']);
	});

	it('names both the global and the provider layers when the agent has no record', () => {
		const hosted = resolveHostedAgentEnvironment(undefined);
		expect(hosted.vars).toEqual([]);
		expect(hosted.hostLayers).toEqual(['global', 'agent']);
	});
});

describe('hostEnvironmentNote', () => {
	it('says whose layers are missing, in the order the host adds them', () => {
		expect(hostEnvironmentNote('tome', ['global', 'agent'])).toBe(
			'Runs on tome, which adds its own Global and Provider variables. They are not known here.'
		);
	});
});

describe('envSourceLabel', () => {
	it('names each layer distinctly', () => {
		const labels = (['global', 'agent', 'session', 'gateway'] as const).map(envSourceLabel);
		expect(new Set(labels).size).toBe(4);
		expect(labels).toEqual(['Global', 'Provider', 'This agent', 'Local Models gateway']);
	});
});

describe('resolveAgentEnvironment: the gateway layer', () => {
	const gateway = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787' };

	it('reports the gateway as the source, over a global value it shadows', () => {
		const resolved = resolveAgentEnvironment({
			global: { ANTHROPIC_BASE_URL: 'https://global.example.com' },
			session: { OTHER: 'x' },
			gateway,
		});

		expect(resolved.find((entry) => entry.key === 'ANTHROPIC_BASE_URL')).toEqual({
			key: 'ANTHROPIC_BASE_URL',
			value: 'http://127.0.0.1:8787',
			source: 'gateway',
			shadowedBy: ['global'],
		});
	});

	it("leaves the variable to the agent's own value when it sets one", () => {
		const resolved = resolveAgentEnvironment({
			session: { ANTHROPIC_BASE_URL: 'https://mine.example.com' },
			gateway,
		});

		expect(resolved).toEqual([
			{
				key: 'ANTHROPIC_BASE_URL',
				value: 'https://mine.example.com',
				source: 'session',
				shadowedBy: [],
			},
		]);
	});

	it('yields to the provider-level value only while the agent has no vars of its own', () => {
		const agent = { ANTHROPIC_BASE_URL: 'https://provider.example.com' };

		expect(resolveAgentEnvironment({ agent, gateway })[0].source).toBe('agent');
		// An agent record, even an empty one, replaces the provider-level set.
		expect(resolveAgentEnvironment({ agent, session: {}, gateway })[0].source).toBe('gateway');
	});

	it('applies over a blank value, which is an absence and not a choice', () => {
		const resolved = resolveAgentEnvironment({ session: { ANTHROPIC_BASE_URL: ' ' }, gateway });

		expect(resolved[0]).toMatchObject({ source: 'gateway', shadowedBy: ['session'] });
	});
});

describe('isEnvVarSet', () => {
	it('is true only for a real value', () => {
		expect(isEnvVarSet({ A: 'x' }, 'A')).toBe(true);
		expect(isEnvVarSet({ A: '  ' }, 'A')).toBe(false);
		expect(isEnvVarSet({ A: 'x' }, 'B')).toBe(false);
		expect(isEnvVarSet(undefined, 'A')).toBe(false);
	});
});

describe('stripBlankEnvVars', () => {
	it('drops blank and whitespace-only values, keeps everything else', () => {
		expect(
			stripBlankEnvVars({
				CLAUDE_CONFIG_DIR: '',
				PADDED: '   ',
				KEPT: 'value',
				KEPT_WITH_SPACE: ' value ',
			})
		).toEqual({ KEPT: 'value', KEPT_WITH_SPACE: ' value ' });
	});

	it('returns an empty object for undefined input', () => {
		expect(stripBlankEnvVars(undefined)).toEqual({});
	});

	it('drops an UNNAMED row even when it carries a value', () => {
		// A row the user gave a value to before naming it. `env[''] = 'x'` is a
		// variable no child can read, and Windows rejects the empty name outright.
		expect(stripBlankEnvVars({ '': 'orphan', KEPT: 'value' })).toEqual({ KEPT: 'value' });
	});

	it('does not mutate its input', () => {
		const input = { A: '', B: 'b' };
		stripBlankEnvVars(input);
		expect(input).toEqual({ A: '', B: 'b' });
	});

	it('classifies blanks the same way isBlankEnvValue does', () => {
		expect(isBlankEnvValue('')).toBe(true);
		expect(isBlankEnvValue('\t ')).toBe(true);
		expect(isBlankEnvValue('0')).toBe(false);
	});
});

describe('resolveAgentEnvironment vs stripBlankEnvVars', () => {
	it('keeps blanks in the reported config even though the spawner drops them', () => {
		// The two answer different questions: what did the user CONFIGURE (shown in
		// the env viewer) versus what gets EXPORTED to the child.
		const resolved = resolveAgentEnvironment({ session: { CLAUDE_CONFIG_DIR: '' } });
		expect(resolved).toHaveLength(1);
		expect(resolved[0].value).toBe('');
		expect(stripBlankEnvVars({ CLAUDE_CONFIG_DIR: '' })).toEqual({});
	});
});

describe('isBlankEnvKey', () => {
	it('treats an empty or whitespace-only name as unnamed', () => {
		expect(isBlankEnvKey('')).toBe(true);
		expect(isBlankEnvKey('   ')).toBe(true);
	});

	it('treats any real name as named', () => {
		expect(isBlankEnvKey('A')).toBe(false);
		expect(isBlankEnvKey('CLAUDE_CONFIG_DIR')).toBe(false);
	});
});

describe('isValidEnvVarName', () => {
	it('accepts portable names', () => {
		expect(isValidEnvVarName('OPENAI_API_KEY')).toBe(true);
		expect(isValidEnvVarName('_private')).toBe(true);
		expect(isValidEnvVarName('a1')).toBe(true);
	});

	it('rejects names a shell cannot export', () => {
		expect(isValidEnvVarName('')).toBe(false);
		expect(isValidEnvVarName('1KEY')).toBe(false);
		expect(isValidEnvVarName('MY-KEY')).toBe(false);
		expect(isValidEnvVarName('MY KEY')).toBe(false);
		expect(isValidEnvVarName('$KEY')).toBe(false);
	});
});

describe('applyEnvVarMerges', () => {
	const merges = { DOC: (current: string | undefined) => `${current ?? 'none'}+added` };

	it('builds each variable from the value the record carries', () => {
		const env: Record<string, string | undefined> = { DOC: 'mine', OTHER: 'kept' };

		applyEnvVarMerges(env, merges);

		expect(env).toEqual({ DOC: 'mine+added', OTHER: 'kept' });
	});

	it('builds on the fallback when the record does not set the variable, or sets it blank', () => {
		for (const own of [undefined, '', '  ']) {
			const env: Record<string, string | undefined> = { DOC: own };

			applyEnvVarMerges(env, merges, { DOC: 'beneath' });

			expect(env.DOC).toBe('beneath+added');
		}
	});

	it('hands the merge nothing when no layer has a value', () => {
		const env: Record<string, string | undefined> = {};

		applyEnvVarMerges(env, merges, { DOC: '' });

		expect(env.DOC).toBe('none+added');
	});

	it('leaves the record alone when there is nothing to merge', () => {
		const env = { DOC: 'mine' };

		applyEnvVarMerges(env, undefined);

		expect(env).toEqual({ DOC: 'mine' });
	});
});

describe('conductorEnvReport', () => {
	it('gives the values of plain names and only the names of secret ones', () => {
		const report = conductorEnvReport({ CLAUDE_CONFIG_DIR: '~/.work', API_TOKEN: 'sk-1', N: 3 });
		expect(report).toEqual({
			customEnvVars: { CLAUDE_CONFIG_DIR: '~/.work' },
			customEnvVarsWithheld: ['API_TOKEN', 'N'],
		});
		expect(JSON.stringify(report)).not.toContain('sk-1');
	});

	it('says the env was read even when the agent has none', () => {
		expect(conductorEnvReport(undefined)).toEqual({ customEnvVarsWithheld: [] });
	});
});

describe('withKeptEnvVars', () => {
	const current = { A: '1', GONE: 'x', HIDDEN: 'h', API_TOKEN: 'sk-1' };

	it('keeps the named vars and every secret one the writer did not mention', () => {
		// API_TOKEN is not in the list: it was added after the writer read the record.
		expect(withKeptEnvVars({ A: '2' }, current, ['HIDDEN'])).toEqual({
			A: '2',
			HIDDEN: 'h',
			API_TOKEN: 'sk-1',
		});
	});

	it('lets the writer replace a var it names', () => {
		expect(withKeptEnvVars({ API_TOKEN: 'sk-2' }, current, ['API_TOKEN'])).toEqual({
			API_TOKEN: 'sk-2',
		});
	});

	it('clears the record only when nothing is kept', () => {
		expect(withKeptEnvVars(null, { A: '1' }, [])).toBeNull();
		expect(withKeptEnvVars(null, current, [])).toEqual({ API_TOKEN: 'sk-1' });
	});
});
