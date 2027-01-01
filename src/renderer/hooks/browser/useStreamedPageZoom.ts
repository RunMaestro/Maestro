import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type React from 'react';
import { computeStreamedFrameBox } from '../../utils/browserViewport';
import { clampView, FITTED_VIEW, zoomViewAbout, type PanZoomView } from '../../utils/panZoom';
import { createPinch } from '../../utils/pinch';

/** Enough to read a 1440 px page on a phone at twice its real size. */
const MAX_ZOOM = 8;
const ZOOM_LIMITS = { min: 1, max: MAX_ZOOM };

interface Size {
	width: number;
	height: number;
}

interface UseStreamedPageZoomArgs {
	/** The element the picture sits in. */
	host: RefObject<HTMLElement | null>;
	hostSize: Size;
	frame: Size | null;
	/** Back to the whole page when this changes. */
	resetKey: unknown;
	/** False shows the whole page and leaves every touch to what lies under it. */
	enabled?: boolean;
}

/**
 * Pinch zoom for a streamed page. The box itself grows, with no CSS transform, so
 * everything that measures the picture (taps, scrolling) works at any zoom without
 * knowing about it.
 */
export function useStreamedPageZoom({
	host,
	hostSize,
	frame,
	resetKey,
	enabled = true,
}: UseStreamedPageZoomArgs) {
	const [view, setView] = useState<PanZoomView>(FITTED_VIEW);
	const fitted = useMemo(() => computeStreamedFrameBox(frame, hostSize), [frame, hostSize]);
	// Several moves can arrive before the next render, so the gesture reads from here.
	const latest = useRef({ view, picture: fitted ?? hostSize, hostSize });
	latest.current.picture = fitted ?? hostSize;
	latest.current.hostSize = hostSize;

	const show = useCallback((next: PanZoomView) => {
		const { picture, hostSize: room } = latest.current;
		latest.current.view = clampView(next, picture, room);
		setView(latest.current.view);
	}, []);
	useEffect(() => show(FITTED_VIEW), [resetKey, enabled, show]);

	/** Move the zoomed picture by a scroll step. Returns the part it had no room for, which is the page's. */
	const pan = useCallback(
		(dx: number, dy: number) => {
			const { picture, hostSize: room } = latest.current;
			const from = clampView(latest.current.view, picture, room);
			show({ ...from, x: from.x - dx, y: from.y - dy });
			const to = latest.current.view;
			return { dx: dx - (from.x - to.x), dy: dy - (from.y - to.y) };
		},
		[show]
	);

	const pinch = useMemo(() => createPinch(), []);
	const touchHandlers = useMemo(() => {
		// The second finger takes the touch from whatever lies under it: the page
		// knows one finger only.
		const take = (event: React.PointerEvent, isPinch: boolean) => {
			if (!isPinch) return;
			event.preventDefault();
			event.stopPropagation();
		};
		const isTouch = (event: React.PointerEvent) => event.pointerType === 'touch';
		const lift = (event: React.PointerEvent) => {
			if (isTouch(event)) take(event, pinch.up(event));
		};
		return {
			onPointerDownCapture: (event: React.PointerEvent) => {
				if (isTouch(event)) take(event, pinch.down(event));
			},
			onPointerMoveCapture: (event: React.PointerEvent) => {
				if (!isTouch(event)) return;
				const isPinch = pinch.move(event, ({ at, dx, dy, factor }) => {
					const rect = host.current?.getBoundingClientRect();
					if (!rect) return;
					const about = {
						x: at.x - rect.left - rect.width / 2,
						y: at.y - rect.top - rect.height / 2,
					};
					const { view: from } = latest.current;
					show(
						zoomViewAbout({ ...from, x: from.x + dx, y: from.y + dy }, factor, about, ZOOM_LIMITS)
					);
				});
				take(event, isPinch);
			},
			onPointerUpCapture: lift,
			onPointerCancelCapture: lift,
		};
	}, [host, pinch, show]);

	const box = useMemo(() => {
		if (view.zoom === 1) return fitted;
		const picture = fitted ?? hostSize;
		const { zoom, x, y } = clampView(view, picture, hostSize);
		const width = picture.width * zoom;
		const height = picture.height * zoom;
		return {
			left: (hostSize.width - width) / 2 + x,
			top: (hostSize.height - height) / 2 + y,
			width,
			height,
		};
	}, [view, fitted, hostSize]);

	return { box, pan, touchHandlers: enabled ? touchHandlers : undefined };
}
