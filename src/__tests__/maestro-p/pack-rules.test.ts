/**
 * @file pack-rules.test.ts
 * @description The downloaded Harness Rules in scripts/harness-rules/rules.source.json
 * (what the publisher signs into the pack), each read against the dialog that
 * made it, through the same dialog readers maestro-p answers with. One case per
 * rule, built from dialog rows only.
 */

import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import {
	readDialogSelection,
	readDialogShape,
	readDialogTargetDirection,
} from '../../maestro-p/dialog-shape';
import type { HarnessRuleWire } from '../../shared/harness-rules/contract';
import {
	looseHeadingRegex,
	parseHarnessRule,
	ruleAppliesTo,
	type HarnessDialogRule,
} from '../../shared/harness-rules/rules';

const SOURCE = path.join(__dirname, '../../../scripts/harness-rules/rules.source.json');
const source = JSON.parse(fs.readFileSync(SOURCE, 'utf8')) as {
	rules: Array<HarnessRuleWire & { from?: string }>;
};

function packRule(id: string): HarnessDialogRule {
	const wire = source.rules.find((r) => r.id === id);
	if (!wire) throw new Error(`rules.source.json has no rule ${id}`);
	const parsed = parseHarnessRule(wire, 'pack');
	if ('skip' in parsed) throw new Error(`${id}: ${parsed.skip.reason}`);
	return parsed.rule;
}

describe('rules.source.json', () => {
	it('every new rule parses as the app parses a pack rule', () => {
		for (const wire of source.rules.filter((r) => r.from === undefined)) {
			expect(parseHarnessRule(wire, 'pack')).toHaveProperty('rule');
		}
	});
});

describe('account-switch-copy-confirm', () => {
	// Claude 2.1.341 and 2.1.347, resumed under a second account after the
	// account-switch dialog was answered with "Copy to ... and continue".
	const dialog = (selected: 'Continue' | 'Go Back') => [
		'  Copy this session to me@example.com?',
		'',
		'  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.',
		'',
		selected === 'Continue' ? '  ❯ Continue' : '    Continue',
		selected === 'Go Back' ? '  ❯ Go Back' : '    Go Back',
		'',
		'  enter to confirm · esc to cancel',
	];
	const rule = packRule('account-switch-copy-confirm');

	it('applies to the Claude Code that shows the dialog', () => {
		expect(ruleAppliesTo(rule, { claudeVersion: '2.1.341', maestroVersion: null })).toBe(true);
	});

	it('its loose heading finds the dialog in the stripped output, the cue to replay the screen', () => {
		const stripped = dialog('Go Back').join('\n');
		expect(looseHeadingRegex(rule.shape.heading).test(stripped)).toBe(true);
		// Claude's cursor moves vanish when stripped: words run together.
		expect(looseHeadingRegex(rule.shape.heading).test(stripped.replace(/ /g, ''))).toBe(true);
	});

	it('reads the dialog under a resumed conversation, selector on Go Back first', () => {
		const screen = ['❯ An earlier prompt.', '', '⏺ ok', '', ...dialog('Go Back')].join('\n');
		expect(readDialogShape(screen, rule.shape).kind).toBe('shown');
		expect(readDialogSelection(screen, rule.shape)).toBe('other');
	});

	it('moves the selector UP to Continue, drawn above Go Back (2.1.347 does not wrap a Down)', () => {
		expect(readDialogTargetDirection(dialog('Go Back').join('\n'), rule.shape)).toBe('up');
		const below = dialog('Go Back');
		[below[4], below[5]] = ['  ❯ Go Back', '    Continue'];
		expect(readDialogSelection(below.join('\n'), rule.shape)).toBe('other');
		expect(readDialogTargetDirection(below.join('\n'), rule.shape)).toBe('down');
	});

	it('confirms only once the selector sits on Continue', () => {
		expect(readDialogSelection(dialog('Continue').join('\n'), rule.shape)).toBe('target');
	});

	it('never answers the wording quoted above the input editor', () => {
		const screen = [
			'⏺ Claude asked: Copy this session to me@example.com?',
			'    Continue',
			'',
			'╭──────────────────────────╮',
			'│ ❯                        │',
			'╰──────────────────────────╯',
		].join('\n');
		expect(readDialogShape(screen, rule.shape).kind).toBe('none');
	});
});

describe('resume-full-session-as-is', () => {
	// Claude 2.1.358, resuming a large conversation after a long idle. Option 1
	// compacts the conversation, and the selector starts on it.
	const dialog = (selected: 1 | 2) => [
		'  This session is 2h 40m old and 340.9k tokens.',
		'',
		'  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
		'',
		`  ${selected === 1 ? '❯' : ' '} 1. Resume from summary (instant, recommended)`,
		`  ${selected === 2 ? '❯' : ' '} 2. Resume full session as-is`,
		"    3. Don't ask again",
		'',
		'  enter to confirm · esc to cancel',
	];
	const rule = packRule('resume-full-session-as-is');

	it('finds the dialog in the stripped output, with and without its spaces', () => {
		const stripped = dialog(1).join('\n');
		expect(looseHeadingRegex(rule.shape.heading).test(stripped)).toBe(true);
		expect(looseHeadingRegex(rule.shape.heading).test(stripped.replace(/ /g, ''))).toBe(true);
	});

	it('moves down off the summary option and confirms only on "as-is"', () => {
		const start = dialog(1).join('\n');
		expect(readDialogShape(start, rule.shape).kind).toBe('shown');
		expect(readDialogSelection(start, rule.shape)).toBe('other');
		expect(readDialogTargetDirection(start, rule.shape)).toBe('down');
		expect(readDialogSelection(dialog(2).join('\n'), rule.shape)).toBe('target');
	});
});
