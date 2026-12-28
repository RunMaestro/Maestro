/**
 * @file prompt-echo.test.ts
 * @description Tests for src/maestro-p/prompt-echo.ts - the check that the
 * prompt claude logged is the prompt maestro-p typed into its TUI.
 */

import { describe, expect, it } from 'vitest';

import {
	checkPromptEcho,
	echoHasUntypedText,
	isPromptEchoVerifiable,
	normalizePromptForEcho,
	promptEchoText,
} from '../../maestro-p/prompt-echo';

// A multi-paragraph prompt comfortably larger than a PTY input queue (1,022 bytes).
function longPrompt(): string {
	const paragraphs: string[] = [];
	for (let i = 0; i < 40; i += 1) {
		paragraphs.push(`Rule ${i}: keep paragraph ${i} intact, it matters to the run.`);
	}
	return paragraphs.join('\n\n');
}

describe('normalizePromptForEcho', () => {
	it('drops whitespace and control characters, keeping content', () => {
		expect(normalizePromptForEcho(' a b\r\n\tc\x00d\x7f ')).toBe('abcd');
	});
});

describe('isPromptEchoVerifiable', () => {
	it('accepts ordinary prompts', () => {
		expect(isPromptEchoVerifiable('Summarize the diff')).toBe(true);
	});

	it('skips slash commands and bash-mode input, which claude rewrites before logging', () => {
		expect(isPromptEchoVerifiable('/compact')).toBe(false);
		expect(isPromptEchoVerifiable('  !ls -la')).toBe(false);
	});

	it('skips blank prompts', () => {
		expect(isPromptEchoVerifiable(' \n\t')).toBe(false);
	});
});

describe('promptEchoText', () => {
	it('returns string content of a plain user row', () => {
		expect(promptEchoText({ type: 'user', message: { role: 'user', content: 'hello' } })).toBe(
			'hello'
		);
	});

	it('joins text blocks of an array-content user row', () => {
		const entry = {
			type: 'user',
			message: {
				content: [
					{ type: 'text', text: 'first ' },
					{ type: 'image', source: {} },
					{ type: 'text', text: 'second' },
				],
			},
		};
		expect(promptEchoText(entry)).toBe('first second');
	});

	it('returns null for rows that are not a typed prompt', () => {
		expect(promptEchoText({ type: 'assistant', message: { content: 'hi' } })).toBeNull();
		expect(promptEchoText({ type: 'user', isMeta: true, message: { content: 'ctx' } })).toBeNull();
		expect(
			promptEchoText({ type: 'user', isCompactSummary: true, message: { content: 'sum' } })
		).toBeNull();
		expect(
			promptEchoText({
				type: 'user',
				message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
			})
		).toBeNull();
		expect(
			promptEchoText({ type: 'user', message: { content: [{ type: 'image', source: {} }] } })
		).toBeNull();
		expect(promptEchoText({ type: 'user' })).toBeNull();
	});

	// A background task stopped as the previous turn's TUI quit: claude wrote
	// this row after the next run started typing, and it failed that run with
	// prompt_replaced.
	it('returns null for rows claude wrote itself', () => {
		const notice = '<task-notification>\n<task-id>t1</task-id>\n<status>stopped</status>';
		expect(
			promptEchoText({
				type: 'user',
				origin: { kind: 'task-notification' },
				promptSource: 'system',
				rowSource: 'harness',
				queueTranscriptOnly: true,
				message: { role: 'user', content: notice },
			})
		).toBeNull();
		expect(
			promptEchoText({
				type: 'user',
				origin: { kind: 'task-notification', producer: 'session-task' },
				message: { role: 'user', content: notice },
			})
		).toBeNull();
		expect(
			promptEchoText({ type: 'user', promptSource: 'system', message: { content: notice } })
		).toBeNull();
	});

	it('keeps typed and queued prompts, tagged or not', () => {
		for (const tags of [
			{ origin: { kind: 'human' }, promptSource: 'typed' },
			{ origin: { kind: 'human' }, promptSource: 'queued' },
			{ promptSource: 'typed' },
			{},
		]) {
			expect(promptEchoText({ type: 'user', ...tags, message: { content: 'hello' } })).toBe(
				'hello'
			);
		}
	});
});

describe('echoHasUntypedText', () => {
	it('is false for an echo that only lost text, wherever the hole is', () => {
		const sent = 'first part. middle part. last part.';
		expect(echoHasUntypedText(sent, sent)).toBe(false);
		expect(echoHasUntypedText(sent, 'first part.')).toBe(false);
		expect(echoHasUntypedText(sent, 'last part.')).toBe(false);
		expect(echoHasUntypedText(sent, 'first part. last part.')).toBe(false);
		expect(echoHasUntypedText('ends in C:\\temp\\', 'ends in C:\\temp')).toBe(false);
	});

	// Measured live: two runs resumed one session, and the first one to read a
	// prompt row read the OTHER run's prompt.
	it("is true for another run's prompt", () => {
		expect(echoHasUntypedText('Reply with exactly R1-OK', 'Reply with exactly R2-OK')).toBe(true);
		expect(echoHasUntypedText('summarize the diff', 'Write a one-line synopsis')).toBe(true);
	});
});

