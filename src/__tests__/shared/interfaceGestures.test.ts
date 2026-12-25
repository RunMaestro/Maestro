/**
 * The gesture contract: one grammar for a scroll said or typed, the guard on
 * buttons that do damage, and a report that never claims a move it did not see.
 */

import { describe, expect, it } from 'vitest';
import {
	describeScroll,
	guardedPress,
	parseScrollWords,
	type ScrollReport,
} from '../../shared/interfaceGestures';
import { normalizeNavigateResult, parseNavigateRequest } from '../../shared/interfaceNavigation';

describe('parseScrollWords', () => {
	it.each([
		[
			'history down 10',
			{ area: 'history', direction: 'down', amount: { unit: 'entry', count: 10 } },
		],
		[
			'down 10 in the history panel',
			{ area: 'history', direction: 'down', amount: { unit: 'entry', count: 10 } },
		],
		['chat up half', { area: 'main', direction: 'up', amount: { unit: 'page', count: 0.5 } }],
		['down 300px', { direction: 'down', amount: { unit: 'pixel', count: 300 } }],
		['tabs right 3', { area: 'tabs', direction: 'right', amount: { unit: 'entry', count: 3 } }],
		['left down', { area: 'left', direction: 'down' }],
		['the left panel to the bottom', { area: 'left', direction: 'bottom' }],
		['all the way down', { direction: 'bottom' }],
		['up two pages', { direction: 'up', amount: { unit: 'page', count: 2 } }],
		['down 3 messages', { area: 'main', direction: 'down', amount: { unit: 'entry', count: 3 } }],
	])('reads "%s"', (text, words) => {
		expect(parseScrollWords(text)).toEqual({ ok: true, words });
	});

	it.each(['down to the login section', 'histroy down', 'wheel handling is broken'])(
		'refuses "%s", naming what it could not place',
		(text) => {
			expect(parseScrollWords(text)).toMatchObject({ ok: false });
		}
	);
});

describe('parseNavigateRequest: gestures', () => {
	it('refuses an amount with an end, a part entry, and an endless count', () => {
		const scroll = (fields: object) => parseNavigateRequest({ action: 'scroll', ...fields }).ok;
		expect(scroll({ direction: 'bottom', amount: { unit: 'page', count: 1 } })).toBe(false);
		expect(scroll({ direction: 'down', amount: { unit: 'entry', count: 1.5 } })).toBe(false);
		expect(scroll({ direction: 'down', amount: { unit: 'entry', count: Infinity } })).toBe(false);
		expect(scroll({ direction: 'down', amount: { unit: 'page', count: 0.5 } })).toBe(true);
	});

	it('refuses a press that names nothing', () => {
		expect(parseNavigateRequest({ action: 'press' }).ok).toBe(false);
		expect(parseNavigateRequest({ action: 'press', index: 'last' }).ok).toBe(true);
	});
});

describe('guardedPress', () => {
	it.each(['Delete', 'Stop', 'Publish', 'Send', 'Close all tabs', 'Approve'])(
		'holds back a button called %s',
		(name) => {
			expect(guardedPress('button', [name])).toBe(true);
		}
	);

	it('reads the tooltip of an icon, and the question over a bare answer', () => {
		expect(guardedPress('button', ['X', 'Remove agent'])).toBe(true);
		expect(guardedPress('button', ['Confirm'], 'Delete 3 agents?')).toBe(true);
		expect(guardedPress('button', ['OK'], 'Saved')).toBe(false);
	});

	it('leaves alone what only opens: an entry or a tab with a risky word, and Auto Run', () => {
		expect(guardedPress('entry', ['Delete old logs'])).toBe(false);
		expect(guardedPress('tab', ['Release'])).toBe(false);
		expect(guardedPress('button', ['Auto Run'])).toBe(false);
	});
});

describe('describeScroll', () => {
	const report: ScrollReport = {
		area: 'history',
		label: 'History',
		axis: 'vertical',
		unit: 'pixel',
		position: 0,
		max: 100,
		percent: 0,
		atTop: true,
		atBottom: false,
		movedBy: 0,
	};

	it('never says it moved when it did not, and says what hides it', () => {
		expect(describeScroll(report)).toBe('History did not move, at the top');
		expect(
			describeScroll({ ...report, atTop: false, percent: 40, movedBy: 40, coveredBy: 'Settings' })
		).toBe('History moved, 40% down (behind Settings)');
	});

	it('survives the wire, and a malformed one is dropped', () => {
		expect(normalizeNavigateResult({ success: true, scroll: report }).scroll).toEqual(report);
		expect(
			normalizeNavigateResult({ success: true, scroll: { area: 'moon' } }).scroll
		).toBeUndefined();
	});
});
