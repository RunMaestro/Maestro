/**
 * Tests for src/shared/autoDrive.ts: what may be stored as an agent's Auto Drive,
 * and what counts as a decision to send.
 */

import { describe, it, expect } from 'vitest';

import {
	activeAutoDrive,
	AUTO_DRIVE_DEFAULT_INSTRUCTIONS,
	AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH,
	AUTO_DRIVE_MAX_MESSAGE_LENGTH,
	boundAutoDriveTurn,
	chatTurnStatsOrigin,
	countConsecutiveAutoDrives,
	formatAutoDriveInput,
	parseAutoDriveEdit,
	parseAutoDriveReply,
	parseAutoDriveSettings,
	withAutoDriveEnabled,
} from '../../shared/autoDrive';

describe('parseAutoDriveSettings', () => {
	it('reads blank instructions as no setting, even beside a model', () => {
		expect(parseAutoDriveSettings({ instructions: '  ', model: 'agent-model' })).toBeUndefined();
		expect(parseAutoDriveSettings('Say yes')).toBeUndefined();
	});

	it('trims, caps, and drops an empty model', () => {
		const long = 'x'.repeat(AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH + 5);
		expect(parseAutoDriveSettings({ instructions: ` ${long}`, model: ' ' })).toEqual({
			enabled: true,
			instructions: 'x'.repeat(AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH),
		});
	});

	it('reads a setting saved before the switch: on, unless its model was off', () => {
		expect(parseAutoDriveSettings({ instructions: 'Say yes' })?.enabled).toBe(true);
		expect(parseAutoDriveSettings({ instructions: 'Say yes', model: 'off' })).toEqual({
			enabled: false,
			instructions: 'Say yes',
		});
	});

	it('answers turns only while it is switched on', () => {
		const settings = { enabled: true, instructions: 'Say yes' };
		expect(activeAutoDrive(settings)).toEqual(settings);
		expect(activeAutoDrive({ ...settings, enabled: false })).toBeUndefined();
	});
});

describe('withAutoDriveEnabled', () => {
	it('fills in the default only when there is nothing to follow', () => {
		const empty = { enabled: false, instructions: ' ' };
		expect(withAutoDriveEnabled(empty, true)).toEqual({
			enabled: true,
			instructions: AUTO_DRIVE_DEFAULT_INSTRUCTIONS,
		});
		const own = { enabled: true, instructions: 'Say yes', model: 'agent-model' };
		expect(withAutoDriveEnabled(own, false)).toEqual({ ...own, enabled: false });
		expect(withAutoDriveEnabled({ ...own, enabled: false }, true)).toEqual(own);
	});
});

describe('parseAutoDriveEdit', () => {
	const base = { enabled: true, instructions: 'Say yes', model: 'agent-model' };

	it('keeps the half a patch leaves out and clears the half it nulls', () => {
		expect(parseAutoDriveEdit({ instructions: 'Say no' }, base)).toEqual({
			ok: true,
			autoDrive: { enabled: true, instructions: 'Say no', model: 'agent-model' },
		});
		expect(parseAutoDriveEdit({ model: null }, base)).toEqual({
			ok: true,
			autoDrive: { enabled: true, instructions: 'Say yes' },
		});
	});

	it('is removed on null, whole or instructions', () => {
		expect(parseAutoDriveEdit(null, base)).toEqual({ ok: true, autoDrive: undefined });
		expect(parseAutoDriveEdit({ instructions: null }, base)).toEqual({
			ok: true,
			autoDrive: undefined,
		});
	});

	it('refuses a model that could never answer', () => {
		expect(parseAutoDriveEdit({ model: 'nonsense' }, base)).toMatchObject({ ok: false });
		expect(parseAutoDriveEdit({ model: 'off' }, base)).toMatchObject({ ok: false });
	});

	it('flips the switch alone, and starts an agent that has nothing from the default', () => {
		const off = { ...base, enabled: false };
		expect(parseAutoDriveEdit({ enabled: false }, base)).toEqual({ ok: true, autoDrive: off });
		expect(parseAutoDriveEdit({ enabled: true }, off)).toEqual({ ok: true, autoDrive: base });
		expect(parseAutoDriveEdit({ enabled: false })).toEqual({ ok: true, autoDrive: undefined });
		expect(parseAutoDriveEdit({ enabled: true })).toEqual({
			ok: true,
			autoDrive: { enabled: true, instructions: AUTO_DRIVE_DEFAULT_INSTRUCTIONS },
		});
	});

	it('switches on for new instructions, and leaves the switch alone for a new model', () => {
		const off = { ...base, enabled: false };
		expect(parseAutoDriveEdit({ instructions: 'Say no' }, off)).toMatchObject({
			autoDrive: { enabled: true },
		});
		expect(parseAutoDriveEdit({ model: null }, off)).toEqual({
			ok: true,
			autoDrive: { enabled: false, instructions: 'Say yes' },
		});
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

describe('chatTurnStatsOrigin', () => {
	it('files a turn Auto Drive started as delegated, and any other as a prompt', () => {
		expect(chatTurnStatsOrigin({ autoDrive: true })).toEqual({ source: 'auto', autoDrive: true });
		expect(chatTurnStatsOrigin({})).toEqual({ source: 'user' });
		expect(chatTurnStatsOrigin(undefined)).toEqual({ source: 'user' });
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
