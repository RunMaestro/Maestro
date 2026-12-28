import { describe, expect, it } from 'vitest';
import { mergeKeyboardMasteryStats } from '../../shared/keyboardMasteryMerge';

const stored = {
	usedShortcuts: ['help', 'viewGitDiff', 'goToHistory', 'renameTab'],
	currentLevel: 3,
	lastLevelUpTimestamp: 1_783_036_126_393,
	lastAcknowledgedLevel: 3,
};

describe('mergeKeyboardMasteryStats', () => {
	// The incident: the first press in an unhydrated renderer persisted a
	// one-item list and level 0 over a Virtuoso record.
	it('never drops a used shortcut or lowers a level', () => {
		const merged = mergeKeyboardMasteryStats(stored, {
			usedShortcuts: ['renameTab'],
			currentLevel: 0,
			lastLevelUpTimestamp: 0,
			lastAcknowledgedLevel: 0,
		});

		expect(merged).toEqual(stored);
	});

	it('appends shortcuts only the incoming list has, after the stored order', () => {
		const merged = mergeKeyboardMasteryStats(stored, {
			usedShortcuts: ['newTab', 'help', 'closeTab'],
			currentLevel: 1,
			lastLevelUpTimestamp: 1_797_911_654_295,
			lastAcknowledgedLevel: 1,
		});

		expect(merged.usedShortcuts).toEqual([...stored.usedShortcuts, 'newTab', 'closeTab']);
	});

	it('takes a genuine level-up with its own timestamp', () => {
		const merged = mergeKeyboardMasteryStats(stored, {
			...stored,
			currentLevel: 4,
			lastLevelUpTimestamp: 1_797_911_654_295,
		});

		expect(merged.currentLevel).toBe(4);
		expect(merged.lastLevelUpTimestamp).toBe(1_797_911_654_295);
	});

	it('keeps the stored level-up time when the incoming level is lower', () => {
		const merged = mergeKeyboardMasteryStats(stored, {
			...stored,
			currentLevel: 1,
			lastLevelUpTimestamp: 1_797_911_654_295,
		});

		expect(merged.lastLevelUpTimestamp).toBe(stored.lastLevelUpTimestamp);
	});

	it('lets the incoming value through on a fresh install', () => {
		const incoming = {
			usedShortcuts: ['toggleSidebar'],
			currentLevel: 0,
			lastLevelUpTimestamp: 0,
			lastAcknowledgedLevel: 0,
		};

		expect(mergeKeyboardMasteryStats(undefined, incoming)).toEqual(incoming);
	});

	it('drops malformed ids and duplicates', () => {
		const merged = mergeKeyboardMasteryStats(
			{ usedShortcuts: ['help', 7, '', 'help'] },
			{ usedShortcuts: ['help', null, 'newTab'] }
		);

		expect(merged.usedShortcuts).toEqual(['help', 'newTab']);
	});
});