describe('checkPromptEcho', () => {
	it('passes when claude logged exactly what was typed', () => {
		const prompt = longPrompt();
		expect(checkPromptEcho(prompt, prompt)).toBeNull();
	});

	it('passes when the editor only changed whitespace (trimmed, CRLF, re-wrapped)', () => {
		const prompt = `${longPrompt()}\n`;
		const logged = prompt.replace(/\n/g, '\r\n').replace(/: /g, ':  ').trim();
		expect(checkPromptEcho(prompt, logged)).toBeNull();
	});

	it('passes when the editor composed decomposed Unicode (NFD in, NFC logged)', () => {
		// The Pedsidian command-bus failure: iMessage context carried "Lagardère"
		// and claude logged "Lagardère", so a whole prompt read as truncated.
		const prompt = `${longPrompt()}\n\nParadies Lagardère (Hut's) and more.`;
		expect(checkPromptEcho(prompt, prompt.normalize('NFC'))).toBeNull();
	});

	it('passes when the editor dropped invisible format characters (zero-width space)', () => {
		// The 2026-11-22 Pedsidian command-bus failures: a forwarded email held
		// "coming up soon​." and claude logged it without the U+200B, so the
		// same prompt failed as truncated on all three retries.
		const prompt = `${longPrompt()}\n\nYour payment is coming up soon​.\nWord‍joiner­hyphen﻿ end.`;
		const logged = prompt.replace(/[​‍­﻿]/g, '');
		expect(checkPromptEcho(prompt, logged)).toBeNull();
	});

	it('points the snippet at the hole even after a zero-width space', () => {
		const prompt = `Soon​. ${longPrompt()}`;
		const holeStart = prompt.indexOf('Rule 5:');
		const logged = (prompt.slice(0, holeStart) + prompt.slice(holeStart + 1022)).replace('​', '');
		const mismatch = checkPromptEcho(prompt, logged);
		expect(mismatch).not.toBeNull();
		expect(mismatch!.missingFrom.startsWith('Rule 5:')).toBe(true);
	});

	it('passes when the editor logged part of the typing as a paste', () => {
		// claude 2.1.294+ wraps a span it read as a paste in paste markers; the
		// synopsis turns that failed this way had every character inside them.
		const prompt = `Give a brief synopsis.\n\n${longPrompt()}`;
		const split = prompt.indexOf('Rule 3:');
		const logged = `\n\n<pasted_content id="bb60">\n${prompt.slice(0, split)}\n</pasted_content id="bb60">\n\n${prompt.slice(split)}`;
		expect(checkPromptEcho(prompt, logged)).toBeNull();
	});

	it('passes a prompt that holds a paste marker, which claude records escaped', () => {
		// Measured on claude 2.1.353: the literal tag was logged as `<\pasted_content`.
		const prompt = 'Literal: <pasted_content id="1">fake</pasted_content id="1"> end';
		const logged = 'Literal: <\\pasted_content id="1">fake<\\/pasted_content id="1"> end';
		expect(checkPromptEcho(prompt, logged)).toBeNull();
	});

	it('still fails a real hole inside a paste-wrapped echo', () => {
		const prompt = longPrompt();
		const logged = `<pasted_content id="855e">\n${prompt.slice(1022)}\n</pasted_content id="855e">`;
		const mismatch = checkPromptEcho(prompt, logged);
		expect(mismatch).not.toBeNull();
		expect(mismatch!.missingFrom.startsWith('Rule 0:')).toBe(true);
	});

	it('points the snippet at the hole even after a decomposed character', () => {
		const prompt = `Café first. ${longPrompt()}`;
		const holeStart = prompt.indexOf('Rule 5:');
		const logged = (prompt.slice(0, holeStart) + prompt.slice(holeStart + 1022)).normalize('NFC');
		const mismatch = checkPromptEcho(prompt, logged);
		expect(mismatch).not.toBeNull();
		expect(mismatch!.missingFrom.startsWith('Rule 5:')).toBe(true);
	});

	it('fails on the Cue failure: a 1,022-byte hole in the middle of the prompt', () => {
		const prompt = longPrompt();
		const holeStart = 900;
		const logged = prompt.slice(0, holeStart) + prompt.slice(holeStart + 1022);
		const mismatch = checkPromptEcho(prompt, logged);
		expect(mismatch).not.toBeNull();
		expect(mismatch!.sentBytes - mismatch!.receivedBytes).toBe(1022);
		// The snippet starts where claude stopped receiving the prompt.
		const expected = prompt
			.slice(holeStart, holeStart + 80)
			.replace(/\s+/g, ' ')
			.trim();
		expect(mismatch!.missingFrom.startsWith(expected.slice(0, 20))).toBe(true);
	});

	it('fails when the head of the prompt was lost', () => {
		const prompt = longPrompt();
		const mismatch = checkPromptEcho(prompt, prompt.slice(1022));
		expect(mismatch).not.toBeNull();
		expect(mismatch!.missingFrom.startsWith('Rule 0:')).toBe(true);
	});

	it('fails when the tail of the prompt was lost', () => {
		const prompt = longPrompt();
		expect(checkPromptEcho(prompt, prompt.slice(0, prompt.length - 1022))).not.toBeNull();
	});
});
