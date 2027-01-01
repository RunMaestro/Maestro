/**
 * Tests for shared/autoRunProgrammeCommands.ts: the bridge message that lets
 * `maestro-cli autorun programme --output` ask the desktop for the PNG, and
 * `--queue` / `--dismiss` / `--dismiss-all` read and change the review queue.
 */

import { describe, it, expect } from 'vitest';
import {
	normalizeProgrammeCommandResult,
	parseProgrammeCommandRequest,
} from '../../shared/autoRunProgrammeCommands';

describe('parseProgrammeCommandRequest', () => {
	it('accepts a render for one run, trimming the ids', () => {
		expect(
			parseProgrammeCommandRequest({ action: 'render', sessionId: ' s1 ', entryId: ' e1 ' })
		).toEqual({ ok: true, request: { action: 'render', sessionId: 's1', entryId: 'e1' } });
	});

	it('refuses an unknown action, and a request missing either id', () => {
		const unknown = parseProgrammeCommandRequest({
			action: 'open',
			sessionId: 's1',
			entryId: 'e1',
		});
		expect(unknown.ok).toBe(false);
		expect(parseProgrammeCommandRequest({ action: 'render', entryId: 'e1' })).toEqual({
			ok: false,
			error: 'programme render requires a sessionId',
		});
		expect(parseProgrammeCommandRequest({ action: 'render', sessionId: 's1' })).toEqual({
			ok: false,
			error: 'programme render requires an entryId',
		});
	});
});

describe('parseProgrammeCommandRequest: the review queue', () => {
	it('reads and empties the queue with no ids, and dismisses one run by id', () => {
		expect(parseProgrammeCommandRequest({ action: 'queue', sessionId: 'ignored' })).toEqual({
			ok: true,
			request: { action: 'queue' },
		});
		expect(parseProgrammeCommandRequest({ action: 'dismiss-all' })).toEqual({
			ok: true,
			request: { action: 'dismiss-all' },
		});
		// With an agent: only that agent's runs (what closing the modal clears).
		expect(parseProgrammeCommandRequest({ action: 'dismiss-all', sessionId: ' a1 ' })).toEqual({
			ok: true,
			request: { action: 'dismiss-all', sessionId: 'a1' },
		});
		expect(parseProgrammeCommandRequest({ action: 'dismiss', entryId: ' e1 ' })).toEqual({
			ok: true,
			request: { action: 'dismiss', entryId: 'e1' },
		});
		expect(
			parseProgrammeCommandRequest({ action: 'dismiss', entryId: 'e1', sessionId: 's1' })
		).toEqual({ ok: true, request: { action: 'dismiss', entryId: 'e1', sessionId: 's1' } });
		expect(parseProgrammeCommandRequest({ action: 'dismiss' })).toEqual({
			ok: false,
			error: 'programme dismiss requires an entryId',
		});
	});

	it('steps next or prev, and nothing else', () => {
		expect(parseProgrammeCommandRequest({ action: 'step', direction: 'prev' })).toEqual({
			ok: true,
			request: { action: 'step', direction: 'prev' },
		});
		expect(parseProgrammeCommandRequest({ action: 'step', direction: 'last' })).toEqual({
			ok: false,
			error: 'programme step requires a direction: next or prev',
		});
		expect(parseProgrammeCommandRequest({ action: 'step' }).ok).toBe(false);
	});
});

describe('normalizeProgrammeCommandResult', () => {
	const queue = {
		open: true,
		counter: 'Auto Run 1 of 1',
		reviews: [{ entryId: 'e1', finishedAt: 1, current: true }],
	};

	it('passes the queue through for every action but render, and refuses a reply without one', () => {
		expect(normalizeProgrammeCommandResult({ success: true, queue }, 'queue')).toEqual({
			success: true,
			queue,
		});
		expect(normalizeProgrammeCommandResult({ success: true }, 'dismiss')).toEqual({
			success: false,
			error: 'Maestro returned no review queue',
		});
		expect(
			normalizeProgrammeCommandResult(
				{ success: true, queue: { ...queue, reviews: [{ entryId: 'e1' }] } },
				'dismiss-all'
			).success
		).toBe(false);
		// A render reply must still carry the PNG.
		expect(normalizeProgrammeCommandResult({ success: true, queue }, 'render').success).toBe(false);
	});

	it('passes a PNG data URL through', () => {
		expect(
			normalizeProgrammeCommandResult({ success: true, dataUrl: 'data:image/png;base64,AAAA' })
		).toEqual({ success: true, dataUrl: 'data:image/png;base64,AAAA' });
	});

	it('turns a success without a PNG into a failure, so the CLI never writes junk', () => {
		expect(normalizeProgrammeCommandResult({ success: true })).toEqual({
			success: false,
			error: 'Maestro returned no image',
		});
		expect(
			normalizeProgrammeCommandResult({ success: true, dataUrl: 'data:image/jpeg;base64,AAAA' })
				.success
		).toBe(false);
	});

	it('keeps the renderer error, and survives garbage', () => {
		expect(normalizeProgrammeCommandResult({ success: false, error: 'No run' })).toEqual({
			success: false,
			error: 'No run',
		});
		expect(normalizeProgrammeCommandResult(null).success).toBe(false);
	});
});
