/**
 * Tests for the shared keyboard chord matcher.
 *
 * These rules used to be duplicated in `isShortcut`, `isTabShortcut`, and the
 * AI composer's forced-parallel branch, and the copies had already drifted: the
 * composer's knew nothing about Shift- or Alt-rewritten characters, so a user
 * who rebound Forced Parallel Send to a punctuation key got a chord that worked
 * from one surface and silently died on another.
 */

import { describe, it, expect } from 'vitest';
import {
	eventMatchesShortcutKeys,
	type ShortcutKeyEvent,
} from '../../../renderer/utils/shortcutMatch';
import { DEFAULT_SHORTCUTS } from '../../../renderer/constants/shortcuts';

function keyEvent(key: string, overrides: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent {
	return {
		key,
		metaKey: false,
		ctrlKey: false,
		shiftKey: false,
		altKey: false,
		...overrides,
	};
}

describe('eventMatchesShortcutKeys', () => {
	it('folds a Shift-rewritten ? back to / and keeps Cmd+/ distinct', () => {
		const shiftSlash = ['Meta', 'Shift', '/'];
		expect(
			eventMatchesShortcutKeys(keyEvent('?', { metaKey: true, shiftKey: true }), shiftSlash)
		).toBe(true);
		expect(
			eventMatchesShortcutKeys(keyEvent('/', { metaKey: true, shiftKey: true }), shiftSlash)
		).toBe(true);
		expect(eventMatchesShortcutKeys(keyEvent('/', { metaKey: true }), shiftSlash)).toBe(false);
		expect(
			eventMatchesShortcutKeys(keyEvent('?', { metaKey: true, shiftKey: true }), ['Meta', '/'])
		).toBe(false);
	});

	// The event shapes are what Electron reports on macOS for the real keys: Option
	// rewrites the character, so only `code` still names the key.
	it('matches Recall (Opt+Cmd+Shift+A) apart from cross-tab search (Opt+Cmd+F)', () => {
		const recall = DEFAULT_SHORTCUTS.recall.keys;
		const searchAllTabs = DEFAULT_SHORTCUTS.searchAllTabs.keys;
		const recallPress = keyEvent('\u00c5', {
			code: 'KeyA',
			metaKey: true,
			altKey: true,
			shiftKey: true,
		});
		// Opt+Cmd+A without Shift is the A Cappella Talk to Current Agent hotkey.
		const voicePress = keyEvent('\u00e5', { code: 'KeyA', metaKey: true, altKey: true });
		expect(eventMatchesShortcutKeys(voicePress, recall)).toBe(false);
		const crossTabPress = keyEvent('\u0192', { code: 'KeyF', metaKey: true, altKey: true });
		expect(eventMatchesShortcutKeys(recallPress, recall)).toBe(true);
		expect(eventMatchesShortcutKeys(recallPress, searchAllTabs)).toBe(false);
		expect(eventMatchesShortcutKeys(crossTabPress, searchAllTabs)).toBe(true);
		expect(eventMatchesShortcutKeys(crossTabPress, recall)).toBe(false);
	});

	it('matches a plain modifier combination', () => {
		expect(eventMatchesShortcutKeys(keyEvent('k', { metaKey: true }), ['Meta', 'k'])).toBe(true);
	});

	it('treats Ctrl as Meta so one binding table serves both platforms', () => {
		expect(eventMatchesShortcutKeys(keyEvent('k', { ctrlKey: true }), ['Meta', 'k'])).toBe(true);
	});

	it('requires modifiers to match exactly, not merely to be present', () => {
		// Cmd+Shift+K must not fire the action bound to Cmd+K.
		expect(
			eventMatchesShortcutKeys(keyEvent('k', { metaKey: true, shiftKey: true }), ['Meta', 'k'])
		).toBe(false);
		expect(eventMatchesShortcutKeys(keyEvent('k'), ['Meta', 'k'])).toBe(false);
	});

	it('accepts the character Shift produces for punctuation', () => {
		// Cmd+Shift+. reports '>' on a US layout; the binding names '.'.
		expect(
			eventMatchesShortcutKeys(keyEvent('>', { metaKey: true, shiftKey: true }), [
				'Meta',
				'Shift',
				'.',
			])
		).toBe(true);
		expect(
			eventMatchesShortcutKeys(keyEvent('{', { metaKey: true, shiftKey: true }), [
				'Meta',
				'Shift',
				'[',
			])
		).toBe(true);
	});

	it('accepts the symbol Shift produces for a number key', () => {
		expect(
			eventMatchesShortcutKeys(keyEvent('!', { metaKey: true, shiftKey: true }), [
				'Meta',
				'Shift',
				'1',
			])
		).toBe(true);
	});

	it('falls back to the physical key when Alt rewrites the character', () => {
		// macOS turns Opt+P into 'π' and Opt+, into '≤'.
		expect(
			eventMatchesShortcutKeys(keyEvent('π', { altKey: true, code: 'KeyP' }), ['Alt', 'p'])
		).toBe(true);
		expect(
			eventMatchesShortcutKeys(keyEvent('≤', { altKey: true, code: 'Comma' }), ['Alt', ','])
		).toBe(true);
	});

	it('matches named keys', () => {
		expect(
			eventMatchesShortcutKeys(keyEvent('Enter', { metaKey: true, shiftKey: true }), [
				'Meta',
				'Shift',
				'Enter',
			])
		).toBe(true);
		expect(
			eventMatchesShortcutKeys(keyEvent('ArrowDown', { metaKey: true }), ['Meta', 'ArrowDown'])
		).toBe(true);
	});

	it('never matches an unassigned action', () => {
		// An empty binding reads as "no modifiers, no main key", so without this
		// guard a bare keypress would fire an action the user left unbound.
		expect(eventMatchesShortcutKeys(keyEvent('a'), [])).toBe(false);
		expect(eventMatchesShortcutKeys(keyEvent('a'), undefined)).toBe(false);
	});

	it('matches Alt chords strictly by physical code when altByCodeOnly is set', () => {
		// German Option+5 produces '[' on Digit5, Option+8 produces '{' on Digit8;
		// neither is the physical '[' key so neither should match Alt+[.
		expect(
			eventMatchesShortcutKeys(keyEvent('[', { altKey: true, code: 'Digit5' }), ['Alt', '['], {
				altByCodeOnly: true,
			})
		).toBe(false);
		expect(
			eventMatchesShortcutKeys(keyEvent('{', { altKey: true, code: 'Digit8' }), ['Alt', '['], {
				altByCodeOnly: true,
			})
		).toBe(false);
		// US Option+[ (BracketLeft) and Option+Q ('œ' on KeyQ) still match by code.
		expect(
			eventMatchesShortcutKeys(keyEvent('“', { altKey: true, code: 'BracketLeft' }), ['Alt', '['], {
				altByCodeOnly: true,
			})
		).toBe(true);
		expect(
			eventMatchesShortcutKeys(keyEvent('œ', { altKey: true, code: 'KeyQ' }), ['Alt', 'q'], {
				altByCodeOnly: true,
			})
		).toBe(true);
	});
});
