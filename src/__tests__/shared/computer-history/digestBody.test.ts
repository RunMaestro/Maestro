import { describe, expect, it } from 'vitest';
import {
	digestRepeatsPrevious,
	splitDigestBody,
	splitDigestSummary,
} from '../../../shared/computer-history/digestBody';

describe('splitDigestBody', () => {
	it('separates the header and provenance line from the summary', () => {
		const body = [
			'# 15-minute digest 2026-11-11T02:45:00.000Z - 2026-11-11T03:00:00.000Z',
			'',
			'Segment: `segments/2026-11-11/0245Z.jsonl` (92 events). Written by local model `Qwen3.5 4B`.',
			'',
			'- Opened Obsidian.',
			'- Watched a video.',
			'',
		].join('\n');
		expect(splitDigestBody(body)).toEqual({
			provenance:
				'Segment: segments/2026-11-11/0245Z.jsonl (92 events). Written by local model Qwen3.5 4B.',
			summary: '- Opened Obsidian.\n- Watched a video.',
			sources: [],
		});
	});

	it('reads a roll-up header and CRLF line endings', () => {
		const body =
			'# 6-hour roll-up a - b\r\n\r\nFrom 12 15-minute digest(s). Written by agent `x`.\r\n\r\n- Thread one';
		expect(splitDigestBody(body)).toEqual({
			provenance: 'From 12 15-minute digest(s). Written by agent x.',
			summary: '- Thread one',
			sources: [],
		});
	});

	it('returns text without the header whole', () => {
		expect(splitDigestBody('- just bullets\n')).toEqual({
			provenance: null,
			summary: '- just bullets',
			sources: [],
		});
		expect(splitDigestBody('# Notes\n- not a digest header')).toEqual({
			provenance: null,
			summary: '# Notes\n- not a digest header',
			sources: [],
		});
	});

	it('cuts a roll-up Sources footer off the summary', () => {
		const body = [
			'# 6-hour roll-up a - b',
			'',
			'From 2 15-minute digest(s). Written by agent `x`.',
			'',
			'**Release work**',
			'',
			'### Threads',
			'- **Release:** shipped.',
			'',
			'### Sources',
			'',
			'- `digests/2026-11-11/1800Z.md`',
			'- `digests/2026-11-11/1815Z.md`',
			'',
		].join('\n');
		expect(splitDigestBody(body)).toEqual({
			provenance: 'From 2 15-minute digest(s). Written by agent x.',
			summary: '**Release work**\n\n### Threads\n- **Release:** shipped.',
			sources: ['digests/2026-11-11/1800Z.md', 'digests/2026-11-11/1815Z.md'],
		});
	});

	it('keeps a Sources section the writer wrote itself', () => {
		const body = '# 6-hour roll-up a - b\n\n### Sources\n- the vendor datasheet';
		expect(splitDigestBody(body).summary).toBe('### Sources\n- the vendor datasheet');
		expect(splitDigestBody(body).sources).toEqual([]);
	});
});

describe('splitDigestSummary', () => {
	it('splits the bold title and lead sentence from the sections', () => {
		const parts = splitDigestSummary(
			[
				'**Security Research and Lab Planning**',
				'',
				'Reviewed an attack writeup and',
				'planned the lab.',
				'',
				'### Threads',
				'- **Lab:** scoped Windows hosts.',
				'',
				'### Open items',
				'- None seen.',
			].join('\n')
		);
		expect(parts.title).toBe('Security Research and Lab Planning');
		expect(parts.lead).toBe('Reviewed an attack writeup and planned the lab.');
		expect(parts.details).toBe(
			'### Threads\n- **Lab:** scoped Windows hosts.\n\n### Open items\n- None seen.'
		);
	});

	it('takes no lead when a section follows the title directly', () => {
		const parts = splitDigestSummary('**Inbox Triage**\n\n### Threads\n- **Mail:** cleared it.');
		expect(parts.title).toBe('Inbox Triage');
		expect(parts.lead).toBeNull();
		expect(parts.details).toBe('### Threads\n- **Mail:** cleared it.');
	});

	it('returns a summary without a bold title line whole', () => {
		const summary = '- Opened Obsidian.\n- Watched a video.';
		expect(splitDigestSummary(summary)).toEqual({ title: null, lead: null, details: summary });
	});

	it('does not read bold text inside a sentence as the title', () => {
		const summary = 'Worked on **Maestro** all morning.';
		expect(splitDigestSummary(summary).title).toBeNull();
	});
});

describe('digestRepeatsPrevious', () => {
	const previous = [
		'**Bounty Review**',
		'',
		'The person reviewed scanner status and replied in Slack.',
		'',
		'### Threads',
		'- **Scanner:** reviewed scan status.',
		'- **Career:** messaged a recruiter.',
		'',
		'### Open items',
		'- None seen.',
	].join('\n');

	it('flags a copied lead sentence even under a new title', () => {
		const next = previous.replace('Bounty Review', 'Security and Bounty Review');
		expect(digestRepeatsPrevious(previous, next)).toBe(true);
	});

	it('flags copied bullets, ignoring case and spacing', () => {
		const next = [
			'**Bounty Review**',
			'',
			'The person kept at the scanner.',
			'',
			'### Threads',
			'- **scanner:**  reviewed scan status.',
			'- **Career:** messaged a recruiter.',
			'- **Calendar:** opened the calendar.',
		].join('\n');
		expect(digestRepeatsPrevious(previous, next)).toBe(true);
	});

	it('accepts a continued thread with new work under the same title', () => {
		const next = [
			'**Bounty Review**',
			'',
			'The person filed the scanner report.',
			'',
			'### Threads',
			'- **Scanner:** filed the report for the finished scans.',
			'',
			'### Open items',
			'- None seen.',
		].join('\n');
		expect(digestRepeatsPrevious(previous, next)).toBe(false);
	});
});
