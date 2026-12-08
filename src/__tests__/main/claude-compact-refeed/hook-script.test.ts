/**
 * Runs the generated compact re-feed hook the way Claude Code does: JSON on
 * stdin, JSON on stdout. It must hand back only what the user typed, and on any
 * other input stay silent and exit 0 so a compaction is never blocked.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	COMPACT_REFEED_ONE_MAX,
	COMPACT_REFEED_PIN_CHARS,
	COMPACT_REFEED_RECENT_MAX,
	getCompactRefeedHookScript,
} from '../../../main/claude-compact-refeed/hook-script';

let dir: string;
let scriptPath: string;

beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-refeed-'));
	scriptPath = path.join(dir, 'compact-refeed.js');
	fs.writeFileSync(scriptPath, getCompactRefeedHookScript());
});

afterAll(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
	type: 'user',
	message: { role: 'user', content },
	...extra,
});

function writeTranscript(name: string, entries: unknown[]): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
	return file;
}

function runHook(input: string): { status: number | null; stdout: string } {
	const result = spawnSync(process.execPath, [scriptPath], { input, encoding: 'utf8' });
	return { status: result.status, stdout: result.stdout };
}

function refed(transcriptPath: string): string {
	const { status, stdout } = runHook(
		JSON.stringify({ source: 'compact', transcript_path: transcriptPath })
	);
	expect(status).toBe(0);
	const output = JSON.parse(stdout);
	expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
	return output.hookSpecificOutput.additionalContext as string;
}

describe('compact re-feed hook script', () => {
	it("returns only the user's own prompts, pinned ones apart, newest copy kept", () => {
		const transcript = writeTranscript('mixed.jsonl', [
			user('first ask'),
			{
				type: 'assistant',
				message: { role: 'assistant', content: [{ type: 'text', text: 'user said' }] },
			},
			user([{ type: 'tool_result', tool_use_id: 't1', content: 'tool output' }], {
				toolUseResult: {},
			}),
			user('<task-notification>\n<task-id>x</task-id>\n</task-notification>'),
			user('<bash-input>ls</bash-input>'),
			user('<system-reminder>injected</system-reminder>', { isMeta: true }),
			{ type: 'system', subtype: 'scheduled_task_fire', taskId: 'abc1', prompt: 'Check the' },
			user('Check the PR', { isMeta: true }),
			{ type: 'attachment', attachment: { type: 'queued_command', prompt: 'mid-turn note' } },
			user([{ type: 'text', text: 'pin: never push' }]),
			user('This session is being continued...', { isCompactSummary: true }),
			user([{ type: 'text', text: '[Request interrupted by user]' }]),
			user('first ask'),
		]);

		const context = refed(transcript);

		expect(context).toContain('They are not new requests');
		expect(context).toContain('## Pinned prompts (always apply)\n- pin: never push');
		expect(context).toContain(
			"## The user's last 3 prompts, oldest first (the last one is the current ask)\n" +
				'1. [scheduled task abc1] Check the PR\n2. mid-turn note\n3. first ask'
		);
		for (const hidden of [
			'tool output',
			'task-notification',
			'bash-input',
			'injected',
			'continued',
			'interrupted',
		]) {
			expect(context).not.toContain(hidden);
		}
	});

	it('keeps the newest prompts within the budget and cuts a long one', () => {
		const prompts = Array.from({ length: 20 }, (_, i) => user(`ask ${i}`));
		const transcript = writeTranscript('many.jsonl', [
			...prompts,
			user('x'.repeat(COMPACT_REFEED_ONE_MAX + 50)),
		]);

		const context = refed(transcript);

		expect(context).toContain(`## The user's last ${COMPACT_REFEED_RECENT_MAX} prompts`);
		expect(context).not.toContain('ask 8\n');
		expect(context).toContain('ask 19');
		expect(context).toContain('...[cut; full text in the transcript]');
	});

	it('leaves out slash-command bookkeeping such as /compact', () => {
		const transcript = writeTranscript('commands.jsonl', [
			user('fix the flaky test'),
			user(
				'<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'
			),
			user('<command-message>compact</command-message>'),
			user('<local-command-stdout>Compacted</local-command-stdout>'),
		]);

		const context = refed(transcript);

		expect(context).toContain("## The user's last 1 prompts");
		expect(context).toContain('1. fix the flaky test');
		expect(context).not.toContain('command-');
	});

	it('keeps the newest pins within the budget and counts the ones shown nowhere', () => {
		const size = Math.floor(COMPACT_REFEED_PIN_CHARS / 2) + 100;
		const pin = (n: number) => `pin: rule ${n} ` + 'x'.repeat(size);
		const later = Array.from({ length: COMPACT_REFEED_RECENT_MAX }, (_, i) => user(`later ${i}`));
		const transcript = writeTranscript('pins.jsonl', [
			user(pin(1)),
			user(pin(2)),
			user(pin(3)),
			...later,
		]);

		const context = refed(transcript);

		expect(context).toContain('- pin: rule 3 ');
		expect(context).not.toContain('pin: rule 2 ');
		expect(context).not.toContain('pin: rule 1 ');
		expect(context).toContain(
			'- (2 older pinned prompt(s) did not fit; they are in the transcript.)'
		);
	});

	it('shows an older pin among the newest prompts instead of counting it', () => {
		const size = Math.floor(COMPACT_REFEED_PIN_CHARS / 2) + 100;
		const pin = (n: number) => `pin: rule ${n} ` + 'x'.repeat(size);
		const transcript = writeTranscript('pins-recent.jsonl', [
			user(pin(1)),
			user(pin(2)),
			user('go'),
		]);

		const context = refed(transcript);

		expect(context).toContain('- pin: rule 2 ');
		expect(context).toContain('1. pin: rule 1 ');
		expect(context).not.toContain('did not fit');
	});

	it('counts an omitted pin that clips to the same text as a shown one', () => {
		// Two different pins that share their first COMPACT_REFEED_ONE_MAX
		// characters clip to the same text; only the newer fits the pin budget.
		const head = 'pin: ' + 'x'.repeat(COMPACT_REFEED_ONE_MAX);
		const later = Array.from({ length: COMPACT_REFEED_RECENT_MAX }, (_, i) => user(`later ${i}`));
		const transcript = writeTranscript('pins-same-head.jsonl', [
			user(head + ' older ending'),
			user(head + ' newer ending'),
			...later,
		]);

		const context = refed(transcript);

		expect(context.split('\n').filter((line) => line.startsWith('- pin: '))).toHaveLength(1);
		expect(context).toContain(
			'- (1 older pinned prompt(s) did not fit; they are in the transcript.)'
		);
	});

	it('picks pins newest first and lists them oldest first', () => {
		// Each pin takes a third of the budget, so the newest three fit and the
		// oldest does not.
		const size = Math.floor(COMPACT_REFEED_PIN_CHARS / 3) - 20;
		const pin = (n: number) => `pin: rule ${n} ` + 'x'.repeat(size);
		const later = Array.from({ length: COMPACT_REFEED_RECENT_MAX }, (_, i) => user(`later ${i}`));
		const transcript = writeTranscript('pins-order.jsonl', [
			user(pin(1)),
			user(pin(2)),
			user(pin(3)),
			user(pin(4)),
			...later,
		]);

		const listed = refed(transcript)
			.split('\n')
			.filter((line) => line.startsWith('- pin: '))
			.map((line) => line.slice(0, '- pin: rule N'.length));

		expect(listed).toEqual(['- pin: rule 2', '- pin: rule 3', '- pin: rule 4']);
	});

	it('keeps the latest prompt last as the current ask, even when it is a pin', () => {
		const transcript = writeTranscript('latest-pin.jsonl', [
			user('Explain design A'),
			user('pin: implement design B instead'),
		]);

		const context = refed(transcript);

		expect(context).toContain(
			'## Pinned prompts (always apply)\n- pin: implement design B instead'
		);
		expect(context).toMatch(/1\. Explain design A\n2\. pin: implement design B instead$/);
	});

	it.each([
		['a normal start', JSON.stringify({ source: 'startup', transcript_path: '/nope' })],
		['input that is not JSON', 'not json'],
		[
			'a missing transcript',
			JSON.stringify({ source: 'compact', transcript_path: '/no/such/file.jsonl' }),
		],
		['no transcript path', JSON.stringify({ source: 'compact' })],
	])('stays silent and exits 0 on %s', (_label, input) => {
		expect(runHook(input)).toEqual({ status: 0, stdout: '' });
	});

	it('stays silent when the transcript holds no prompt of the user', () => {
		const transcript = writeTranscript('empty.jsonl', [
			user('<bash-input>ls</bash-input>'),
			'garbage line',
		]);
		expect(runHook(JSON.stringify({ source: 'compact', transcript_path: transcript }))).toEqual({
			status: 0,
			stdout: '',
		});
	});
});
