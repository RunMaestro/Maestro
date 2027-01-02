/**
 * @vitest-environment node
 *
 * Which conversations join the token proxy's holdout test, and that one which has
 * joined never changes arm: a switch midway rewrites the provider's prompt cache,
 * the very cost the test measures.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	conversationKey,
	createHoldoutEnrollment,
	holdoutArmFor,
	type RecordedConversation,
} from '../../../../main/local-models/proxy/holdout';

const NEW: RecordedConversation = { seen: false, arm: null };

function enrollment(
	overrides: { on?: boolean; recorded?: () => RecordedConversation | null } = {}
) {
	const state = { on: overrides.on ?? true };
	const recorded = vi.fn(overrides.recorded ?? (() => NEW));
	return { state, recorded, test: createHoldoutEnrollment({ isOn: () => state.on, recorded }) };
}

describe('conversationKey', () => {
	it('hashes the id Claude Code or Codex sends, apart for each route', () => {
		const claude = conversationKey('anthropic', { 'x-claude-code-session-id': 'abc' });
		expect(claude).toMatch(/^[0-9a-f]{32}$/);
		expect(claude).not.toContain('abc');
		expect(conversationKey('anthropic', { 'x-claude-code-session-id': 'abc' })).toBe(claude);
		expect(conversationKey('openai', { 'session-id': 'abc' })).not.toBe(claude);
	});

	it('is null for a client that names no conversation', () => {
		expect(conversationKey('anthropic', {})).toBeNull();
		expect(conversationKey('anthropic', { 'session-id': '  ' })).toBeNull();
	});
});

describe('holdoutArmFor', () => {
	it('is stable, and splits conversations about evenly', () => {
		const keys = Array.from({ length: 2000 }, (_, i) => `conversation-${i}`);
		const heldOut = keys.filter((key) => holdoutArmFor(key) === 'held-out');

		expect(heldOut.length).toBeGreaterThan(900);
		expect(heldOut.length).toBeLessThan(1100);
		expect(heldOut.every((key) => holdoutArmFor(key) === 'held-out')).toBe(true);
	});
});

describe('createHoldoutEnrollment', () => {
	it('enrolls a conversation that opens while the test is on', () => {
		const { test, recorded } = enrollment();

		expect(test.armOf('k', () => true)).toBe(holdoutArmFor('k'));
		// The second request holds the model's answer. It keeps the arm, without a lookup.
		expect(test.armOf('k', () => false)).toBe(holdoutArmFor('k'));
		expect(recorded).toHaveBeenCalledTimes(1);
	});

	it('leaves out a conversation that was already under way, for good', () => {
		const resumed = enrollment();
		expect(resumed.test.armOf('k', () => false)).toBeNull();
		expect(resumed.test.armOf('k', () => true)).toBeNull();

		const carriedBefore = enrollment({ recorded: () => ({ seen: true, arm: null }) });
		expect(carriedBefore.test.armOf('k', () => true)).toBeNull();

		const openedWhileOff = enrollment({ on: false });
		expect(openedWhileOff.test.armOf('k', () => true)).toBeNull();
		openedWhileOff.state.on = true;
		expect(openedWhileOff.test.armOf('k', () => true)).toBeNull();
	});

	it('keeps the arm after a restart and after the test is turned off', () => {
		const { test } = enrollment({ on: false, recorded: () => ({ seen: true, arm: 'held-out' }) });

		expect(test.armOf('k', () => false)).toBe('held-out');
	});

	it('decides nothing while the rows cannot be read, and asks again', () => {
		let answer: RecordedConversation | null = null;
		const { test } = enrollment({ recorded: () => answer });
		expect(test.armOf('k', () => true)).toBeNull();

		answer = { seen: true, arm: 'compressed' };
		expect(test.armOf('k', () => false)).toBe('compressed');
	});
});
