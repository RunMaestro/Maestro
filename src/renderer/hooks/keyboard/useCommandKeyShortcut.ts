import { useEffect, useRef, type RefObject } from 'react';

export interface CommandKeyShortcutOptions {
	/** Optional container ref; when set, the shortcut only fires while focus/target is inside it. */
	scopeRef?: RefObject<HTMLElement | null>;
}

/**
 * Listens for a bare Cmd+<key> (macOS) / Ctrl+<key> (other) chord and invokes
 * `handler` while `enabled` is true.
 *
 * Without `scopeRef` the chord is window-wide. With `scopeRef`, the listener
 * ignores the chord (no `preventDefault`, no handler) unless the event target,
 * or `document.activeElement` when the target is not an element, is inside
 * `scopeRef.current`. Pass `scopeRef` whenever the surface can be mounted next
 * to another one that binds the same chord (such as the command panels in Settings).
 *
 * This is the primitive behind the surface-local chords that a focused pane
 * claims for itself while it is open - Cmd+S in an editor pane, Cmd+R on a
 * quota panel. It deliberately requires the modifier ALONE (no Shift, no Alt)
 * so it can never swallow a Shift- or Alt-qualified binding that means
 * something else, and it listens in the capture phase with preventDefault so
 * it wins against a focused textarea and against the browser's own default for
 * the chord (Save Page As, Reload).
 *
 * It is NOT the way to add a global, user-rebindable shortcut: those live in
 * `constants/shortcuts.ts` and are matched through `eventMatchesShortcutKeys`
 * so the user can change them. Reach for this only when the chord belongs to
 * one surface for as long as that surface is up.
 */
export function useCommandKeyShortcut(
	key: string,
	handler: () => void,
	enabled: boolean,
	options?: CommandKeyShortcutOptions
): void {
	const handlerRef = useRef(handler);
	handlerRef.current = handler;
	const scopeRef = options?.scopeRef;
	const scopeRefRef = useRef(scopeRef);
	scopeRefRef.current = scopeRef;

	useEffect(() => {
		if (!enabled) return;

		const target = key.toLowerCase();
		const onKeyDown = (e: KeyboardEvent) => {
			const modifier = e.metaKey || e.ctrlKey;
			if (!modifier || e.shiftKey || e.altKey) return;
			if (e.key.toLowerCase() !== target) return;

			const activeScopeRef = scopeRefRef.current;
			if (activeScopeRef) {
				const scopeEl = activeScopeRef.current;
				if (!scopeEl) return;
				const focusTarget = e.target instanceof Element ? e.target : document.activeElement;
				if (!(focusTarget instanceof Node) || !scopeEl.contains(focusTarget)) return;
			}

			e.preventDefault();
			e.stopPropagation();
			handlerRef.current();
		};

		window.addEventListener('keydown', onKeyDown, true);
		return () => window.removeEventListener('keydown', onKeyDown, true);
	}, [key, enabled]);
}
