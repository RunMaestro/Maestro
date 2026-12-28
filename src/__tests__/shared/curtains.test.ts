/**
 * The Curtains' shared rules: which actions the CLI may send, what each one
 * leaves the flag at, and the one line under "Intermission" (counts only).
 */
import { describe, it, expect } from 'vitest';
import {
	curtainsAudienceLine,
	curtainsClosedAfter,
	describeCurtainsState,
	parseCurtainsCommandRequest,
} from '../../shared/curtains';

describe('parseCurtainsCommandRequest', () => {
	it.each(['close', 'open', 'toggle', 'status'])('accepts %s', (action) => {
		expect(parseCurtainsCommandRequest({ action })).toEqual({ ok: true, request: { action } });
	});

	it('refuses anything else, naming the choices', () => {
		const parsed = parseCurtainsCommandRequest({ action: 'lower' });
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain('close, open, toggle, status');
	});
});

describe('curtainsClosedAfter', () => {
	it.each([
		[false, 'close', true],
		[true, 'close', true],
		[true, 'open', false],
		[false, 'open', false],
		[false, 'toggle', true],
		[true, 'toggle', false],
		[true, 'status', true],
		[false, 'status', false],
	] as const)('closed=%s then %s -> %s', (closed, action, expected) => {
		expect(curtainsClosedAfter(closed, action)).toBe(expected);
	});
});

describe('curtainsAudienceLine', () => {
	it.each([
		[{ working: 0, waiting: 0 }, 'The house is quiet'],
		[{ working: 1, waiting: 0 }, '1 agent still playing'],
		[{ working: 3, waiting: 0 }, '3 agents still playing'],
		[{ working: 0, waiting: 1 }, '1 agent needs you'],
		[{ working: 0, waiting: 2 }, '2 agents need you'],
		[{ working: 3, waiting: 1 }, '1 agent needs you, 3 still playing'],
	])('%o -> %s', (audience, line) => {
		expect(curtainsAudienceLine(audience)).toBe(line);
	});
});

it('describes the state in two words', () => {
	expect(describeCurtainsState({ closed: true, changedAt: 1 })).toBe('Curtains closed');
	expect(describeCurtainsState({ closed: false, changedAt: 1 })).toBe('Curtains open');
});
