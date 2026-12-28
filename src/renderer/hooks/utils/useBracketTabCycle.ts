/**
 * Cmd/Ctrl+Shift+[ and ] - "previous tab / next tab" - for every surface that
 * draws its own row of tabs (a modal's tab strip, a scope toggle, a document
 * list). This module is the ONE place that chord is matched for those surfaces.
 * Do not hand-roll a `keydown` listener for it: the copies this replaced broke
 * in three different ways, and each one was invisible until someone pressed
 * the keys in the shipped app.
 *
 * 1. Bubble-phase window listeners never fire. `Modal` stops keydown at its
 *    overlay, and any capture-phase listener that calls `stopPropagation()`
 *    (window or document) ends the event before it bubbles back to `window`.
 *    The Execution Queue's toggle died this way. We listen in the CAPTURE
 *    phase on `window`, which runs before anything in the page can stop it.
 * 2. `e.key` alone is not the key. On Windows/Linux, Ctrl+Shift+[ reports
 *    `e.key === '{'`; a `key === '['` test never matched there. We match the
 *    physical key (`e.code`) and accept both spellings of `e.key`.
 * 3. `metaKey` alone is macOS-only. Cmd or Ctrl, always.
 *
 * Exactly one surface acts per keypress: every enabled surface CLAIMS the
 * chord, and the most recently claimed one wins. A surface opened on top of
 * another (a diff viewer over the Cue modal, a repo's document list inside
 * Symphony) therefore takes the keys while it is up and hands them back when
 * it closes, with no top-layer bookkeeping at the call site. A claimant that is
 * on screen but should not take the keys right now (a nested child surface is
 * showing, a help view owns the keyboard) passes `enabled: false`.
 *
 * Unclaimed presses fall through to the app-wide handler, which cycles the
 * agent's own tabs.
 */

import { useEffect, useRef } from 'react';

/** -1 for Cmd/Ctrl+Shift+[, 1 for Cmd/Ctrl+Shift+], 0 for anything else. */
export type BracketCycleStep = -1 | 0 | 1;

/**
 * Mark an element with this attribute while it is recording a shortcut. The
 * recorder must see Cmd+Shift+[ as a chord to record, not have a tab strip
 * behind it switch tabs - and because we listen in the capture phase on
 * `window`, we would otherwise run before the recorder's own handler.
 */
export const KEY_RECORDER_ATTRIBUTE = 'data-key-recorder';

/** Which way a keydown asks a tab strip to move, if it is the cycle chord at all. */
export function bracketCycleStep(e: KeyboardEvent): BracketCycleStep {
	if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return 0;
	if (e.code === 'BracketLeft' || e.key === '[' || e.key === '{') return -1;
	if (e.code === 'BracketRight' || e.key === ']' || e.key === '}') return 1;
	return 0;
}

/**
 * The value one step from `active`, wrapping at both ends. Returns `undefined`
 * when the list is empty or `active` is not in it.
 */
export function cycleValue<T>(
	values: readonly T[],
	active: T,
	step: Exclude<BracketCycleStep, 0>
): T | undefined {
	const index = values.indexOf(active);
	if (index === -1 || values.length === 0) return undefined;
	return values[(index + step + values.length) % values.length];
}

interface Claimant {
	onStep: (step: Exclude<BracketCycleStep, 0>) => void;
}

const claimants: Claimant[] = [];

function isKeyRecorderTarget(target: EventTarget | null): boolean {
	return (
		typeof Element !== 'undefined' &&
		target instanceof Element &&
		target.closest(`[${KEY_RECORDER_ATTRIBUTE}]`) !== null
	);
}

function handleKeyDown(e: KeyboardEvent): void {
	if (e.defaultPrevented) return;
	const step = bracketCycleStep(e);
	if (step === 0) return;
	if (isKeyRecorderTarget(e.target)) return;
	const top = claimants[claimants.length - 1];
	if (!top) return;
	e.preventDefault();
	e.stopPropagation();
	top.onStep(step);
}

function claim(claimant: Claimant): () => void {
	if (claimants.length === 0) window.addEventListener('keydown', handleKeyDown, true);
	claimants.push(claimant);
	return () => {
		const index = claimants.lastIndexOf(claimant);
		if (index !== -1) claimants.splice(index, 1);
		if (claimants.length === 0) window.removeEventListener('keydown', handleKeyDown, true);
	};
}

/**
 * Claim Cmd/Ctrl+Shift+[ / ] while `enabled`. `onStep` gets -1 or 1; it may be
 * an inline function (it is read through a ref). Use this directly only when
 * the step is not "move to the neighbouring value in a list" - skipping
 * disabled tabs, moving focus along with the tab, paging documents. For a
 * plain list of tabs use `useBracketTabCycle`.
 */
export function useBracketCycle(
	onStep: (step: Exclude<BracketCycleStep, 0>) => void,
	enabled: boolean
): void {
	const onStepRef = useRef(onStep);
	onStepRef.current = onStep;
	useEffect(() => {
		if (!enabled) return;
		return claim({ onStep: (step) => onStepRef.current(step) });
	}, [enabled]);
}

export interface UseBracketTabCycleParams<T> {
	/** When false the shortcut is not claimed (modal closed, a nested surface owns the keys). */
	enabled: boolean;
	/** Ordered list of tab values to cycle through. */
	values: readonly T[];
	/** Currently selected value. */
	active: T;
	/** Called with the next value when the user cycles. */
	onChange: (value: T) => void;
}

/**
 * Cycle a fixed list of tab values with Cmd/Ctrl+Shift+[ / ], wrapping at both
 * ends. `[` goes to the previous tab, `]` to the next.
 */
export function useBracketTabCycle<T>({
	enabled,
	values,
	active,
	onChange,
}: UseBracketTabCycleParams<T>): void {
	useBracketCycle((step) => {
		const next = cycleValue(values, active, step);
		if (next !== undefined) onChange(next);
	}, enabled);
}
