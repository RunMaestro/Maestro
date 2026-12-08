/**
 * @file status.test.ts
 * @description Whether harness rule updates run (the setting and whether any
 * Claude Code agent's turns can reach the claude TUI), the sentence that says
 * why not, and reading a recoverable TUI failure off maestro-p's envelope.
 */

import { describe, expect, it } from 'vitest';

import {
	anyClaudeAgentUsesTui,
	HARNESS_RULE_UPDATES_DEFAULT,
	HARNESS_RULE_UPDATES_SETTING,
	HARNESS_RULES_RECOVERY_FAILURES,
	harnessRulesEffectiveState,
	harnessRulesFailureOf,
	harnessRulesInactiveText,
	type HarnessRulesAgentFields,
} from '../../../shared/harness-rules/status';

function agent(overrides: Partial<HarnessRulesAgentFields> = {}): HarnessRulesAgentFields {
	return { toolType: 'claude-code', ...overrides };
}

const localApi = agent();
const localInteractive = agent({ enableMaestroP: true, maestroPMode: 'interactive' });
const localDynamic = agent({ enableMaestroP: true, maestroPMode: 'dynamic' });
const localMaestroPPath = agent({ customPath: '/opt/maestro/maestro-p' });
const sshUnset = agent({ sessionSshRemoteConfig: { enabled: true } });
const sshDynamic = agent({
	enableMaestroP: true,
	maestroPMode: 'dynamic',
	sessionSshRemoteConfig: { enabled: true },
});
const sshExplicitApi = agent({ enableMaestroP: false, sessionSshRemoteConfig: { enabled: true } });
const sshDisabledConfig = agent({ sessionSshRemoteConfig: { enabled: false } });
const codexInteractive = agent({
	toolType: 'codex',
	enableMaestroP: true,
	maestroPMode: 'interactive',
});

describe('setting', () => {
	it('is harnessRuleUpdates, on by default', () => {
		expect(HARNESS_RULE_UPDATES_SETTING).toBe('harnessRuleUpdates');
		expect(HARNESS_RULE_UPDATES_DEFAULT).toBe(true);
	});
});

describe('anyClaudeAgentUsesTui', () => {
	it.each([
		['a local agent on interactive', localInteractive],
		['a local agent on dynamic (starts on the TUI)', localDynamic],
		['a local agent whose Path is maestro-p', localMaestroPPath],
		['an SSH agent with no token source chosen (TUI default)', sshUnset],
	])('true for %s', (_label, one) => {
		expect(anyClaudeAgentUsesTui([one])).toBe(true);
	});

	it.each([
		['a local agent with no token source chosen (API default)', localApi],
		['an SSH agent on dynamic (falls back to API)', sshDynamic],
		['an SSH agent with API chosen', sshExplicitApi],
		['an agent whose SSH config is off', sshDisabledConfig],
		['a Codex agent, whatever its fields', codexInteractive],
	])('false for %s', (_label, one) => {
		expect(anyClaudeAgentUsesTui([one])).toBe(false);
	});

	it('false for no agents, true when any one qualifies', () => {
		expect(anyClaudeAgentUsesTui([])).toBe(false);
		expect(anyClaudeAgentUsesTui([localApi, codexInteractive, sshUnset])).toBe(true);
	});
});

describe('harnessRulesEffectiveState', () => {
	it('disabled when the setting is off, even with TUI agents', () => {
		expect(harnessRulesEffectiveState(false, [localInteractive])).toEqual({
			active: false,
			reason: 'disabled',
		});
	});

	it('no-tui-agents when no Claude Code agent reaches the TUI', () => {
		expect(harnessRulesEffectiveState(true, [])).toEqual({
			active: false,
			reason: 'no-tui-agents',
		});
		expect(harnessRulesEffectiveState(true, [localApi, sshDynamic, codexInteractive])).toEqual({
			active: false,
			reason: 'no-tui-agents',
		});
	});

	it('active when one agent qualifies', () => {
		expect(harnessRulesEffectiveState(true, [localApi, localInteractive])).toEqual({
			active: true,
		});
	});
});

describe('harnessRulesInactiveText', () => {
	// U+2013 and U+2014, built from code points so this file holds neither.
	const DASHES = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);

	it('says the setting is off', () => {
		expect(harnessRulesInactiveText('disabled')).toBe('Off: harness rule updates are turned off.');
	});

	it('says no agent runs in TUI mode, and that it turns on by itself', () => {
		const text = harnessRulesInactiveText('no-tui-agents');
		expect(text).toMatch(/^Off for now: no Claude Code agent runs in TUI \(maestro-p\) mode/);
		expect(text).toContain('It turns on by itself when one does.');
	});

	it('uses no em or en dashes', () => {
		for (const reason of ['disabled', 'no-tui-agents'] as const) {
			expect(harnessRulesInactiveText(reason)).not.toMatch(DASHES);
		}
	});
});

describe('harnessRulesFailureOf', () => {
	const envelope = (overrides: Record<string, unknown> = {}) => ({
		type: 'result',
		subtype: 'error_during_execution',
		is_error: true,
		error: 'ready_timeout',
		result: 'claude never reached its input prompt',
		...overrides,
	});

	it('the recovery failures are ready_timeout, tui_exited and startup_dialog_blocked', () => {
		expect([...HARNESS_RULES_RECOVERY_FAILURES].sort()).toEqual([
			'ready_timeout',
			'startup_dialog_blocked',
			'tui_exited',
		]);
	});

	it.each(['ready_timeout', 'tui_exited', 'startup_dialog_blocked'])(
		'reads %s, on built-ins only (no serial)',
		(code) => {
			expect(harnessRulesFailureOf(envelope({ error: code }))).toEqual({
				code,
				ranWithSerial: null,
			});
		}
	);

	it('reads the serial of the pack the turn ran with', () => {
		expect(harnessRulesFailureOf(envelope({ harness_rules_serial: 7 }))).toEqual({
			code: 'ready_timeout',
			ranWithSerial: 7,
		});
	});

	it.each([1.5, '7', null, Number.NaN])('a serial of %j reads as null', (serial) => {
		expect(harnessRulesFailureOf(envelope({ harness_rules_serial: serial }))?.ranWithSerial).toBe(
			null
		);
	});

	it('trims the code', () => {
		expect(harnessRulesFailureOf(envelope({ error: ' tui_exited\n' }))?.code).toBe('tui_exited');
	});

	it.each(['rate_limited', 'auth_failed', '', 'READY_TIMEOUT'])(
		'other codes give null: %j',
		(code) => {
			expect(harnessRulesFailureOf(envelope({ error: code }))).toBeNull();
		}
	);

	it('null when the envelope is not a failed result', () => {
		expect(harnessRulesFailureOf(envelope({ is_error: false }))).toBeNull();
		expect(harnessRulesFailureOf(envelope({ is_error: 'true' }))).toBeNull();
		expect(harnessRulesFailureOf(envelope({ type: 'system' }))).toBeNull();
		expect(harnessRulesFailureOf(envelope({ error: undefined }))).toBeNull();
		expect(harnessRulesFailureOf(envelope({ error: { code: 'ready_timeout' } }))).toBeNull();
	});

	it.each([null, undefined, 'ready_timeout', 42, true])('null for %j', (value) => {
		expect(harnessRulesFailureOf(value)).toBeNull();
	});
});
