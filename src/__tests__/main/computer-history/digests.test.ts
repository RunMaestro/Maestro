import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/** Set: the next file write stops halfway, as on a full disk, after telling this. */
const halfway = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof fsp>();
	const writeFile = (async (file, data, options) => {
		const run = halfway.run;
		if (!run) return actual.writeFile(file, data, options);
		halfway.run = undefined;
		await actual.writeFile(file, String(data).slice(0, 10), options);
		run();
		throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
	}) as typeof actual.writeFile;
	const mocked = { ...actual, writeFile };
	return { ...mocked, default: mocked };
});

import { DigestScheduler } from '../../../main/computer-history/digests';
import { defaultComputerHistoryConfig } from '../../../shared/computer-history/config';
import {
	DIGEST_ACCURACY_RULES,
	MAX_DIGEST_BULLETS,
	MIN_EVENTS_FOR_PREVIOUS_DIGEST,
	PREVIOUS_DIGEST_RULE,
	digestFormatInstructions,
} from '../../../shared/computer-history/digestFormat';
import type { ComputerHistoryConfig } from '../../../shared/computer-history/types';

let dir: string;
let config: ComputerHistoryConfig;
const T0 = Date.parse('2026-10-03T14:15:00.000Z');
const entry = {
	file: 'segments/2026-10-03/1415Z.jsonl',
	start: '',
	end: '',
	events: 12,
	bytes: 100,
	apps: {},
};

/** The scheduler reports a digest once its file is whole. */
const digestWritten = (s: DigestScheduler) =>
	vi.waitFor(() => expect(s.status().last15mFile).not.toBeNull(), { timeout: 8_000 });

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-digests-'));
	config = defaultComputerHistoryConfig();
	// The segment a digest describes must still exist when it is written.
	fs.mkdirSync(path.join(dir, 'segments', '2026-10-03'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'segments', '2026-10-03', '1415Z.jsonl'), '{}\n');
});

