/**
 * The per-conversation record a scrolled-up transcript reopens from: the render
 * window size and the row the reader was on. It must survive a restart
 * (localStorage) and still read records written before the anchor existed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	clearSavedScrollWindow,
	hasSavedScrollWindow,
	parseSavedScrollWindow,
	readSavedScrollWindow,
	recordSavedScrollWindow,
	resetSavedScrollWindowsForTests,
} from '../../../../renderer/components/TerminalOutput/utils/savedScrollWindow';

const KEY = 'session-1-tab-1';
const STORAGE_KEY = `maestro:transcriptScrollWindowStart:${KEY}`;

function memoryStorage(): Storage {
	const data = new Map<string, string>();
	return {
		get length() {
			return data.size;
		},
		clear: () => data.clear(),
		getItem: (key) => data.get(key) ?? null,
		key: (index) => [...data.keys()][index] ?? null,
		removeItem: (key) => void data.delete(key),
		setItem: (key, value) => void data.set(key, String(value)),
	};
}

beforeEach(() => {
	vi.stubGlobal('localStorage', memoryStorage());
	resetSavedScrollWindowsForTests();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('parseSavedScrollWindow', () => {
	it('reads a bare tail count written before the anchor existed', () => {
		expect(parseSavedScrollWindow('42')).toEqual({ tail: 42 });
		expect(parseSavedScrollWindow('0')).toBeUndefined();
	});

	it('reads the tail and anchor, and drops a malformed anchor but keeps the tail', () => {
		expect(parseSavedScrollWindow('{"tail":30,"anchor":{"logId":"l-9","offset":420}}')).toEqual({
			tail: 30,
			anchor: { logId: 'l-9', offset: 420 },
		});
		expect(parseSavedScrollWindow('{"tail":30,"anchor":{"logId":5}}')).toEqual({ tail: 30 });
	});

	it('rejects anything without a positive integer tail', () => {
		expect(parseSavedScrollWindow('not json')).toBeUndefined();
		expect(parseSavedScrollWindow('{"tail":-3}')).toBeUndefined();
		expect(parseSavedScrollWindow('null')).toBeUndefined();
	});
});

describe('recordSavedScrollWindow', () => {
	it('survives a restart: the record is read back from storage alone', () => {
		recordSavedScrollWindow(KEY, 25, { logId: 'l-50', offset: 1817 });
		resetSavedScrollWindowsForTests();

		expect(hasSavedScrollWindow(KEY)).toBe(false);
		expect(readSavedScrollWindow(KEY)).toEqual({
			tail: 25,
			anchor: { logId: 'l-50', offset: 1817 },
		});
		expect(hasSavedScrollWindow(KEY)).toBe(true);
	});

	it('keeps the anchor when only the window changes (history prepended above)', () => {
		recordSavedScrollWindow(KEY, 25, { logId: 'l-50', offset: 1817 });
		recordSavedScrollWindow(KEY, 60);

		expect(readSavedScrollWindow(KEY)).toEqual({
			tail: 60,
			anchor: { logId: 'l-50', offset: 1817 },
		});
		expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({
			tail: 60,
			anchor: { logId: 'l-50', offset: 1817 },
		});
	});

	it('forgets the record when the tab returns to the bottom', () => {
		recordSavedScrollWindow(KEY, 25, { logId: 'l-50', offset: 1817 });
		clearSavedScrollWindow(KEY);

		expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
		expect(readSavedScrollWindow(KEY)).toBeUndefined();
	});
});
