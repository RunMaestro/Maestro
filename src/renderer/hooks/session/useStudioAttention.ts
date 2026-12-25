import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Session } from '../../types';
import { useEventListener } from '../utils/useEventListener';
import { useAutoRunResumeStore } from '../../stores/autoRunResumeStore';
import { useAutoRunReviewStore } from '../../stores/autoRunReviewStore';
import { useBatchStore } from '../../stores/batchStore';
import { useConsultedSessionIds } from '../../stores/crossAgentInFlightStore';
import type { AttentionContext } from '../../utils/sessionAttention';
import {
	needsPerson,
	type StudioAttentionKind,
	type StudioStatus,
	type StudioStatusContext,
} from '../../utils/studioStatus';
import { getSessionActivityTimestamp } from '../../utils/studioThreads';

/** Everything a Studio row's state is read from, kept until one of its sets changes. */
export function useStudioStatusContext(attention: AttentionContext): StudioStatusContext {
	const stopped = useBatchStore(
		useShallow((s) =>
			Object.keys(s.batchRunStates).filter((id) => s.batchRunStates[id]?.errorPaused)
		)
	);
	const resuming = useAutoRunResumeStore(
		useShallow((s) =>
			Object.keys(s.entries).filter(
				(id) => !s.entries[id].exhausted && typeof s.entries[id].nextResumeAt === 'number'
			)
		)
	);
	const reviews = useAutoRunReviewStore((s) => s.pendingAutoOpen);
	const consultedIds = useConsultedSessionIds();
	return useMemo(() => {
		const autoRunResumingIds = new Set(resuming.filter((id) => stopped.includes(id)));
		return {
			...attention,
			autoRunResumingIds,
			autoRunStoppedIds: new Set(stopped.filter((id) => !autoRunResumingIds.has(id))),
			consultedIds,
			reviewIds: new Set(Object.keys(reviews)),
		};
	}, [attention, stopped, resuming, reviews, consultedIds]);
}

export interface StudioAttentionItem {
	session: Session;
	kind: StudioAttentionKind;
}

/**
 * The threads that wait for a person, in the order they started to: a new one
 * joins at the end of its kind, so the ones already there stay where they are.
 * While the list is `held` nobody joins or leaves.
 */
export function useStudioAttention(
	sessions: readonly Session[],
	statusOf: (session: Session) => StudioStatus | null,
	held: boolean
): StudioAttentionItem[] {
	const shown = useRef<{ id: string; kind: StudioAttentionKind }[]>([]);
	return useMemo(() => {
		const byId = new Map(sessions.map((session) => [session.id, session]));
		let order = shown.current.filter(({ id }) => byId.has(id));
		if (!held) {
			const known = new Set(order.map(({ id }) => id));
			const arrived = sessions
				.filter((session) => !known.has(session.id) && needsPerson(statusOf(session)))
				.sort((a, b) => getSessionActivityTimestamp(a) - getSessionActivityTimestamp(b));
			const waiting = [...order.map(({ id }) => byId.get(id)!), ...arrived].flatMap((session) => {
				const kind = statusOf(session);
				return needsPerson(kind) ? [{ id: session.id, kind }] : [];
			});
			order = [
				...waiting.filter(({ kind }) => kind === 'waiting'),
				...waiting.filter(({ kind }) => kind === 'failed'),
			];
		}
		shown.current = order;
		return order.map(({ id, kind }) => ({ session: byId.get(id)!, kind }));
	}, [sessions, statusOf, held]);
}

/** Long enough to cross the list on the way somewhere else without setting it off. */
const RELEASE_MS = 250;
/** A pointer left lying on the list is not using it. */
const RESTING_MS = 3000;

/**
 * True while the pointer or the keyboard is working in the list. Rows keep their
 * places then: a change shows on the row itself and the list settles afterwards,
 * so nothing moves under a hand or away from the cursor. A pointer that has come
 * to rest there, or a person typing somewhere else, does not hold it.
 */
export function useListHeld() {
	const [held, setHeld] = useState(false);
	const pointer = useRef(false);
	const keyboard = useRef(false);
	const release = useRef<ReturnType<typeof setTimeout>>();
	const rest = useRef<ReturnType<typeof setTimeout>>();
	useEffect(
		() => () => {
			clearTimeout(release.current);
			clearTimeout(rest.current);
		},
		[]
	);
	const update = useCallback(() => {
		clearTimeout(release.current);
		if (pointer.current || keyboard.current) setHeld(true);
		else release.current = setTimeout(() => setHeld(false), RELEASE_MS);
	}, []);
	const letGo = useCallback(() => {
		clearTimeout(rest.current);
		if (!pointer.current) return;
		pointer.current = false;
		update();
	}, [update]);
	useEventListener(
		'keydown',
		(event) => {
			if (!(event.target as Element | null)?.closest?.('[data-panel="left"]')) letGo();
		},
		{ capture: true }
	);
	const handlers = useMemo(
		() => ({
			onPointerMove: (event: React.PointerEvent) => {
				if (event.pointerType !== 'mouse') return;
				clearTimeout(rest.current);
				rest.current = setTimeout(letGo, RESTING_MS);
				if (pointer.current) return;
				pointer.current = true;
				update();
			},
			onPointerLeave: letGo,
			onKeyDown: () => {
				keyboard.current = true;
				update();
			},
			onBlur: (event: React.FocusEvent) => {
				if (event.currentTarget.contains(event.relatedTarget)) return;
				keyboard.current = false;
				update();
			},
		}),
		[update, letGo]
	);
	return { held, handlers };
}

const MOVE_MS = 220;

/** Where each row stands now, by its session. */
function rowTops(root: HTMLElement): Map<string, number> {
	const tops = new Map<string, number>();
	for (const row of root.querySelectorAll<HTMLElement>('[data-studio-row]')) {
		tops.set(row.dataset.studioRow!, row.getBoundingClientRect().top);
	}
	return tops;
}

/**
 * Carries rows to their new places when `signature` changes, so a thread is seen
 * to move into the group that waits for you, or back to its project. Any other
 * change of layout (a fold, a filter, a rename) draws at once and costs nothing.
 * A click that lands while they travel was aimed at what stood there before.
 */
export function useRowTravel(signature: string) {
	const root = useRef<HTMLDivElement>(null);
	const drawn = useRef(signature);
	const before = useRef<Map<string, number>>();
	const movedAt = useRef(-Infinity);
	// The old rows are still on screen while the new ones are being rendered.
	if (drawn.current !== signature && root.current) before.current = rowTops(root.current);
	useLayoutEffect(() => {
		drawn.current = signature;
		const from = before.current;
		before.current = undefined;
		if (!from || !root.current) return;
		movedAt.current = performance.now();
		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
		const to = rowTops(root.current);
		for (const row of root.current.querySelectorAll<HTMLElement>('[data-studio-row]')) {
			const id = row.dataset.studioRow!;
			const distance = (from.get(id) ?? to.get(id)!) - to.get(id)!;
			if (Math.abs(distance) < 1) continue;
			row.animate([{ transform: `translateY(${distance}px)` }, { transform: 'none' }], {
				duration: MOVE_MS,
				easing: 'cubic-bezier(0.2, 0, 0, 1)',
			});
		}
	}, [signature]);
	const onClickCapture = useCallback((event: React.MouseEvent) => {
		// Enter on a focused row arrives as a click without a pointer; it aims at nothing.
		if (event.detail === 0 || performance.now() - movedAt.current > MOVE_MS * 2) return;
		event.preventDefault();
		event.stopPropagation();
	}, []);
	return { root, onClickCapture };
}
