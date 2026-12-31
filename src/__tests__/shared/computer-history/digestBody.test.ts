import { describe, expect, it } from 'vitest';
import {
	capDigestBullets,
	digestOpenItems,
	digestThreads,
	digestRepeatsPrevious,
	pruneCarriedThreads,
	splitDigestBody,
	splitDigestSummary,
	stripEchoedDigestFormat,
} from '../../../shared/computer-history/digestBody';
import {
	DIGEST_ACCURACY_RULES,
	digestFormatInstructions,
} from '../../../shared/computer-history/digestFormat';

describe('digestThreads and digestOpenItems', () => {
	const summary = [
		'### Threads',
		'- **Quarterly report:** drafted the intro',
		'  and the summary.',
		'- **Other:** checked the weather.',
		'- no bold name',
		'',
		'### Open items',
		'- Send the draft to Sam.',
	].join('\n');

	it('names each thread, joins its lines, and leaves out "Other"', () => {
		expect(digestThreads(summary)).toEqual([
			{ name: 'Quarterly report', text: 'drafted the intro and the summary.' },
		]);
	});

	it('lists open items, and none for the placeholder', () => {
		expect(digestOpenItems(summary)).toEqual(['Send the draft to Sam.']);
		expect(digestOpenItems('### Open items\n- None seen.')).toEqual([]);
	});
});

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

