/**
 * Tests for shared/autoRunProgrammeCommands.ts: the bridge message that lets
 * `maestro-cli autorun programme --output` ask the desktop for the PNG.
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

describe('normalizeProgrammeCommandResult', () => {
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
