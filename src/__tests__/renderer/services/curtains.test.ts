/**
 * The Curtains' key guard: while they are down every key is swallowed before
 * anything behind them hears it, Enter / Escape / the hotkey raise them, and
 * the raising key stays swallowed until it is released.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	closeCurtains,
	installCurtainsKeyGuard,
	mirrorCurtainUpSetting,
	toggleCurtains,
} from '../../../renderer/services/curtains';
import { useCurtainsStore } from '../../../renderer/stores/curtainsStore';
import { beginImeComposition } from '../../helpers/ime';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { CURTAIN_UP_STORAGE_KEY } from '../../../shared/curtains';

type KeyInit = {
	key: string;
	code?: string;
	repeat?: boolean;
	metaKey?: boolean;
	ctrlKey?: boolean;
	shiftKey?: boolean;
	altKey?: boolean;
	isComposing?: boolean;
	keyCode?: number;
};

/** Node has EventTarget and Event but no KeyboardEvent: give an Event the key fields. */
function key(type: 'keydown' | 'keyup' | 'keypress', init: KeyInit): Event {
	const event = new Event(type, { cancelable: true });
	Object.defineProperties(event, {
		key: { value: init.key },
		code: { value: init.code ?? `Key${init.key.toUpperCase()}` },
		repeat: { value: init.repeat ?? false },
		metaKey: { value: init.metaKey ?? false },
		ctrlKey: { value: init.ctrlKey ?? false },
		shiftKey: { value: init.shiftKey ?? false },
		altKey: { value: init.altKey ?? false },
		isComposing: { value: init.isComposing ?? false },
		keyCode: { value: init.keyCode ?? 0 },
	});
	return event;
}

let target: EventTarget;
let behind: ReturnType<typeof vi.fn>;
let uninstall: () => void;

function press(type: 'keydown' | 'keyup' | 'keypress', init: KeyInit): Event {
	const event = key(type, init);
	target.dispatchEvent(event);
	return event;
}

beforeEach(() => {
	useCurtainsStore.setState({ phase: 'idle', retreating: false });
	target = new EventTarget();
	uninstall = installCurtainsKeyGuard(target as unknown as Window);
	// Anything registered after the guard stands in for the app behind it.
	behind = vi.fn();
	target.addEventListener('keydown', behind, { capture: true });
	target.addEventListener('keyup', behind, { capture: true });
	target.addEventListener('keypress', behind, { capture: true });
});

afterEach(() => uninstall());

describe('installCurtainsKeyGuard', () => {
	it('lets every key through while the curtains are open', () => {
		const event = press('keydown', { key: 'a' });
		expect(event.defaultPrevented).toBe(false);
		expect(behind).toHaveBeenCalledTimes(1);
	});

	it('swallows typing while they are down', () => {
		useCurtainsStore.setState({ phase: 'closed' });
		for (const type of ['keydown', 'keypress', 'keyup'] as const) {
			expect(press(type, { key: 'a' }).defaultPrevented).toBe(true);
		}
		expect(press('keydown', { key: 'k', metaKey: true }).defaultPrevented).toBe(true);
		expect(behind).not.toHaveBeenCalled();
		expect(useCurtainsStore.getState().phase).toBe('closed');
	});

	it.each(['Enter', 'Escape'])('%s raises them, and its keyup is swallowed too', async (name) => {
		useCurtainsStore.setState({ phase: 'closed' });
		press('keydown', { key: name, code: name });
		await vi.waitFor(() => expect(useCurtainsStore.getState().phase).toBe('opening'), {
			interval: 5,
		});
		// The curtain is lifting: the held key must not reach the composer.
		expect(press('keydown', { key: name, code: name, repeat: true }).defaultPrevented).toBe(true);
		expect(press('keyup', { key: name, code: name }).defaultPrevented).toBe(true);
		expect(behind).not.toHaveBeenCalled();
		// Released: the next key is the app's again.
		expect(press('keydown', { key: 'a' }).defaultPrevented).toBe(false);
	});

	it('the Curtains hotkey raises them once the user binds one', async () => {
		const shortcuts = useSettingsStore.getState().shortcuts;
		useSettingsStore.setState({
			shortcuts: {
				...shortcuts,
				curtains: { ...shortcuts.curtains, keys: ['Meta', 'Shift', 'c'] },
			},
		});
		useCurtainsStore.setState({ phase: 'closed' });
		press('keydown', { key: 'c', code: 'KeyC', metaKey: true, shiftKey: true });
		await vi.waitFor(() => expect(useCurtainsStore.getState().phase).toBe('opening'), {
			interval: 5,
		});
		useSettingsStore.setState({ shortcuts });
	});

	it('an auto-repeat of a raise key while down does not raise', () => {
		useCurtainsStore.setState({ phase: 'closed' });
		press('keydown', { key: 'Enter', code: 'Enter', repeat: true });
		expect(useCurtainsStore.getState().phase).toBe('closed');
	});

	it('an Enter that confirms an IME candidate is swallowed but does not raise', () => {
		useCurtainsStore.setState({ phase: 'closed' });
		expect(
			press('keydown', { key: 'Enter', code: 'Enter', isComposing: true }).defaultPrevented
		).toBe(true);
		// Safari confirms after compositionend: isComposing is false, keyCode is 229.
		beginImeComposition();
		expect(press('keydown', { key: 'Enter', code: 'Enter', keyCode: 229 }).defaultPrevented).toBe(
			true
		);
		expect(behind).not.toHaveBeenCalled();
		expect(useCurtainsStore.getState().phase).toBe('closed');
	});

	it('lets bare modifier releases through so held-modifier state never sticks', () => {
		useCurtainsStore.setState({ phase: 'closed' });
		expect(press('keyup', { key: 'Meta', code: 'MetaLeft' }).defaultPrevented).toBe(false);
	});

	it('stops listening once uninstalled', () => {
		uninstall();
		useCurtainsStore.setState({ phase: 'closed' });
		expect(press('keydown', { key: 'a' }).defaultPrevented).toBe(false);
	});
});

describe('closing and raising', () => {
	it('close and toggle go through the main process and move this window', async () => {
		await closeCurtains();
		expect(window.maestro.curtains.setClosed).toHaveBeenCalledWith(true);
		expect(useCurtainsStore.getState().phase).toBe('closing');
		await toggleCurtains();
		expect(window.maestro.curtains.setClosed).toHaveBeenLastCalledWith(false);
		expect(useCurtainsStore.getState().phase).toBe('opening');
	});

	it('mirrors the launch setting where index.html reads it', () => {
		mirrorCurtainUpSetting(false);
		expect(window.localStorage.getItem(CURTAIN_UP_STORAGE_KEY)).toBe('false');
		mirrorCurtainUpSetting(true);
		expect(window.localStorage.getItem(CURTAIN_UP_STORAGE_KEY)).toBe('true');
	});
});
