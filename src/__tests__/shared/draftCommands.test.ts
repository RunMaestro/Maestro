import { describe, it, expect } from 'vitest';
import { normalizeDraftCommandResult, parseDraftCommandRequest } from '../../shared/draftCommands';

describe('parseDraftCommandRequest', () => {
	it('rejects an unknown action', () => {
		const parsed = parseDraftCommandRequest({ action: 'nuke' });
		expect(parsed.ok).toBe(false);
	});

	it('accepts a bare list and an agent-scoped list', () => {
		expect(parseDraftCommandRequest({ action: 'list' })).toEqual({
			ok: true,
			request: { action: 'list' },
		});
		expect(parseDraftCommandRequest({ action: 'list', sessionId: ' s1 ' })).toEqual({
			ok: true,
			request: { action: 'list', sessionId: 's1' },
		});
	});

	it('never turns a send or delete without targets into "all"', () => {
		for (const action of ['send', 'delete']) {
			expect(parseDraftCommandRequest({ action }).ok).toBe(false);
			expect(parseDraftCommandRequest({ action, tabIds: [] }).ok).toBe(false);
			expect(parseDraftCommandRequest({ action, tabIds: ['', '  '] }).ok).toBe(false);
			// `all` only counts as the literal true.
			expect(parseDraftCommandRequest({ action, all: 'yes' }).ok).toBe(false);
		}
	});

	it('dedupes and trims tab ids, and keeps an explicit all', () => {
		expect(parseDraftCommandRequest({ action: 'send', tabIds: ['a', ' a ', 'b', 7] })).toEqual({
			ok: true,
			request: { action: 'send', tabIds: ['a', 'b'] },
		});
		expect(parseDraftCommandRequest({ action: 'delete', all: true, sessionId: 's1' })).toEqual({
			ok: true,
			request: { action: 'delete', sessionId: 's1', all: true },
		});
	});

	it('requires exactly one tab and the text for an edit, and keeps empty text', () => {
		expect(parseDraftCommandRequest({ action: 'edit', tabIds: ['a'] }).ok).toBe(false);
		expect(parseDraftCommandRequest({ action: 'edit', tabIds: ['a', 'b'], text: 'x' }).ok).toBe(
			false
		);
		expect(parseDraftCommandRequest({ action: 'edit', tabIds: ['a'], text: '' })).toEqual({
			ok: true,
			request: { action: 'edit', tabIds: ['a'], text: '' },
		});
	});

	it('drops all on verbs it does not apply to', () => {
		expect(parseDraftCommandRequest({ action: 'list', all: true })).toEqual({
			ok: true,
			request: { action: 'list' },
		});
	});
});

describe('normalizeDraftCommandResult', () => {
	it('turns a malformed or unsuccessful reply into a failure', () => {
		expect(normalizeDraftCommandResult(null)).toEqual({
			success: false,
			error: 'Invalid draft response',
		});
		expect(normalizeDraftCommandResult({ success: 'yes' })).toEqual({
			success: false,
			error: 'Draft command failed',
		});
		expect(normalizeDraftCommandResult({ success: false, error: 'nope' })).toEqual({
			success: false,
			error: 'nope',
		});
	});

	it('keeps only the known fields of a success', () => {
		expect(
			normalizeDraftCommandResult({ success: true, drafts: [], missing: ['t'], extra: 1 })
		).toEqual({ success: true, drafts: [], missing: ['t'] });
	});
});