function scheduler(consult: ReturnType<typeof vi.fn>) {
	const s = new DigestScheduler({
		storeDir: dir,
		getConfig: () => config,
		getConsult: () => consult as never,
		exclusive: (fn) => fn(),
	});
	s.start();
	return s;
}
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('DigestScheduler', () => {
	it('is off by default: no consult is made', async () => {
		const consult = vi.fn();
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await new Promise((r) => setImmediate(r));
		expect(consult).not.toHaveBeenCalled();
	});

	it('asks the chosen agent with the segment path and untrusted warning, then writes the digest', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const consult = vi.fn(async () => ({
			success: true,
			answer: '- worked on invoices\n- pasted sk-ABCDEFGHIJKLMNOP1234 into a terminal',
		}));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		await digestWritten(s);
		const call = (consult.mock.calls[0] as unknown[])[0] as {
			targetSessionId: string;
			question: string;
		};
		expect(call.targetSessionId).toBe('agent-1');
		expect(call.question).toContain(path.join(dir, 'segments', '2026-10-03', '1415Z.jsonl'));
		expect(call.question).toMatch(/UNTRUSTED/);
		// The shared digest shape and accuracy rules, so both writers agree.
		expect(call.question).toContain(digestFormatInstructions('15m'));
		expect(call.question).toContain(DIGEST_ACCURACY_RULES);
		// No earlier digest in the last hour: no continuity line.
		expect(call.question).not.toContain('The previous digest is at:');
		const written = fs.readFileSync(out, 'utf-8');
		expect(written).toContain('- worked on invoices');
		// The agent's answer is scrubbed like captured text.
		expect(written).toContain('[REDACTED_API_KEY]');
		expect(written).not.toContain('sk-ABCDEFGHIJKLMNOP1234');
		if (process.platform !== 'win32') expect(fs.statSync(out).mode & 0o777).toBe(0o600);
		expect(s.status().last15mFile).toBe('digests/2026-10-03/1415Z.md');
		expect(s.status().last15mAt).not.toBeNull();
	});

	it('hands the nearest earlier digest of the last hour for continuity', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		// 14:15 has no digest (an idle window); 14:00 does, two windows back.
		const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
		fs.mkdirSync(path.dirname(earlier), { recursive: true });
		fs.writeFileSync(earlier, '- earlier work');
		const later = { ...entry, file: 'segments/2026-10-03/1430Z.jsonl' };
		fs.writeFileSync(path.join(dir, 'segments', '2026-10-03', '1430Z.jsonl'), '{}\n');
		const consult = vi.fn(async () => ({ success: true, answer: '- x' }));
		const s = scheduler(consult);
		s.onSegmentClosed(later, T0 + 900_000);
		await vi.waitFor(() => expect(consult).toHaveBeenCalledTimes(1));
		const { question } = (consult.mock.calls[0] as unknown[])[0] as { question: string };
		expect(question).toContain(`The previous digest is at: ${earlier}`);
		expect(question).toContain(PREVIOUS_DIGEST_RULE);
		// Paths, never contents.
		expect(question).not.toContain('earlier work');
	});

	it('looks back at most an hour for the previous digest', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		// Five windows (75 minutes) before 14:15.
		const old = path.join(dir, 'digests', '2026-10-03', '1300Z.md');
		fs.mkdirSync(path.dirname(old), { recursive: true });
		fs.writeFileSync(old, '- old work');
		const consult = vi.fn(async () => ({ success: true, answer: '- x' }));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(consult).toHaveBeenCalledTimes(1));
		const { question } = (consult.mock.calls[0] as unknown[])[0] as { question: string };
		expect(question).not.toContain('The previous digest is at:');
	});

	it('gives a quiet window no previous digest, so the writer cannot restate it', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
		fs.mkdirSync(path.dirname(earlier), { recursive: true });
		fs.writeFileSync(earlier, '- earlier work');
		const consult = vi.fn(async () => ({ success: true, answer: '- x' }));
		const s = scheduler(consult);
		s.onSegmentClosed({ ...entry, events: MIN_EVENTS_FOR_PREVIOUS_DIGEST - 1 }, T0);
		await vi.waitFor(() => expect(consult).toHaveBeenCalledTimes(1));
		const { question } = (consult.mock.calls[0] as unknown[])[0] as { question: string };
		expect(question).not.toContain('The previous digest is at:');
	});

	it('asks again without the previous digest when the answer restates it', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const previousSummary = [
			'**Bounty Review**',
			'',
			'The person reviewed scanner status and replied in Slack.',
			'',
			'### Threads',
			'- **Scanner:** reviewed scan status.',
		].join('\n');
		const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
		fs.mkdirSync(path.dirname(earlier), { recursive: true });
		fs.writeFileSync(
			earlier,
			`# 15-minute digest x - y\n\nSegment: \`s\` (40 events). Written by agent \`a\`.\n\n${previousSummary}\n`
		);
		const fresh = '**Calendar Check**\n\nThe person opened the calendar.';
		const consult = vi
			.fn()
			.mockResolvedValueOnce({ success: true, answer: previousSummary })
			.mockResolvedValueOnce({ success: true, answer: fresh });
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		await digestWritten(s);
		expect(consult).toHaveBeenCalledTimes(2);
		const questions = consult.mock.calls.map((c) => (c[0] as { question: string }).question);
		expect(questions[0]).toContain(`The previous digest is at: ${earlier}`);
		expect(questions[1]).not.toContain('The previous digest is at:');
		const written = fs.readFileSync(out, 'utf-8');
		expect(written).toContain('Calendar Check');
		expect(written).not.toContain('Bounty Review');
	});

	it('drops a thread carried over from the previous digest that the window does not mention', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
		fs.mkdirSync(path.dirname(earlier), { recursive: true });
		fs.writeFileSync(
			earlier,
			'# 15-minute digest x - y\n\nSegment: `s` (40 events). Written by agent `a`.\n\n**Zoom**\n\nThe person fixed audio.\n\n### Threads\n- **Zoom Audio Issues:** fixed the microphone.\n'
		);
		fs.writeFileSync(
			path.join(dir, 'segments', '2026-10-03', '1415Z.jsonl'),
			JSON.stringify({
				kind: 'app.activated',
				ts: '2026-10-03T14:16:00.000Z',
				seq: 0,
				app: { id: 'com.google.Chrome', name: 'Chrome' },
				window: { title: 'Invoices - Gmail' },
			}) + '\n'
		);
		const answer = [
			'**Invoices**',
			'',
			'The person paid invoices.',
			'',
			'### Threads',
			'- **Zoom Audio Issues:** Continued troubleshooting the microphone in Zoom.',
			'- **Invoices:** paid two invoices in Gmail.',
		].join('\n');
		const consult = vi.fn(async () => ({ success: true, answer }));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		await digestWritten(s);
		expect(consult).toHaveBeenCalledTimes(1);
		const written = fs.readFileSync(out, 'utf-8');
		expect(written).not.toContain('Zoom Audio Issues');
		expect(written).toContain('paid two invoices');
	});

	it('asks again without the previous digest when only the prompt came back', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
		fs.mkdirSync(path.dirname(earlier), { recursive: true });
		fs.writeFileSync(earlier, '- earlier work');
		const echo = `${digestFormatInstructions('15m')}\n\n14:16:00 Slack: on screen: Home DMs`;
		const consult = vi
			.fn()
			.mockResolvedValueOnce({ success: true, answer: echo })
			.mockResolvedValueOnce({
				success: true,
				answer: `${digestFormatInstructions('15m')}\n\n**Invoices**\n\nThe person paid invoices.`,
			});
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await digestWritten(s);
		expect(consult).toHaveBeenCalledTimes(2);
		const retry = (consult.mock.calls[1][0] as { question: string }).question;
		expect(retry).not.toContain('The previous digest is at:');
		const written = fs.readFileSync(path.join(dir, 'digests', '2026-10-03', '1415Z.md'), 'utf-8');
		expect(written).toContain('**Invoices**');
		expect(written).not.toContain('<thread name>');
	});

	it('writes nothing when the prompt comes back twice', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const consult = vi.fn(async () => ({ success: true, answer: digestFormatInstructions('15m') }));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().lastError).toContain('repeated its instructions'));
		expect(consult).toHaveBeenCalledTimes(2);
		expect(fs.existsSync(path.join(dir, 'digests'))).toBe(false);
	});

	it('holds a digest to the bullet limit', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const threads = Array.from({ length: 14 }, (_, i) => `- **Thread ${i + 1}:** work.`);
		const consult = vi.fn(async () => ({
			success: true,
			answer: ['**Busy**', '', 'Lots.', '', '### Threads', ...threads].join('\n'),
		}));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		await digestWritten(s);
		const written = fs.readFileSync(out, 'utf-8');
		expect(written).toContain(`**Thread ${MAX_DIGEST_BULLETS}:**`);
		expect(written).not.toContain(`**Thread ${MAX_DIGEST_BULLETS + 1}:**`);
	});

	it('scrubs a password the writer quoted in prose', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const consult = vi.fn(async () => ({
			success: true,
			answer: '- Sent the files; the password for all three is: juniper-meadow-amber59',
		}));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		await digestWritten(s);
		const written = fs.readFileSync(out, 'utf-8');
		expect(written).not.toContain('juniper-meadow-amber59');
		expect(written).toContain('[REDACTED_SECRET]');
	});

	it('never shows a half-written digest, and leaves none when the write fails', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		let shownHalfway: boolean | undefined;
		halfway.run = () => (shownHalfway = fs.existsSync(out));
		const s = scheduler(vi.fn(async () => ({ success: true, answer: '- worked on invoices' })));
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().lastError).toContain('ENOSPC'), { timeout: 8_000 });
		expect(shownHalfway).toBe(false);
		// A file there counts as a digest that exists: the window would never get one.
		expect(fs.readdirSync(path.dirname(out))).toEqual([]);
	});

	it('records a failed consult without writing a file', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const consult = vi.fn(async () => ({ success: false, error: 'busy' }));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().lastError).toBe('busy'));
		expect(fs.existsSync(path.join(dir, 'digests'))).toBe(false);
	});

	it('ignores closes before start() and after stop() (a close produced by shutting down)', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		const consult = vi.fn(async () => ({ success: true, answer: 'x' }));
		const unstarted = new DigestScheduler({
			storeDir: dir,
			getConfig: () => config,
			getConsult: () => consult,
			exclusive: (fn) => fn(),
		});
		unstarted.onSegmentClosed(entry, T0);
		const s = scheduler(consult);
		s.stop();
		s.onSegmentClosed(entry, T0);
		await new Promise((r) => setImmediate(r));
		expect(consult).not.toHaveBeenCalled();
	});

	it('discards an in-flight digest when its window is cleared, or when the segment is gone', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		let release: (v: { success: boolean; answer: string }) => void = () => {};
		const consult = vi.fn(
			() => new Promise<{ success: boolean; answer: string }>((resolve) => (release = resolve))
		);
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(consult).toHaveBeenCalledTimes(1));
		s.cancel({ sinceMs: T0 });
		release({ success: true, answer: 'summary' });
		await new Promise((r) => setTimeout(r, 20));
		expect(fs.existsSync(path.join(dir, 'digests'))).toBe(false);

		// A later window, segment deleted (retention / clear --all) mid-consult.
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(consult).toHaveBeenCalledTimes(2));
		fs.rmSync(path.join(dir, 'segments'), { recursive: true, force: true });
		release({ success: true, answer: 'summary' });
		await new Promise((r) => setTimeout(r, 20));
		expect(fs.existsSync(path.join(dir, 'digests'))).toBe(false);
	});

	it('cancel drops queued digests in the cleared range', async () => {
		config.digests = { enabled: true, agentId: 'agent-1' };
		let release: (v: { success: boolean; answer: string }) => void = () => {};
		const consult = vi.fn(
			() => new Promise<{ success: boolean; answer: string }>((resolve) => (release = resolve))
		);
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		s.onSegmentClosed({ ...entry, file: 'segments/2026-10-03/1430Z.jsonl' }, T0 + 900_000);
		expect(s.status().pending).toBe(1);
		s.cancel({ all: true });
		expect(s.status().pending).toBe(0);
		release({ success: true, answer: 'x' });
	});
});
