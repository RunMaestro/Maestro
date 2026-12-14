/**
 * This window's phase for the Curtains: what each change from the main
 * process does from each phase, including a raise that lands mid-close.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { isCurtainsDownPhase, useCurtainsStore } from '../../../renderer/stores/curtainsStore';

const store = () => useCurtainsStore.getState();

beforeEach(() => useCurtainsStore.setState({ phase: 'idle', retreating: false }));

describe('curtainsStore', () => {
	it('closes with travel, then settles closed', () => {
		store().applyClosed(true);
		expect(store().phase).toBe('closing');
		store().settle('closing');
		expect(store().phase).toBe('closed');
	});

	it('comes up already closed in a window that opens behind closed curtains', () => {
		store().applyClosed(true, { instant: true });
		expect(store().phase).toBe('closed');
	});

	it('raises from closed and goes idle when the open finishes', () => {
		useCurtainsStore.setState({ phase: 'closed' });
		store().applyClosed(false);
		expect(store()).toMatchObject({ phase: 'opening', retreating: false });
		store().settle('opening');
		expect(store()).toMatchObject({ phase: 'idle', retreating: false });
	});

	it('a raise mid-close retreats instead of snapping shut first', () => {
		store().applyClosed(true);
		store().applyClosed(false);
		expect(store()).toMatchObject({ phase: 'opening', retreating: true });
	});

	it('ignores a stale settle and a repeat close', () => {
		store().applyClosed(true);
		store().settle('opening');
		expect(store().phase).toBe('closing');
		store().settle('closing');
		store().applyClosed(true);
		expect(store().phase).toBe('closed');
	});

	it('an open while already open does nothing', () => {
		store().applyClosed(false);
		expect(store().phase).toBe('idle');
	});

	it('only closing and closed own the keyboard', () => {
		expect(isCurtainsDownPhase('closing')).toBe(true);
		expect(isCurtainsDownPhase('closed')).toBe(true);
		expect(isCurtainsDownPhase('opening')).toBe(false);
		expect(isCurtainsDownPhase('idle')).toBe(false);
	});
});
