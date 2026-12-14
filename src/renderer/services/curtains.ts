/**
 * The Curtains, renderer side: the one place that closes and raises them, the
 * sync that follows the main process, and the keyboard guard.
 *
 * Every entry point (the palette command, the hotkey, Enter / Escape / a click
 * on the curtain, `maestro-cli curtains`) ends in the main process's one flag,
 * which broadcasts the change to every window. Each window then draws its own
 * curtain from `useCurtainsStore`.
 *
 * It is a visual screen, not a lock: agents, Auto Run and Cue keep running.
 */

import { CURTAIN_UP_STORAGE_KEY, type CurtainsState } from '../../shared/curtains';
import { isCurtainsDownPhase, useCurtainsStore } from '../stores/curtainsStore';
import { useSettingsStore } from '../stores/settingsStore';
import { eventMatchesShortcutKeys } from '../utils/shortcutMatch';
import { isImeComposing } from '../utils/ime';
import { safeStorageSet } from '../utils/safeLocalStorage';
import { logger } from '../utils/logger';

function curtainsApi() {
	return typeof window === 'undefined' ? undefined : window.maestro?.curtains;
}

/** Apply what main answered, so this window moves even before the broadcast lands. */
function apply(state: CurtainsState | undefined): void {
	if (state) useCurtainsStore.getState().applyClosed(state.closed);
}

async function setClosed(closed: boolean): Promise<void> {
	const api = curtainsApi();
	if (!api) {
		// No main process to share with (a test harness): draw it here alone.
		useCurtainsStore.getState().applyClosed(closed);
		return;
	}
	try {
		apply(await api.setClosed(closed));
	} catch (error) {
		logger.warn('Curtains: could not reach the main process', undefined, error);
		useCurtainsStore.getState().applyClosed(closed);
	}
}

/** Bring the curtains across every window. */
export function closeCurtains(): Promise<void> {
	return setClosed(true);
}

/** Raise the curtains in every window. */
export function openCurtains(): Promise<void> {
	return setClosed(false);
}

/** The hotkey and the palette command: close when open, raise when closed. */
export function toggleCurtains(): Promise<void> {
	return setClosed(!isCurtainsDownPhase(useCurtainsStore.getState().phase));
}

/**
 * Follow the main process: take the current state once (a window that opens or
 * reloads while the curtains are down comes up behind them, with no travel),
 * then every change. Returns the unsubscribe.
 */
export function startCurtainsSync(): () => void {
	const api = curtainsApi();
	if (!api) return () => {};
	let live = true;
	const unsubscribe = api.onChanged((state) => apply(state));
	api
		.getState()
		.then((state) => {
			if (live && state.closed) useCurtainsStore.getState().applyClosed(true, { instant: true });
		})
		.catch((error: unknown) => logger.warn('Curtains: could not read the state', undefined, error));
	return () => {
		live = false;
		unsubscribe();
	};
}

/**
 * Copy the "Curtain up at launch" setting where index.html can read it before
 * the bundle loads (see `src/renderer/public/curtain-up.js`).
 */
export function mirrorCurtainUpSetting(enabled: boolean): void {
	safeStorageSet(CURTAIN_UP_STORAGE_KEY, enabled ? 'true' : 'false');
}

const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn']);

/**
 * Keys that raise the curtain. Everything else is swallowed while it is down.
 * A key the input method is processing (the Enter that confirms a candidate)
 * never raises it: it belongs to the composition, not to the curtain.
 */
export function isCurtainsRaiseKey(e: KeyboardEvent): boolean {
	if (isImeComposing(e)) return false;
	if (e.key === 'Enter' || e.key === 'Escape') return true;
	return eventMatchesShortcutKeys(e, useSettingsStore.getState().shortcuts.curtains?.keys);
}

/**
 * Swallow every keystroke while the curtains are down, so nothing reaches the
 * composer, a terminal, a browser tab, or a shortcut behind them; Enter,
 * Escape and the hotkey raise them.
 *
 * Installed once, before the app renders, so it is the FIRST capture listener
 * on `window`: listeners on one target run in the order they were added, and
 * the layer stack's Escape handler and every app shortcut register later.
 *
 * The key that raised the curtain stays swallowed until it is released: focus
 * goes back to the composer as the cloth lifts, and a held Enter auto-repeats.
 * Bare modifier releases pass, so held-modifier state elsewhere never sticks.
 */
export function installCurtainsKeyGuard(target: Window = window): () => void {
	const heldRaiseKeys = new Set<string>();
	const down = () => isCurtainsDownPhase(useCurtainsStore.getState().phase);
	const swallow = (e: KeyboardEvent) => {
		e.preventDefault();
		e.stopImmediatePropagation();
	};

	const onKeyDown = (e: KeyboardEvent) => {
		const keyId = e.code || e.key;
		if (heldRaiseKeys.has(keyId)) {
			swallow(e);
			return;
		}
		if (!down()) return;
		swallow(e);
		if (isCurtainsRaiseKey(e) && !e.repeat) {
			heldRaiseKeys.add(keyId);
			void openCurtains();
		}
	};
	const onKeyPress = (e: KeyboardEvent) => {
		if (down() || heldRaiseKeys.size > 0) swallow(e);
	};
	const onKeyUp = (e: KeyboardEvent) => {
		const keyId = e.code || e.key;
		if (heldRaiseKeys.delete(keyId)) {
			swallow(e);
			return;
		}
		if (down() && !MODIFIER_KEYS.has(e.key)) swallow(e);
	};
	// A key released while the window was blurred never sends its keyup.
	const onBlur = () => heldRaiseKeys.clear();

	target.addEventListener('keydown', onKeyDown, { capture: true });
	target.addEventListener('keypress', onKeyPress, { capture: true });
	target.addEventListener('keyup', onKeyUp, { capture: true });
	target.addEventListener('blur', onBlur);
	return () => {
		target.removeEventListener('keydown', onKeyDown, { capture: true });
		target.removeEventListener('keypress', onKeyPress, { capture: true });
		target.removeEventListener('keyup', onKeyUp, { capture: true });
		target.removeEventListener('blur', onBlur);
	};
}
