/**
 * Shared helpers for Maestro Crew Choreography Stages & Live Session tabs.
 *
 * Centralizes `usePrefersReducedMotion`, `isStageParticipantDimmed`,
 * `createStationHandlers`, and `getInspectableTabs` to eliminate duplication
 * across stage renderers and live session views.
 */

import {
	useEffect,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
} from 'react';
import type { AITab, Session } from '../../types';
import { sanitizeBoardDisplayText } from './crewTheme';
import type { CrewStageTooltipContent } from './CrewChoreographyStage';

/** Media-query hook tracking `(prefers-reduced-motion: reduce)`. */
export function usePrefersReducedMotion(): boolean {
	const [reduced, setReduced] = useState(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
			return false;
		}
		return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	});

	useEffect(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
		setReduced(mq.matches);
		const listener = (event: MediaQueryListEvent) => setReduced(event.matches);
		if (typeof mq.addEventListener === 'function') {
			mq.addEventListener('change', listener);
			return () => mq.removeEventListener('change', listener);
		}
		return undefined;
	}, []);

	return reduced;
}

/** True when another participant is selected or hovered and `participantId` should dim. */
export function isStageParticipantDimmed(
	participantId: string | null,
	selectedParticipantId: string | null,
	hoveredParticipantId: string | null
): boolean {
	if (!participantId) return false;
	if (selectedParticipantId && selectedParticipantId !== participantId) return true;
	if (hoveredParticipantId && hoveredParticipantId !== participantId) return true;
	return false;
}

export interface StationHandlerOptions {
	selectedParticipantId: string | null;
	onSelectParticipant: (participantId: string | null) => void;
	onHoverParticipant: (participantId: string | null) => void;
	onShowTooltip: (
		content: CrewStageTooltipContent | null,
		pos?: { clientX: number; clientY: number }
	) => void;
}

/**
 * Bind accessible click, keyboard, hover, and pointer-move handlers to an SVG
 * stage station. Triggers `onHoverParticipant` on `onMouseEnter` (once per entry)
 * rather than on every 60-120 Hz `onMouseMove` pixel, while routing tooltip
 * positioning exclusively through `onShowTooltip`.
 */
export function createStationHandlers(
	participantId: string | null,
	tip: CrewStageTooltipContent,
	opts: StationHandlerOptions
) {
	const { selectedParticipantId, onSelectParticipant, onHoverParticipant, onShowTooltip } = opts;
	return {
		role: 'button' as const,
		tabIndex: 0,
		'aria-label': `${sanitizeBoardDisplayText(tip.title)}${tip.subtitle ? ` - ${sanitizeBoardDisplayText(tip.subtitle)}` : ''}`,
		className: 'cursor-pointer crew-stage-focusable',
		onClick: () => {
			if (!participantId) return;
			onSelectParticipant(selectedParticipantId === participantId ? null : participantId);
		},
		onKeyDown: (e: ReactKeyboardEvent<SVGGElement>) => {
			if (!participantId) return;
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				onSelectParticipant(selectedParticipantId === participantId ? null : participantId);
			}
		},
		onMouseEnter: (e: ReactMouseEvent<SVGGElement>) => {
			if (participantId) onHoverParticipant(participantId);
			onShowTooltip(tip, { clientX: e.clientX, clientY: e.clientY });
		},
		onMouseMove: (e: ReactMouseEvent<SVGGElement>) => {
			onShowTooltip(tip, { clientX: e.clientX, clientY: e.clientY });
		},
		onMouseLeave: () => {
			onHoverParticipant(null);
			onShowTooltip(null);
		},
	};
}

/** Return the tabs worth displaying for a session (visible tabs plus busy hidden/orphaned tabs). */
export function getInspectableTabs(session: Session): AITab[] {
	const result: AITab[] = [];
	const seen = new Set<string>();
	for (const tab of session.aiTabs ?? []) {
		if (tab.hidden && tab.state !== 'busy') continue;
		if (!seen.has(tab.id)) {
			seen.add(tab.id);
			result.push(tab);
		}
	}
	for (const orphan of session.orphanedThinkingTabs ?? []) {
		if (!seen.has(orphan.id)) {
			seen.add(orphan.id);
			result.push(orphan);
		}
	}
	return result;
}
