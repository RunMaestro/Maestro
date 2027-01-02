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
/** Whether the `history-digests` task is assigned a model. */
let hasModel: boolean;
/** Whether local work waits for power. */
let held: boolean;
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
	hasModel = true;
	held = false;
	// The segment a digest describes must still exist when it is written.
	fs.mkdirSync(path.join(dir, 'segments', '2026-10-03'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'segments', '2026-10-03', '1415Z.jsonl'), '{}\n');
});

function scheduler(consult: ReturnType<typeof vi.fn>, localWriter?: ReturnType<typeof vi.fn>) {
	const s = new DigestScheduler({
		storeDir: dir,
		getConfig: () => config,
		getConsult: () => consult as never,
		getLocalWriter: () =>
			localWriter
				? ({ hasModel: () => hasModel, isHeld: async () => held, write: localWriter } as never)
				: null,
		exclusive: (fn) => fn(),
	});
	s.start();
	return s;
}
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('DigestScheduler', () => {
	it('is off by default: no writer is asked', async () => {
		const consult = vi.fn();
		const local = vi.fn();
		const s = scheduler(consult, local);
		s.onSegmentClosed(entry, T0);
		await new Promise((r) => setImmediate(r));
		expect(consult).not.toHaveBeenCalled();
		expect(local).not.toHaveBeenCalled();
	});

	it('the agent source with no agent chosen asks nobody', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: null, rollup: true };
		const consult = vi.fn();
		const local = vi.fn();
		const s = scheduler(consult, local);
		s.onSegmentClosed(entry, T0);
		await new Promise((r) => setImmediate(r));
		expect(consult).not.toHaveBeenCalled();
		expect(local).not.toHaveBeenCalled();
		expect(s.status().pending).toBe(0);
	});

	it('the local source hands the local writer the segment path and never asks the agent', async () => {
		// An agent is still stored: the source decides, not which fields are set.
		config.digests = { enabled: true, source: 'local', agentId: 'agent-1', rollup: true };
		const consult = vi.fn();
		const local = vi.fn(async () => ({
			success: true,
			answer: '- reviewed a pull request\n- pasted sk-ABCDEFGHIJKLMNOP1234 into a terminal',
			writtenBy: 'local model `Qwen3 1.7B`',
		}));
		const s = scheduler(consult, local);
		s.onSegmentClosed(entry, T0);
		const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
		await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
		expect(consult).not.toHaveBeenCalled();
		expect(local).toHaveBeenCalledWith({
			kind: '15m',
			segmentPath: path.join(dir, 'segments', '2026-10-03', '1415Z.jsonl'),
			windowStartIso: '2026-10-03T14:15:00.000Z',
			windowEndIso: '2026-10-03T14:30:00.000Z',
			previousDigestPath: null,
		});
		const written = fs.readFileSync(out, 'utf-8');
		expect(written).toContain('Written by local model `Qwen3 1.7B`.');
		expect(written).toContain('- reviewed a pull request');
		// A local model's answer is scrubbed like an agent's.
		expect(written).toContain('[REDACTED_API_KEY]');
		expect(written).not.toContain('sk-ABCDEFGHIJKLMNOP1234');
		expect(s.status().lastError).toBeNull();
	});

	it('a local writer that cannot run is the last error, and the agent is not asked in its place', async () => {
		config.digests = { enabled: true, source: 'local', agentId: 'agent-1', rollup: true };
		const consult = vi.fn(async () => ({ success: true, answer: 'x' }));
		const local = vi.fn(async () => ({ success: false, error: 'Qwen3 1.7B is not downloaded.' }));
		const s = scheduler(consult, local);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().lastError).toBe('Qwen3 1.7B is not downloaded.'));
		expect(consult).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(dir, 'digests'))).toBe(false);
	});

	it('keeps local digests queued on battery, and writes them once there is power', async () => {
		config.digests = { enabled: true, source: 'local', agentId: null, rollup: false };
		held = true;
		const local = vi.fn(async () => ({
			success: true,
			answer: '# digest',
			writtenBy: 'local model `m`',
		}));
		const s = scheduler(vi.fn(), local);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().heldOnBattery).toBe(true), { interval: 5 });
		expect(s.status().pending).toBe(1);
		expect(local).not.toHaveBeenCalled();

		held = false;
		// A later segment starts the queue again, as the tick does.
		s.onSegmentClosed(entry, T0);
		// The job leaves the queue before the writer is called, so wait for the call.
		await vi.waitFor(() => expect(local).toHaveBeenCalled(), { interval: 5 });
		expect(s.status().pending).toBe(0);
		expect(s.status().heldOnBattery).toBe(false);
	});

	it('keeps a digest the writer had to hold after all, and writes it later', async () => {
		config.digests = { enabled: true, source: 'local', agentId: null, rollup: false };
		const local = vi
			.fn()
			.mockResolvedValueOnce({ success: false, held: true, error: 'Waiting for power.' })
			.mockResolvedValue({ success: true, answer: '# digest', writtenBy: 'local model `m`' });
		const s = scheduler(vi.fn(), local);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().heldOnBattery).toBe(true), { interval: 5 });
		expect(s.status()).toMatchObject({ pending: 1, lastError: null });

		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().pending).toBe(0), { interval: 5 });
		await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'digests'))).toBe(true), {
			interval: 5,
		});
	});

	it('never holds a digest an agent writes', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1', rollup: false };
		held = true;
		const consult = vi.fn(async () => ({ success: true, answer: '# digest' }));
		const s = scheduler(consult, vi.fn());
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(consult).toHaveBeenCalled(), { interval: 5 });
		expect(s.status().heldOnBattery).toBe(false);
	});

	it('the local source with no model assigned asks nobody, like an agent source with no agent', async () => {
		config.digests = { enabled: true, source: 'local', agentId: 'agent-1', rollup: true };
		hasModel = false;
		const consult = vi.fn();
		const local = vi.fn();
		const s = scheduler(consult, local);
		s.onSegmentClosed(entry, T0);
		await new Promise((r) => setImmediate(r));
		expect(local).not.toHaveBeenCalled();
		expect(consult).not.toHaveBeenCalled();
		expect(s.status()).toMatchObject({ pending: 0, lastError: null });
		// Unwired Local Models (no writer at all) reads the same way.
		const bare = scheduler(consult);
		bare.onSegmentClosed(entry, T0);
		await new Promise((r) => setImmediate(r));
		expect(bare.status()).toMatchObject({ pending: 0, lastError: null });
	});

	it('an unclassified failure inside the local writer is recorded, and the queue keeps draining', async () => {
		config.digests = { enabled: true, source: 'local', agentId: null, rollup: false };
		const local = vi
			.fn()
			.mockRejectedValueOnce(new Error('engine exploded'))
			.mockResolvedValue({ success: true, answer: '- ok', writtenBy: 'local model `m`' });
		const s = scheduler(vi.fn(), local);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().lastError).toBe('engine exploded'));
		fs.writeFileSync(path.join(dir, 'segments', '2026-10-03', '1430Z.jsonl'), '{}\n');
		s.onSegmentClosed({ ...entry, file: 'segments/2026-10-03/1430Z.jsonl' }, T0 + 15 * 60_000);
		await vi.waitFor(() =>
			expect(fs.existsSync(path.join(dir, 'digests', '2026-10-03', '1430Z.md'))).toBe(true)
		);
	});

	it('asks the chosen agent with the segment path and untrusted warning, then writes the digest', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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
		expect(written).toContain('Written by agent `agent-1`.');
		expect(written).toContain('- worked on invoices');
		// The agent's answer is scrubbed like captured text.
		expect(written).toContain('[REDACTED_API_KEY]');
		expect(written).not.toContain('sk-ABCDEFGHIJKLMNOP1234');
		if (process.platform !== 'win32') expect(fs.statSync(out).mode & 0o777).toBe(0o600);
		expect(s.status().last15mFile).toBe('digests/2026-10-03/1415Z.md');
		expect(s.status().last15mAt).not.toBeNull();
	});

	it('hands the nearest earlier digest of the last hour for continuity', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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

	/**
	 * The continuity guard and the answer scrub live in the scheduler, so both
	 * writers get them. `writer` answers in order; `previousHanded(i)` says
	 * whether call `i` was handed the previous digest.
	 */
	function writerFor(source: 'agent' | 'local', answers: string[]) {
		config.digests = { enabled: true, source, agentId: 'agent-1', rollup: false };
		const fn = vi.fn();
		for (const answer of answers) {
			fn.mockResolvedValueOnce(
				source === 'agent'
					? { success: true, answer }
					: { success: true, answer, writtenBy: 'local model `Qwen3-Coder`' }
			);
		}
		const s = source === 'agent' ? scheduler(fn) : scheduler(vi.fn(), fn);
		const previousHanded = (i: number, earlier: string): boolean => {
			const arg = (fn.mock.calls[i] as unknown[])[0] as {
				question?: string;
				previousDigestPath?: string | null;
			};
			return source === 'agent'
				? arg.question!.includes(`The previous digest is at: ${earlier}`)
				: arg.previousDigestPath === earlier;
		};
		return { fn, s, previousHanded };
	}

	it.each(['agent', 'local'] as const)(
		'gives a quiet window no previous digest, so the %s writer cannot restate it',
		async (source) => {
			const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
			fs.mkdirSync(path.dirname(earlier), { recursive: true });
			fs.writeFileSync(earlier, '- earlier work');
			const { fn, s, previousHanded } = writerFor(source, ['- x', '- y']);
			s.onSegmentClosed({ ...entry, events: MIN_EVENTS_FOR_PREVIOUS_DIGEST - 1 }, T0);
			await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
			expect(previousHanded(0, earlier)).toBe(false);
			// At the threshold the same window is handed it.
			fs.writeFileSync(path.join(dir, 'segments', '2026-10-03', '1430Z.jsonl'), '{}\n');
			s.onSegmentClosed(
				{
					...entry,
					file: 'segments/2026-10-03/1430Z.jsonl',
					events: MIN_EVENTS_FOR_PREVIOUS_DIGEST,
				},
				T0 + 900_000
			);
			await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
			const nearest = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
			expect(previousHanded(1, nearest)).toBe(true);
		}
	);

	it.each(['agent', 'local'] as const)(
		'asks the %s writer again without the previous digest when the answer restates it',
		async (source) => {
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
			const { fn, s, previousHanded } = writerFor(source, [previousSummary, fresh]);
			s.onSegmentClosed(entry, T0);
			const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
			await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
			expect(fn).toHaveBeenCalledTimes(2);
			expect(previousHanded(0, earlier)).toBe(true);
			expect(previousHanded(1, earlier)).toBe(false);
			if (source === 'local') {
				expect((fn.mock.calls[1] as unknown[])[0]).toMatchObject({ previousDigestPath: null });
			}
			const written = fs.readFileSync(out, 'utf-8');
			expect(written).toContain('Calendar Check');
			expect(written).not.toContain('Bounty Review');
		}
	);

	it.each(['agent', 'local'] as const)(
		'keeps an answer from the %s writer that does not restate the previous digest',
		async (source) => {
			const earlier = path.join(dir, 'digests', '2026-10-03', '1400Z.md');
			fs.mkdirSync(path.dirname(earlier), { recursive: true });
			fs.writeFileSync(earlier, '**Bounty Review**\n\nThe person reviewed scanner status.\n');
			const { fn, s } = writerFor(source, [
				'**Calendar Check**\n\nThe person opened the calendar.',
			]);
			s.onSegmentClosed(entry, T0);
			const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
			await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
			expect(fn).toHaveBeenCalledTimes(1);
		}
	);

	it.each(['agent', 'local'] as const)(
		'scrubs a password the %s writer quoted in prose',
		async (source) => {
			const { s } = writerFor(source, [
				'- Sent the files; the password for all three is: juniper-meadow-amber59',
			]);
			s.onSegmentClosed(entry, T0);
			const out = path.join(dir, 'digests', '2026-10-03', '1415Z.md');
			await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
			const written = fs.readFileSync(out, 'utf-8');
			expect(written).not.toContain('juniper-meadow-amber59');
			expect(written).toContain('[REDACTED_SECRET]');
		}
	);

	it('drops a thread carried over from the previous digest that the window does not mention', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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

	it('never shows a half-written digest, and leaves none when the write fails', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1', rollup: true };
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
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
		const consult = vi.fn(async () => ({ success: false, error: 'busy' }));
		const s = scheduler(consult);
		s.onSegmentClosed(entry, T0);
		await vi.waitFor(() => expect(s.status().lastError).toBe('busy'));
		expect(fs.existsSync(path.join(dir, 'digests'))).toBe(false);
	});

	it('ignores closes before start() and after stop() (a close produced by shutting down)', async () => {
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
		const consult = vi.fn(async () => ({ success: true, answer: 'x' }));
		const unstarted = new DigestScheduler({
			storeDir: dir,
			getConfig: () => config,
			getConsult: () => consult,
			getLocalWriter: () => null,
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
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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
		config.digests = { enabled: true, source: 'agent', agentId: 'agent-1' };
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
