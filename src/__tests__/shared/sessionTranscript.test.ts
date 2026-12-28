import { describe, expect, it } from 'vitest';
import { applySessionTranscriptPatch } from '../../shared/sessionTranscript';

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const patch = (orderIds: string[], upserts: { id: string }[] = []) => ({
	sessionId: 'agent',
	field: 'logs' as const,
	removedIds: [],
	upserts,
	orderIds,
});

describe('applySessionTranscriptPatch', () => {
	it("keeps a browser's own note in the turn it closed when the host's later turns arrive", () => {
		const local = [{ id: 'ask' }, { id: 'tool' }, { id: 'canceled-note' }];
		const next = applySessionTranscriptPatch(
			local,
			patch(['ask', 'tool', 'next-ask', 'next-answer'], [{ id: 'next-ask' }, { id: 'next-answer' }])
		);
		expect(ids(next)).toEqual(['ask', 'tool', 'canceled-note', 'next-ask', 'next-answer']);
	});

	it('leaves the order alone when a patch carries only a changed row', () => {
		const local = [{ id: 'a' }, { id: 'note' }, { id: 'b' }];
		expect(ids(applySessionTranscriptPatch(local, patch([], [{ id: 'b' }])))).toEqual([
			'a',
			'note',
			'b',
		]);
	});
});
