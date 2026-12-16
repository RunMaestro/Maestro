/**
 * Tests for hooks/utils/useBracketTabCycle - the one Cmd/Ctrl+Shift+[ / ]
 * matcher every tabbed surface uses. Besides the cycling itself, these pin the
 * three ways the hand-rolled copies broke in the shipped app: a key pressed
 * inside a container that stops propagation, the `{` / `}` spelling Shift
 * gives on Windows/Linux, and Cmd-only matching. They also pin that exactly one
 * surface acts per keypress (the most recent claimant) and that a shortcut
 * recorder keeps the chord.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
	bracketCycleStep,
	cycleValue,
	KEY_RECORDER_ATTRIBUTE,
	useBracketCycle,
	useBracketTabCycle,
} from '../../../../renderer/hooks/utils/useBracketTabCycle';

interface FireOptions {
	key?: string;
	code?: string;
	meta?: boolean;
	ctrl?: boolean;
	shift?: boolean;
	alt?: boolean;
	target?: EventTarget;
}

function fire(side: '[' | ']', opts: FireOptions = {}) {
	const event = new KeyboardEvent('keydown', {
		key: opts.key ?? side,
		code: opts.code ?? (side === '[' ? 'BracketLeft' : 'BracketRight'),
		metaKey: opts.meta ?? true,
		ctrlKey: opts.ctrl ?? false,
		shiftKey: opts.shift ?? true,
		altKey: opts.alt ?? false,
		cancelable: true,
		bubbles: true,
	});
	(opts.target ?? window).dispatchEvent(event);
	return event;
}

const MODES: readonly ('spec' | 'goal')[] = ['spec', 'goal'];

afterEach(() => {
	document.body.replaceChildren();
});

describe('bracketCycleStep', () => {
	const ev = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

	it('reads the physical key and both spellings of e.key', () => {
		expect(bracketCycleStep(ev({ code: 'BracketLeft', metaKey: true, shiftKey: true }))).toBe(-1);
		expect(bracketCycleStep(ev({ key: '{', ctrlKey: true, shiftKey: true }))).toBe(-1);
		expect(bracketCycleStep(ev({ key: '[', metaKey: true, shiftKey: true }))).toBe(-1);
		expect(bracketCycleStep(ev({ code: 'BracketRight', ctrlKey: true, shiftKey: true }))).toBe(1);
		expect(bracketCycleStep(ev({ key: '}', metaKey: true, shiftKey: true }))).toBe(1);
	});

	it('needs Cmd or Ctrl, needs Shift, and refuses Alt', () => {
		expect(bracketCycleStep(ev({ code: 'BracketLeft', shiftKey: true }))).toBe(0);
		expect(bracketCycleStep(ev({ code: 'BracketLeft', metaKey: true }))).toBe(0);
		expect(
			bracketCycleStep(ev({ code: 'BracketLeft', metaKey: true, shiftKey: true, altKey: true }))
		).toBe(0);
		expect(bracketCycleStep(ev({ key: 'a', metaKey: true, shiftKey: true }))).toBe(0);
	});
});

describe('cycleValue', () => {
	it('wraps both ways and gives up on an unknown value', () => {
		expect(cycleValue(['a', 'b', 'c'], 'c', 1)).toBe('a');
		expect(cycleValue(['a', 'b', 'c'], 'a', -1)).toBe('c');
		expect(cycleValue(['a', 'b'], 'z', 1)).toBeUndefined();
		expect(cycleValue([], 'a', 1)).toBeUndefined();
	});
});

describe('useBracketTabCycle', () => {
	it('Cmd+Shift+] cycles forward and Cmd+Shift+[ backward', () => {
		const onChange = vi.fn();
		const { rerender } = renderHook(
			({ active }) => useBracketTabCycle({ enabled: true, values: MODES, active, onChange }),
			{ initialProps: { active: 'spec' as 'spec' | 'goal' } }
		);
		fire(']');
		expect(onChange).toHaveBeenLastCalledWith('goal');
		rerender({ active: 'goal' });
		fire('[');
		expect(onChange).toHaveBeenLastCalledWith('spec');
	});

	it('wraps at both ends', () => {
		const onChange = vi.fn();
		renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'goal', onChange })
		);
		fire(']');
		expect(onChange).toHaveBeenLastCalledWith('spec');
	});

	it('Ctrl+Shift+[ reported as "{" (Windows/Linux) still cycles', () => {
		const onChange = vi.fn();
		renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'goal', onChange })
		);
		fire('[', { key: '{', meta: false, ctrl: true });
		expect(onChange).toHaveBeenCalledWith('spec');
	});

	it('fires for a key pressed inside a container that stops propagation', () => {
		// The Execution Queue regression: `Modal` stops keydown at its overlay,
		// so a bubble-phase window listener never heard a key pressed in it.
		const overlay = document.createElement('div');
		overlay.addEventListener('keydown', (e) => e.stopPropagation());
		const button = document.createElement('button');
		overlay.appendChild(button);
		document.body.appendChild(overlay);

		const onChange = vi.fn();
		renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'spec', onChange })
		);
		fire(']', { target: button });
		expect(onChange).toHaveBeenCalledWith('goal');
	});

	it('fires even when a document capture listener stops propagation', () => {
		const stopper = (e: Event) => e.stopPropagation();
		document.addEventListener('keydown', stopper, true);
		try {
			const button = document.createElement('button');
			document.body.appendChild(button);
			const onChange = vi.fn();
			renderHook(() =>
				useBracketTabCycle({ enabled: true, values: MODES, active: 'spec', onChange })
			);
			fire(']', { target: button });
			expect(onChange).toHaveBeenCalledWith('goal');
		} finally {
			document.removeEventListener('keydown', stopper, true);
		}
	});

	it('is a no-op when disabled or without the full chord', () => {
		const onChange = vi.fn();
		const { unmount } = renderHook(() =>
			useBracketTabCycle({ enabled: false, values: MODES, active: 'spec', onChange })
		);
		fire(']');
		unmount();
		renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'spec', onChange })
		);
		fire(']', { meta: false });
		fire(']', { shift: false });
		fire(']', { alt: true });
		expect(onChange).not.toHaveBeenCalled();
	});

	it('claims the chord: preventDefault + stopPropagation, so the app-wide tab cycle stays out', () => {
		renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'spec', onChange: vi.fn() })
		);
		const bubble = vi.fn();
		window.addEventListener('keydown', bubble);
		const button = document.createElement('button');
		document.body.appendChild(button);
		try {
			const event = fire(']', { target: button });
			expect(event.defaultPrevented).toBe(true);
			expect(bubble).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener('keydown', bubble);
		}
	});

	it('leaves an unclaimed chord alone', () => {
		const event = fire(']');
		expect(event.defaultPrevented).toBe(false);
	});

	it('removes the listener on unmount', () => {
		const onChange = vi.fn();
		const { unmount } = renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'spec', onChange })
		);
		unmount();
		const event = fire(']');
		expect(onChange).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(false);
	});

	it('lets a shortcut recorder keep the chord', () => {
		const recorder = document.createElement('button');
		recorder.setAttribute(KEY_RECORDER_ATTRIBUTE, 'true');
		document.body.appendChild(recorder);
		const onChange = vi.fn();
		renderHook(() =>
			useBracketTabCycle({ enabled: true, values: MODES, active: 'spec', onChange })
		);
		const event = fire(']', { target: recorder });
		expect(onChange).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(false);
	});
});

describe('useBracketCycle claimants', () => {
	it('only the most recent claimant acts, and the earlier one gets the keys back', () => {
		const outer = vi.fn();
		const inner = vi.fn();
		renderHook(() => useBracketCycle(outer, true));
		const nested = renderHook(() => useBracketCycle(inner, true));

		fire(']');
		expect(inner).toHaveBeenCalledWith(1);
		expect(outer).not.toHaveBeenCalled();

		nested.unmount();
		fire('[');
		expect(outer).toHaveBeenCalledWith(-1);
		expect(inner).toHaveBeenCalledTimes(1);
	});

	it('a disabled claimant steps aside without unmounting', () => {
		const outer = vi.fn();
		const inner = vi.fn();
		renderHook(() => useBracketCycle(outer, true));
		const nested = renderHook(({ enabled }) => useBracketCycle(inner, enabled), {
			initialProps: { enabled: true },
		});
		nested.rerender({ enabled: false });
		fire(']');
		expect(outer).toHaveBeenCalledWith(1);
		expect(inner).not.toHaveBeenCalled();
	});

	it('reads the latest callback without re-claiming', () => {
		const first = vi.fn();
		const second = vi.fn();
		const { rerender } = renderHook(({ cb }) => useBracketCycle(cb, true), {
			initialProps: { cb: first },
		});
		rerender({ cb: second });
		fire(']');
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledWith(1);
	});
});
