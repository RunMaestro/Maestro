/**
 * @file api-key-helper.test.ts
 * @description Tests for src/maestro-p/api-key-helper.ts - the apiKeyHelper that
 * makes the claude TUI use the caller's ANTHROPIC_API_KEY, as `claude -p` does.
 */

import { describe, expect, it } from 'vitest';

import { ENV_API_KEY_HELPER_COMMAND, withEnvApiKeyHelper } from '../../maestro-p/api-key-helper';

const posix = { platform: 'darwin' as const };
const KEY = 'sk-ant-api03-secret-value-9wAA';

function settingsValue(args: string[]): unknown {
	const at = args.indexOf('--settings');
	return at === -1 ? undefined : JSON.parse(args[at + 1]);
}

describe('withEnvApiKeyHelper', () => {
	it('adds an apiKeyHelper that reads ANTHROPIC_API_KEY when the key is set', () => {
		const args = withEnvApiKeyHelper(['--model', 'opus'], { ANTHROPIC_API_KEY: KEY }, posix);

		expect(args.slice(0, 2)).toEqual(['--model', 'opus']);
		expect(settingsValue(args)).toEqual({ apiKeyHelper: ENV_API_KEY_HELPER_COMMAND });
	});

	it('never puts the key itself in argv', () => {
		const args = withEnvApiKeyHelper([], { ANTHROPIC_API_KEY: KEY }, posix);

		expect(args.join(' ')).not.toContain(KEY);
		expect(ENV_API_KEY_HELPER_COMMAND).toContain('$ANTHROPIC_API_KEY');
	});

	it.each([
		['unset', {}],
		['empty', { ANTHROPIC_API_KEY: '' }],
		['whitespace', { ANTHROPIC_API_KEY: '   ' }],
	])('leaves args unchanged when the key is %s', (_label, env) => {
		expect(withEnvApiKeyHelper(['--model', 'opus'], env, posix)).toEqual(['--model', 'opus']);
	});

	it.each([
		['separate value', ['--settings', '{"x":1}']],
		['inline value', ['--settings={"x":1}']],
	])('keeps the caller own --settings (%s)', (_label, callerArgs) => {
		expect(withEnvApiKeyHelper(callerArgs, { ANTHROPIC_API_KEY: KEY }, posix)).toEqual(callerArgs);
	});

	it('leaves args unchanged on Windows, where the POSIX helper cannot run', () => {
		expect(withEnvApiKeyHelper([], { ANTHROPIC_API_KEY: KEY }, { platform: 'win32' })).toEqual([]);
	});

	it('does not mutate the input array', () => {
		const input = ['--model', 'opus'];
		withEnvApiKeyHelper(input, { ANTHROPIC_API_KEY: KEY }, posix);
		expect(input).toEqual(['--model', 'opus']);
	});
});
