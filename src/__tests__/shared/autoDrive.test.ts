/**
 * Tests for src/shared/autoDrive.ts: what may be stored as an agent's Auto Drive,
 * and what counts as a decision to send.
 */

import { describe, it, expect } from 'vitest';

import {
	AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH,
	AUTO_DRIVE_MAX_MESSAGE_LENGTH,
	boundAutoDriveTurn,
	countConsecutiveAutoDrives,
	formatAutoDriveInput,
	parseAutoDriveEdit,
	parseAutoDriveReply,
	parseAutoDriveSettings,
} from '../../shared/autoDrive';

describe('parseAutoDriveSettings', () => {
	it('reads blank instructions as no setting, even beside a model', () => {
		expect(parseAutoDriveSettings({ instructions: '  ', model: 'agent-model' })).toBeUndefined();
		expect(parseAutoDriveSettings('Say yes')).toBeUndefined();
	});

	it('trims, caps, and drops an empty model', () => {
		const long = 'x'.repeat(AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH + 5);
		expect(parseAutoDriveSettings({ instructions: ` ${long}`, model: ' ' })).toEqual({
			instructions: 'x'.repeat(AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH),
		});
	});
});

describe('parseAutoDriveEdit', () => {
	const base = { instructions: 'Say yes', model: 'agent-model' };

	it('keeps the half a patch leaves out and clears the half it nulls', () => {
		expect(parseAutoDriveEdit({ instructions: 'Say no' }, base)).toEqual({
			ok: true,
			autoDrive: { instructions: 'Say no', model: 'agent-model' },
		});
		expect(parseAutoDriveEdit({ model: null }, base)).toEqual({
			ok: true,
			autoDrive: { instructions: 'Say yes' },
		});
	});

	it('turns off on null, whole or instructions', () => {
		expect(parseAutoDriveEdit(null, base)).toEqual({ ok: true, autoDrive: undefined });
		expect(parseAutoDriveEdit({ instructions: null }, base)).toEqual({
			ok: true,
			autoDrive: undefined,
		});
	});

	it('refuses a model that could never answer', () => {
		expect(parseAutoDriveEdit({ model: 'nonsense' }, base)).toMatchObject({ ok: false });
	});
});

describe('parseAutoDriveReply', () => {
	it('sends only on an explicit true beside a message', () => {
		expect(parseAutoDriveReply({ reason: 'Cheap', send: true, message: ' Go ahead. ' })).toEqual({
			action: 'send',
			message: 'Go ahead.',
			reason: 'Cheap',
		});
		expect(parseAutoDriveReply({ reason: 'Unclear', send: false, message: 'Go' })).toEqual({
			action: 'stop',
			reason: 'Unclear',
		});
	});

	it.each([null, [], 'yes', { send: 'true', message: 'Go' }, { send: true, message: ' ' }])(
		'reads %j as no decision',
		(value) => {
			expect(parseAutoDriveReply(value)).toBeNull();
		}
	);

	it('caps the message', () => {
		const reply = parseAutoDriveReply({ send: true, message: 'y'.repeat(9000), reason: '' });
		expect(reply).toMatchObject({ message: 'y'.repeat(AUTO_DRIVE_MAX_MESSAGE_LENGTH) });
	});
});

describe('the input', () => {
	it('keeps the end of a long reply, where the question is', () => {
		const { reply } = boundAutoDriveTurn({ reply: `${'a'.repeat(20_000)} Shall I proceed?` });
		expect(reply.endsWith('Shall I proceed?')).toBe(true);
		expect(reply.length).toBeLessThan(9000);
	});

	it('separates the instructions from the conversation', () => {
		expect(formatAutoDriveInput(' Say yes ', { request: 'Fix it', reply: 'Proceed?' })).toBe(
			'<instructions>\nSay yes\n</instructions>\n\n<request>\nFix it\n</request>\n\n<reply>\nProceed?\n</reply>'
		);
	});
});

describe('countConsecutiveAutoDrives', () => {
	it('counts back to the last message somebody else sent', () => {
		const auto = { source: 'user', autoDrive: true };
		const reply = { source: 'ai' };
		expect(countConsecutiveAutoDrives([auto, { source: 'user' }, reply, auto, reply, auto])).toBe(
			2
		);
		expect(countConsecutiveAutoDrives([auto, reply, { source: 'user' }, reply])).toBe(0);
	});
});
