import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	SOFT_KEYBOARD_HOLDER_ATTR,
	SOFT_KEYBOARD_HOLD_MS,
	SOFT_KEYBOARD_WAIT_MS,
	openWithSoftKeyboard,
} from '../../../renderer/utils/softKeyboard';
import { openCommandPalette } from '../../../renderer/services/commandPalette';
import { useModalStore } from '../../../renderer/stores/modalStore';

const env = vi.hoisted(() => ({ web: true, coarse: true }));
vi.mock('../../../renderer/utils/runtimeContext', async (original) => ({
	...(await original<object>()),
	isWebDesktop: () => env.web,
}));
vi.mock('../../../renderer/utils/touch', async (original) => ({
	...(await original<object>()),
	isCoarsePointer: () => env.coarse,
}));

const holders = () => document.querySelectorAll(`[${SOFT_KEYBOARD_HOLDER_ATTR}]`);

describe('openWithSoftKeyboard', () => {
	let viewport: EventTarget & { height: number };
	const raiseKeyboard = () => {
		viewport.height = window.innerHeight - 330;
		viewport.dispatchEvent(new Event('resize'));
	};
	const mountField = () => {
		const field = document.body.appendChild(document.createElement('input'));
		field.focus();
		return field;
	};

	beforeEach(() => {
		vi.useFakeTimers();
		Object.assign(env, { web: true, coarse: true });
		viewport = Object.assign(new EventTarget(), { height: window.innerHeight });
		vi.stubGlobal('visualViewport', viewport);
	});
	afterEach(() => {
		vi.runAllTimers();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		document.body.replaceChildren();
		useModalStore.getState().closeModal('quickAction');
	});

	it('focuses a text field in the tap, and opens only when the keyboard is up', () => {
		const open = vi.fn();
		openWithSoftKeyboard(open);
		expect(document.activeElement).toBe(holders()[0]);
		// Opening now would move focus and cancel the keyboard (iOS Safari).
		viewport.dispatchEvent(new Event('resize'));
		expect(open).not.toHaveBeenCalled();
		raiseKeyboard();
		expect(open).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(SOFT_KEYBOARD_WAIT_MS);
		expect(open).toHaveBeenCalledOnce();
	});

	it('opens at once when the keyboard is already up', () => {
		raiseKeyboard();
		const open = vi.fn();
		openWithSoftKeyboard(open);
		expect(open).toHaveBeenCalledOnce();
	});

	it('opens without a keyboard when none comes', () => {
		const open = vi.fn();
		openWithSoftKeyboard(open);
		vi.advanceTimersByTime(SOFT_KEYBOARD_WAIT_MS);
		expect(open).toHaveBeenCalledOnce();
	});

	it('hands over to the real field and cleans up', () => {
		let field: HTMLInputElement | null = null;
		openWithSoftKeyboard(() => {
			field = mountField();
		});
		raiseKeyboard();
		vi.advanceTimersByTime(0);
		expect(holders()).toHaveLength(0);
		expect(document.activeElement).toBe(field);
	});

	it('gives up when no field ever takes over', () => {
		openWithSoftKeyboard(() => {});
		raiseKeyboard();
		vi.advanceTimersByTime(SOFT_KEYBOARD_HOLD_MS);
		expect(holders()).toHaveLength(0);
	});

	it('a second tap replaces the first', () => {
		const first = vi.fn();
		const second = vi.fn();
		openWithSoftKeyboard(first);
		openWithSoftKeyboard(second);
		expect(holders()).toHaveLength(1);
		raiseKeyboard();
		vi.advanceTimersByTime(SOFT_KEYBOARD_WAIT_MS);
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledOnce();
	});

	it.each([
		['the Electron app', { web: false, coarse: true }],
		['a mouse', { web: true, coarse: false }],
	])('is a plain call with %s', (_name, state) => {
		Object.assign(env, state);
		const open = vi.fn();
		openWithSoftKeyboard(open);
		expect(open).toHaveBeenCalledOnce();
		expect(holders()).toHaveLength(0);
	});

	it.each(['main', 'agents'] as const)('the %s palette opener uses it', (mode) => {
		openCommandPalette(mode);
		expect(document.activeElement).toBe(holders()[0]);
		raiseKeyboard();
		expect(useModalStore.getState().getData('quickAction')).toEqual({ initialMode: mode });
	});
});