describe('stripEchoedDigestFormat', () => {
	const echo = `${digestFormatInstructions('15m')}\n\n${DIGEST_ACCURACY_RULES}`;
	const digest =
		'**Invoices**\n\nThe person paid invoices.\n\n### Threads\n- **Invoices:** paid two.';

	it('returns an answer without the template unchanged', () => {
		expect(stripEchoedDigestFormat(digest)).toBe(digest);
		expect(stripEchoedDigestFormat('- a list, no title')).toBe('- a list, no title');
	});

	it('cuts a template pasted above the digest', () => {
		expect(stripEchoedDigestFormat(`${echo}\n\n${digest}`)).toBe(digest);
		expect(stripEchoedDigestFormat(`${echo}\n\n${digest}`.replace(/\n/g, '\r\n'))).toBe(digest);
	});

	it('returns null when only the prompt came back', () => {
		expect(stripEchoedDigestFormat(`${echo}\n\n21:15:00 Slack: on screen: Home DMs`)).toBeNull();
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

	it('flags copied threads that new open items and context dilute under the share', () => {
		// 2 of 2 threads copied, but only 2 of 5 bullets in all.
		const next = [
			'**Bounty Review**',
			'',
			'The person kept at it.',
			'',
			'### Threads',
			'- **Scanner:** reviewed scan status.',
			'- **Career:** messaged a recruiter.',
			'',
			'### Open items',
			'- Reply to the recruiter.',
			'- File the scan report.',
			'',
			'### Context to keep',
			'- The scanner runs nightly.',
		].join('\n');
		expect(digestRepeatsPrevious(previous, next)).toBe(true);
	});
});

describe('pruneCarriedThreads', () => {
	const previous = [
		'**Zoom and App Store**',
		'',
		'The person fixed audio and checked a build.',
		'',
		'### Threads',
		'- **Zoom Audio Issues:** troubleshot the microphone in Zoom.',
		'- **App Store Connect:** checked the TestFlight build.',
		'- **Other:** glanced at the news.',
	].join('\n');

	const next = [
		'**Audio and Invoices**',
		'',
		'The person kept at audio and paid invoices.',
		'',
		'### Threads',
		'- **Zoom Audio Issues:** Continued troubleshooting microphone problems in Zoom.',
		'- **App Store Connect:** No activity.',
		'- **Invoices:** Paid the Mahmoud invoices.',
		'- **Other:** read a Discord thread.',
		'',
		'### Open items',
		'- **App Store Connect:** resubmit the build.',
	].join('\n');

	it('drops a carried-over thread whose subject is nowhere in the window', () => {
		const result = pruneCarriedThreads(previous, next, 'zoom.us meeting\nZoom\nInvoices - Gmail');
		expect(result.dropped).toEqual(['- **App Store Connect:** No activity.']);
		expect(result.threadsLeft).toBe(3);
		expect(result.summary).not.toContain('No activity.');
		// Kept: a continued thread the window supports, a new thread, Other, and open items.
		expect(result.summary).toContain('Zoom Audio Issues');
		expect(result.summary).toContain('Mahmoud');
		expect(result.summary).toContain('read a Discord thread');
		expect(result.summary).toContain('resubmit the build');
	});

	it('keeps a thread whose name is new even when the window does not mention it', () => {
		const result = pruneCarriedThreads(previous, next, '');
		expect(result.summary).toContain('**Invoices:**');
		expect(result.dropped).toHaveLength(2);
	});

	it('does not take part of a longer word for a mention of the subject', () => {
		const tasks = '### Threads\n- **Norse Era Hits:** checked the scan ETA.';
		const result = pruneCarriedThreads(tasks, tasks, 'NorseStar, several whitelisted beta sites');
		expect(result.dropped).toHaveLength(1);
	});

	it('takes a plural or possessive for a mention of the subject', () => {
		const threads = '### Threads\n- **Invoice:** paid it.\n- **Corva:** read the report.';
		const result = pruneCarriedThreads(threads, threads, "Invoices - Gmail\nCorva's findings");
		expect(result.dropped).toEqual([]);
	});

	it('drops a thread that names an identifier when the window holds only its common words', () => {
		const thread =
			'### Threads\n- **Remote Server Connection Troubleshooting:** Attempted to connect to a remote server (PedTome SSH) and saw failures.';
		const docs =
			'Remote Control, Deep Links, and SSH Execution\nTroubleshooting your connection to servers';
		expect(pruneCarriedThreads(thread, thread, docs).dropped).toHaveLength(1);
		expect(pruneCarriedThreads(thread, thread, 'ssh pedtome').dropped).toEqual([]);
	});

	it('keeps a thread that names an identifier when the window shows its work another way', () => {
		const thread =
			'### Threads\n- **OpenRCE shirt order:** Drafted an email to Caryn with the quantities.';
		expect(pruneCarriedThreads(thread, thread, 'Caryn Smith').dropped).toEqual([]);
		expect(pruneCarriedThreads(thread, thread, 'Re: your shirt order').dropped).toEqual([]);
		expect(pruneCarriedThreads(thread, thread, 'buy this shirt').dropped).toHaveLength(1);
	});

	it('reports no threads left when every thread was carried over', () => {
		const carried = [
			'### Threads',
			'- **Zoom Audio Issues:** troubleshot the microphone.',
			'- **App Store Connect:** checked a build.',
		].join('\n');
		const result = pruneCarriedThreads(previous, carried, 'Safari\nweather.com');
		expect(result.threadsLeft).toBe(0);
		expect(result.dropped).toHaveLength(2);
	});
});

describe('capDigestBullets', () => {
	const bullets = (prefix: string, n: number) =>
		Array.from({ length: n }, (_, i) => `- ${prefix} ${i + 1}`);
	const digest = (threads: number, open: number, context: number) =>
		[
			'**Title**',
			'',
			'Lead.',
			'',
			'### Threads',
			...bullets('thread', threads),
			'',
			'### Open items',
			...(open ? bullets('open', open) : ['- None seen.']),
			'',
			'### Context to keep',
			...bullets('fact', context),
		].join('\n');

	it('leaves a digest at or under the cap untouched', () => {
		const text = digest(6, 2, 2);
		expect(capDigestBullets(text, 10)).toEqual({ summary: text, dropped: 0 });
	});

	it('keeps threads first while open items and context keep two each', () => {
		const { summary, dropped } = capDigestBullets(digest(11, 10, 5), 20);
		expect(dropped).toBe(6);
		expect(summary).toContain('- thread 11');
		expect(summary).toContain('- open 7');
		expect(summary).not.toContain('- open 8');
		expect(summary).toContain('- fact 2');
		expect(summary).not.toContain('- fact 3');
		expect(summary).toContain('### Context to keep');
	});

	it('trims threads when they alone overrun, and never counts or drops "None seen."', () => {
		const { summary, dropped } = capDigestBullets(digest(12, 0, 3), 10);
		expect(dropped).toBe(5);
		expect(summary).toContain('- thread 8');
		expect(summary).not.toContain('- thread 9');
		expect(summary).toContain('- None seen.');
		expect(summary).toContain('- fact 2');
	});

	it('keeps a bullet continuation with its bullet', () => {
		const text = ['### Threads', '- one', '  more about one', '- two', '- three'].join('\n');
		expect(capDigestBullets(text, 2).summary).toBe(
			['### Threads', '- one', '  more about one', '- two'].join('\n')
		);
	});
});
