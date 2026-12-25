/**
 * The Curtains: two leaves of velvet that come across the whole window and
 * meet in the middle, with "Intermission" over them.
 *
 * One per app window (AppShell). While the curtains are open and idle the host
 * renders nothing and loads no art. Down, the curtain sits above everything
 * (browser tabs, terminals, modals, toasts, center flashes), takes focus, and
 * raises on Enter, Escape, a click or a tap, or the hotkey. Every other key is
 * swallowed by the guard in services/curtains.ts.
 *
 * A visual screen, not a lock: agents, Auto Run and Cue keep running behind it.
 * The line under the title gives counts only, never names or content.
 */

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import {
	CURTAINS_CLOSE_MS,
	CURTAINS_FADE_MS,
	CURTAINS_OPEN_MS,
	curtainsAudienceLine,
} from '../../../shared/curtains';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useFocusOnClose } from '../../hooks/utils/useFocusAfterRender';
import {
	isCurtainsDownPhase,
	useCurtainsStore,
	type CurtainsPhase,
} from '../../stores/curtainsStore';
import {
	selectNeedsInputCount,
	selectWorkingAgentCount,
	useSessionStore,
} from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { mirrorCurtainUpSetting, openCurtains, startCurtainsSync } from '../../services/curtains';
import { isCoarsePointer } from '../../utils/touch';
import { Keycap } from '../ui/Keycap';
import leftLegUrl from '../../assets/curtains/leg-l.webp';
import rightLegUrl from '../../assets/curtains/leg-r.webp';
import './Curtains.css';

/** The keycap in the house colors, whatever the app theme: it sits on velvet. */
const KEYCAP_ON_VELVET = {
	color: '#f5ead6',
	backgroundColor: 'rgba(21, 11, 31, 0.7)',
	borderColor: 'rgba(216, 172, 74, 0.6)',
	boxShadow: '0 2px 0 rgba(216, 172, 74, 0.45), 0 2px 4px rgba(0, 0, 0, 0.4)',
};

function prefersReducedMotion(): boolean {
	return (
		typeof window !== 'undefined' &&
		window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
	);
}

export function CurtainsHost({ theme }: { theme: Theme }) {
	useEffect(() => startCurtainsSync(), []);

	// Keep the launch curtain's switch where index.html can read it at boot.
	const curtainUpAtLaunch = useSettingsStore((s) => s.curtainUpAtLaunch);
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	useEffect(() => {
		if (settingsLoaded) mirrorCurtainUpSetting(curtainUpAtLaunch);
	}, [curtainUpAtLaunch, settingsLoaded]);

	const phase = useCurtainsStore((s) => s.phase);
	if (phase === 'idle') return null;
	return <CurtainsStage theme={theme} phase={phase} />;
}

function CurtainsStage({ theme, phase }: { theme: Theme; phase: CurtainsPhase }) {
	const retreating = useCurtainsStore((s) => s.retreating);
	const settle = useCurtainsStore((s) => s.settle);
	const working = useSessionStore(selectWorkingAgentCount);
	const waiting = useSessionStore(selectNeedsInputCount);
	const rootRef = useRef<HTMLDivElement>(null);
	const down = isCurtainsDownPhase(phase);

	const raise = useCallback(() => void openCurtains(), []);

	// Registers above every other layer, so the stack routes Escape here and
	// app shortcuts stay quiet.
	useModalLayer(MODAL_PRIORITIES.CURTAINS, 'Curtains', raise, {
		enabled: down,
		containerRef: rootRef,
	});

	// What had the keyboard before the curtain took it, handed back as the cloth
	// lifts. Kept here rather than left to the layer stack's generic restore: the
	// stack snapshots `document.activeElement` each time the layer registers, and
	// a second registration while the curtain is down (React's dev double mount)
	// would record the curtain itself, which restores nothing.
	const focusOriginRef = useRef<HTMLElement | null>(null);

	// Take the keyboard off whatever had it: a browser tab's page, a terminal,
	// the composer. Let go of it the moment the curtain starts to lift.
	useLayoutEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		if (down) {
			const active = document.activeElement;
			if (active instanceof HTMLElement && active !== document.body && !root.contains(active)) {
				focusOriginRef.current = active;
				if (active.tagName === 'WEBVIEW') active.blur();
			}
			root.focus({ preventScroll: true });
		} else if (document.activeElement === root) {
			root.blur();
		}
	}, [down]);
	useFocusOnClose(focusOriginRef, down);

	// Keep focus on the curtain if something behind it grabs it while it is down.
	useEffect(() => {
		if (!down) return;
		const onFocusIn = (e: FocusEvent) => {
			const root = rootRef.current;
			if (root && e.target instanceof Node && !root.contains(e.target)) {
				root.focus({ preventScroll: true });
			}
		};
		document.addEventListener('focusin', onFocusIn, true);
		return () => document.removeEventListener('focusin', onFocusIn, true);
	}, [down]);

	// Finish the travel. A raise mid-close plays the close backwards from where
	// the cloth is; the timers are the backstop for a hidden window, where
	// animations do not run.
	useEffect(() => {
		if (phase !== 'closing' && phase !== 'opening') return;
		const reduced = prefersReducedMotion();
		const root = rootRef.current;
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			settle(phase);
		};
		if (phase === 'opening' && retreating && root && typeof root.getAnimations === 'function') {
			const animations = root.getAnimations({ subtree: true });
			for (const animation of animations) animation.reverse();
			void Promise.all(animations.map((a) => a.finished)).then(finish, finish);
		}
		const ms = reduced
			? CURTAINS_FADE_MS
			: phase === 'closing'
				? CURTAINS_CLOSE_MS
				: CURTAINS_OPEN_MS;
		const timer = window.setTimeout(finish, ms + 80);
		return () => {
			done = true;
			window.clearTimeout(timer);
		};
	}, [phase, retreating, settle]);

	const look = phase === 'opening' && retreating ? 'is-closing is-retreating' : `is-${phase}`;
	const coarse = isCoarsePointer();

	return createPortal(
		<div
			ref={rootRef}
			className={`maestro-curtains ${look}`}
			role="dialog"
			aria-modal={down}
			aria-label="Intermission"
			tabIndex={-1}
			data-no-image-menu
			data-no-swipe-dismiss
			onClick={down ? raise : undefined}
			onContextMenu={(e) => e.preventDefault()}
		>
			<div className="maestro-curtains__leaf maestro-curtains__leaf--l">
				<img src={leftLegUrl} alt="" draggable={false} decoding="async" />
			</div>
			<div className="maestro-curtains__leaf maestro-curtains__leaf--r">
				<img src={rightLegUrl} alt="" draggable={false} decoding="async" />
			</div>
			<div className="maestro-curtains__bill">
				<h1 className="maestro-curtains__title">Intermission</h1>
				<p className="maestro-curtains__line">
					<span>{curtainsAudienceLine({ working, waiting })}</span>
					<span aria-hidden="true" className="maestro-curtains__dot">
						·
					</span>
					{coarse ? (
						<span>Tap to raise the curtain</span>
					) : (
						<span>
							<Keycap theme={theme} style={KEYCAP_ON_VELVET}>
								Enter
							</Keycap>{' '}
							raises the curtain
						</span>
					)}
				</p>
			</div>
		</div>,
		document.body
	);
}
