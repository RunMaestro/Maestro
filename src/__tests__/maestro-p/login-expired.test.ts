/**
 * @file login-expired.test.ts
 * @description Tests for src/maestro-p/login-expired.ts - reading an ended login
 * off claude's startup header and its login dialog. The screens are what claude
 * 2.1.358 draws, replayed from live captures.
 */

import { describe, expect, it } from 'vitest';

import {
	LOGIN_EXPIRED_ERROR,
	loginExpiredMessage,
	showsLoginDialog,
	showsLoginExpiredHeader,
} from '../../maestro-p/login-expired';
import { getErrorPatterns, matchErrorPattern } from '../../shared/agentErrorPatterns';

const RULE = '─'.repeat(80);
const EDITOR = [RULE, '❯', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];

function header(plan: string): string[] {
	return [
		' ▐▛███▛█   Claude Code v2.1.358',
		`▝▜██████▀  Haiku 5.5 · ${plan}`,
		' ▝▝   ▝▝   /Users/alice/project',
		'',
	];
}

const LOGIN_DIALOG = [
	'  Login',
	'',
	'  Your login expired. Sign in again to continue.',
	'',
	'  Select login method:',
	'',
	'  ❯ 1. Claude account with subscription · Individual, Team, or Enterprise',
	'    2. Anthropic Console account · API usage billing',
	'    3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI',
	'',
	'  esc to cancel',
];

const screen = (...parts: string[][]): string => parts.flat().join('\n');

describe('showsLoginExpiredHeader', () => {
	it('reads the plan slot of the startup header', () => {
		expect(showsLoginExpiredHeader(screen(header('Login expired'), EDITOR))).toBe(true);
	});

	it('reads the boxed header', () => {
		const boxed = [
			'╭─── Claude Code v2.1.358 ──────────────────╮',
			'│              Welcome back!                │',
			'│                                           │',
			'│       Haiku 5.5 · Login expired           │',
			'╰───────────────────────────────────────────╯',
		];
		expect(showsLoginExpiredHeader(screen(boxed, EDITOR))).toBe(true);
	});

	it.each(['Claude Max', 'Claude subscription', 'API Usage Billing'])('ignores %s', (plan) => {
		expect(showsLoginExpiredHeader(screen(header(plan), EDITOR))).toBe(false);
	});

	it('ignores a resumed conversation that quotes the header', () => {
		const quoted = header('Login expired').map((row) => `  ${row}`);
		expect(showsLoginExpiredHeader(screen(header('Claude Max'), quoted, EDITOR))).toBe(false);
		expect(showsLoginExpiredHeader(screen(quoted, EDITOR))).toBe(false);
	});
});

describe('showsLoginDialog', () => {
	it('reads the dialog claude opens on Enter', () => {
		expect(showsLoginDialog(screen(header('Login expired'), LOGIN_DIALOG))).toBe(true);
	});

	it('ignores a conversation that quotes the dialog above the editor', () => {
		expect(showsLoginDialog(screen(header('Claude Max'), LOGIN_DIALOG, EDITOR))).toBe(false);
	});

	it('ignores another dialog', () => {
		expect(showsLoginDialog(screen(['  Trust?', '  ❯ 1. Yes', '    2. No']))).toBe(false);
	});
});

describe('what the caller is told', () => {
	// The desktop reads the result's `error`; Cue scans stderr.
	it.each([LOGIN_EXPIRED_ERROR, `maestro-p: ${loginExpiredMessage('/Users/alice/.claude')}`])(
		'is classified as auth_expired: %s',
		(text) => {
			expect(matchErrorPattern(getErrorPatterns('claude-code'), text)?.type).toBe('auth_expired');
		}
	);
});
