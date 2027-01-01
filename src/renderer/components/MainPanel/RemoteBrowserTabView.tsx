import React, {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from 'react';
import type { Theme } from '../../types';
import type { BrowserTab } from '../../../shared/browserPage';
import type { BrowserTabViewHandle } from './BrowserTabView';
import type {
	BrowserRelayAction,
	BrowserRelayFrame,
	BrowserRelayInput,
	BrowserRelayViewport,
} from '../../../shared/browserRelay';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { resolveBrowserTabNavigationTarget } from '../../utils/browserTabPersistence';
import { safeClipboardWrite } from '../../utils/clipboard';
import { browserViewportWidth, type BrowserViewportPreset } from '../../../shared/browserViewport';
import { chunkBrowserRelayText } from '../../../shared/browserRelay';
import { BrowserDesignModeLayer } from './BrowserDesignModeLayer';
import { BrowserDesignModeToggle } from './BrowserDesignModeToggle';
import { BrowserViewNotice } from './BrowserViewSwitch';
import { BrowserViewportControl } from './BrowserViewportControl';
import { BrowserTunnelNotice, BrowserTunnelPill } from './BrowserTunnelNotice';
import type { BrowserTunnelView } from '../../hooks/browser/useBrowserTunnel';
import cropImageDataUrl from '../ImageAnnotator/cropImageDataUrl';
import {
	useBrowserDesignMode,
	type BrowserDesignModeProps,
} from '../../hooks/ui/useBrowserDesignMode';
import { useElementSize } from '../../hooks/ui/useElementWidth';
import { DEFAULT_BROWSER_TAB_URL } from '../../utils/browserTabPersistence';
import { computeBrowserViewportBox, streamedPixelRatio } from '../../utils/browserViewport';
import { useStreamedPageZoom } from '../../hooks/browser/useStreamedPageZoom';
import {
	captureDesignPick,
	captureDesignRegion,
	designModeGuestCall,
	type DesignModeGuestAccess,
	type DesignModeRect,
} from '../../utils/designModePicker';
import { createScrollBatcher } from '../../utils/scrollBatcher';
import type { TouchPoint } from '../../utils/touch';
import { createTouchPan } from '../../utils/touchPan';

const FRAME_DELAY_MS = 125;
/** A sharp picture costs about three light ones, so a page that never rests sends fewer of them. */
const SHARP_FRAME_DELAY_MS = 250;

/** The furthest one scroll step may go: the host refuses more. */
const MAX_SCROLL_STEP = 10_000;
const scrollStep = (delta: number) => Math.max(-MAX_SCROLL_STEP, Math.min(MAX_SCROLL_STEP, delta));

export interface RemoteBrowserTabViewProps extends BrowserDesignModeProps {
	tab: BrowserTab;
	theme: Theme;
	onUpdateTab: (tabId: string, updates: Partial<BrowserTab>) => void;
	isActive?: boolean;
	/** The machine the host loads the tab through, or null for the host itself. */
	tunnel?: BrowserTunnelView['tunnel'];
	onRetryTunnel?: () => void;
	/** The user is looking at the tab, even with a dialog open over it (see BrowserTabView). */
	isCurrent?: boolean;
	/** The width this client lays the page out at. */
	viewportPreset: BrowserViewportPreset;
	onViewportPresetChange: (preset: BrowserViewportPreset) => void;
	/** The Live / Stream choice, for a tab that has one. */
	viewSwitch?: React.ReactNode;
	/** Why a site that could be live is streamed. */
	notice?: React.ReactNode;
}

/**
 * The last open of each tab, until the host has answered it. The host gives a tab to one view at a
 * time, so a view that replaces another waits for the one it replaces to be given back.
 */
const openings = new Map<string, Promise<void>>();

/**
 * Pixels and input only: nothing here loads the workload URL. The one page a client
 * does load is a dev site on the host, from an origin of its own (see LiveSiteView).
 */
export const RemoteBrowserTabView = forwardRef<BrowserTabViewHandle, RemoteBrowserTabViewProps>(
	function RemoteBrowserTabView(
		{
			tab,
			theme,
			onUpdateTab,
			isActive = true,
			isCurrent = isActive,
			onDesignPick,
			onDesignQueue,
			designTargets,
			viewportPreset,
			onViewportPresetChange,
			viewSwitch,
			notice,
			tunnel = null,
			onRetryTunnel,
		},
		ref
	) {
		// The room the tab has: the size the host is asked to show the page at.
		const host = useRef<HTMLDivElement>(null);
		// The page's picture, which takes the input. It fills the host unless the
		// page has another shape or the user zoomed in (see useStreamedPageZoom).
		const surface = useRef<HTMLDivElement>(null);
		const keyboardInput = useRef<HTMLTextAreaElement>(null);
		const lease = useRef<string | null>(null);
		// A view the host could not open has no lease to retry with, so the tunnel's return opens it.
		const [openAttempt, setOpenAttempt] = useState(0);
		const openFailed = useRef(false);
		const tunnelUp = tunnel === null || tunnel.state === 'up';
		useEffect(() => {
			if (tunnelUp && openFailed.current) setOpenAttempt((count) => count + 1);
		}, [tunnelUp]);
		const viewport = useRef<BrowserRelayViewport>({ width: 1024, height: 768 });
		const presetRef = useRef(viewportPreset);
		const measure = useCallback(() => {
			const rect = host.current?.getBoundingClientRect();
			if (!rect) return;
			// A narrow, tall screen at a wide preset asks for more height than the host
			// paints. The page then ends above the bottom edge.
			const { width, height } = computeBrowserViewportBox(presetRef.current, rect) ?? rect;
			viewport.current = {
				width: Math.min(2560, Math.max(1, Math.round(width))),
				height: Math.min(1600, Math.max(1, Math.round(height))),
			};
		}, []);
		useEffect(() => {
			presetRef.current = viewportPreset;
			measure();
		}, [viewportPreset, measure]);
		const queue = useRef<Promise<unknown>>(Promise.resolve());
		const queued = useRef(0);
		const alive = useRef(false);
		const frameRef = useRef<BrowserRelayFrame | null>(null);
		const updateRef = useRef(onUpdateTab);
		updateRef.current = onUpdateTab;
		const [frame, setFrame] = useState<BrowserRelayFrame | null>(null);
		const [error, setError] = useState<string | null>(null);
		// Frame polling must not erase a failed navigation before the user sees it.
		const [navigationError, setNavigationError] = useState<string | null>(null);
		const requestedNavigation = useRef<string>();
		const requestedNavigationSequence = useRef(0);
		const navigationGeneration = useRef(0);
		const latestRequestedUrl = useRef(tab.requestedUrl);
		latestRequestedUrl.current = tab.requestedUrl;
		const [bridgeConnected, setBridgeConnected] = useState(true);
		useEffect(() => {
			const listener = (event: Event) => {
				const state = (event as CustomEvent<{ state: string }>).detail.state;
				setBridgeConnected(state === 'connected');
				if (state !== 'connected') setError('Host browser disconnected; input was not replayed');
			};
			window.addEventListener('maestro:bridge-state', listener);
			return () => window.removeEventListener('maestro:bridge-state', listener);
		}, []);
		const [address, setAddress] = useState(tab.url);
		const addressFocused = useRef(false);
		const [findOpen, setFindOpen] = useState(false);
		const [find, setFind] = useState('');
		const [clearArmed, setClearArmed] = useState(false);
		// Only coworking agents read browser tabs, so the visibility toggle exists
		// only while that Encore Feature is on (same gate as BrowserTabView).
		const coworkingEnabled = useSettingsStore((s) => s.encoreFeatures?.coworking === true);
		const clearTimer = useRef<number>();

		// `quiet` is for a request the user did not make (a Design Mode probe): its
		// failure goes to the caller alone.
		const enqueue = useCallback(
			<T,>(operation: (id: string) => Promise<T>, { quiet = false } = {}): Promise<T> => {
				if (!lease.current || !alive.current)
					return Promise.reject(new Error('Remote browser is not connected'));
				if (queued.current >= 128)
					return Promise.reject(new Error('Remote browser input is waiting for the host'));
				const id = lease.current;
				queued.current++;
				const result = queue.current.then(() => {
					if (!alive.current || lease.current !== id)
						throw new Error('Remote browser connection changed');
					return operation(id);
				});
				queue.current = result
					.catch((err: unknown) => {
						if (alive.current && !quiet) setError(err instanceof Error ? err.message : String(err));
					})
					.finally(() => {
						queued.current--;
					});
				return result;
			},
			[]
		);
		const action = useCallback(
			(value: BrowserRelayAction) =>
				enqueue((id) => window.maestro.browserSession.relayAction(id, value)),
			[enqueue]
		);
		const scroll = useMemo(
			() =>
				createScrollBatcher<{ x: number; y: number; modifiers: string[] }>((at, dx, dy) =>
					enqueue((id) =>
						window.maestro.browserSession.relayInput(id, {
							type: 'mouseWheel',
							...at,
							deltaX: scrollStep(dx),
							deltaY: scrollStep(dy),
						})
					)
				),
			[enqueue]
		);
		const send = useCallback(
			(input: BrowserRelayInput) => {
				// A click or a key acts on the page as scrolled so far.
				scroll.flush();
				void enqueue(async (id) => {
					const api = window.maestro.browserSession;
					if (input.type !== 'text') return api.relayInput(id, input);
					// Reserve one operation for the paste so it cannot interleave with typing.
					for (const text of chunkBrowserRelayText(input.text)) {
						if (!alive.current || lease.current !== id) return;
						await api.relayInput(id, { type: 'text', text });
					}
				}).catch(() => {});
			},
			[enqueue, scroll]
		);
		const navigate = useCallback(
			(url: string, onSettled?: () => void) => {
				const target = resolveBrowserTabNavigationTarget(url);
				if (target.kind === 'error') throw new Error(target.message);
				setAddress(target.url);
				setNavigationError(null);
				const generation = ++navigationGeneration.current;
				void action({ kind: 'navigate', url: target.url })
					.catch((err: unknown) => {
						if (alive.current && generation === navigationGeneration.current)
							setNavigationError(err instanceof Error ? err.message : String(err));
					})
					.finally(onSettled);
				return target.url;
			},
			[action]
		);

		useEffect(() => {
			const url = tab.requestedUrl;
			if (!url) {
				requestedNavigation.current = undefined;
				return;
			}
			if (!frame || !lease.current || !alive.current || requestedNavigation.current === url) return;
			requestedNavigation.current = url;
			const sequence = ++requestedNavigationSequence.current;
			const requestLease = lease.current;
			const settled = () => {
				// A newer tip may have requested another URL while this was in flight.
				if (
					alive.current &&
					lease.current === requestLease &&
					requestedNavigationSequence.current === sequence &&
					latestRequestedUrl.current === url
				) {
					updateRef.current(tab.id, { requestedUrl: undefined });
				}
			};
			try {
				navigate(url, settled);
			} catch (err) {
				setNavigationError(err instanceof Error ? err.message : String(err));
				settled();
			}
		}, [tab.id, tab.requestedUrl, frame, navigate]);

		// The host's frame, or a rect of it (frame px) cut out here. No pixel ratio
		// is sent, so the picture is one pixel per frame px and the rect fits it.
		const captureFrame = useCallback(
			async (rect?: DesignModeRect): Promise<string> => {
				const { dataUrl } = await enqueue((id) =>
					window.maestro.browserSession.relayFrame(id, viewport.current)
				);
				if (!rect) return dataUrl;
				const { x, y, width: w, height: h } = rect;
				return (await cropImageDataUrl(dataUrl, { x, y, w, h }, 1)).dataUrl;
			},
			[enqueue]
		);
		const designAccess = useMemo<DesignModeGuestAccess>(
			() => ({
				run: (request) => {
					// The page's Space watch answers only when Space is released, which
					// would hold up every frame and input behind it. It is not needed:
					// the keyboard is always in this document, so the layer hears the
					// release itself.
					if (request.type === 'passthrough')
						return Promise.reject(new Error('The streamed page does not watch for Space'));
					if (request.type === 'endPassthrough') return Promise.resolve(null);
					// The host runs a script once the document has loaded, and the
					// frames would wait with it.
					if (frameRef.current?.page?.loading)
						return Promise.reject(new Error('The page is still loading'));
					return enqueue(
						(id) =>
							window.maestro.browserSession.relayAction(id, {
								kind: 'eval',
								code: designModeGuestCall(request),
							}),
						{ quiet: true }
					);
				},
				zoom: () => frameRef.current?.page?.scale ?? 1,
				capture: captureFrame,
				// Not while the app is in the background, where no key is heard.
				focused: () => document.hasFocus() && document.activeElement === keyboardInput.current,
				blur: () => keyboardInput.current?.blur(),
			}),
			[captureFrame, enqueue]
		);
		// A host that predates `page` cannot say how its frames map to the page, so
		// its tabs do not offer Design Mode.
		const designMode = useBrowserDesignMode({
			tab,
			pageReady: !!frame?.page && frame.url !== DEFAULT_BROWSER_TAB_URL,
			isActive,
			isCurrent,
			onUpdateTab,
			onDesignPick,
			onDesignQueue,
		});
		const { toggle: toggleDesignMode } = designMode;

		useImperativeHandle(
			ref,
			() => ({
				getTabId: () => tab.id,
				getMeta: () => ({
					url: frameRef.current?.url ?? tab.url,
					title: frameRef.current?.title ?? tab.title,
				}),
				getContent: async () => String(await action({ kind: 'extract', format: 'text' })),
				extract: async (format) => String(await action({ kind: 'extract', format })),
				executeJavaScript: (code) => action({ kind: 'eval', code }),
				capturePage: captureFrame,
				navigate,
				goBack: () => {
					void action({ kind: 'back' }).catch(() => {});
				},
				goForward: () => {
					void action({ kind: 'forward' }).catch(() => {});
				},
				reload: () => {
					void action({ kind: 'reload' }).catch(() => {});
				},
				stop: () => {
					void action({ kind: 'stop' }).catch(() => {});
				},
				openFind: () => setFindOpen(true),
				focusWebview: () => keyboardInput.current?.focus(),
				toggleDesignMode,
				inspectElement: (selector) =>
					captureDesignPick(designAccess, { type: 'describeSelector', selector }),
				inspectRegion: ({ x, y, width, height }) =>
					captureDesignRegion(designAccess, { type: 'region', x, y, width, height }),
				getViewportPreset: () => viewportPreset,
				setViewportPreset: onViewportPresetChange,
			}),
			[
				action,
				captureFrame,
				designAccess,
				navigate,
				tab.id,
				tab.title,
				tab.url,
				viewportPreset,
				onViewportPresetChange,
				toggleDesignMode,
			]
		);

		useEffect(() => {
			if (!isActive || !bridgeConnected) return;
			const room = host.current;
			if (!room) return;
			alive.current = true;
			setError(null);
			let stopped = false;
			let timer: number | undefined;
			let id: string | undefined;
			// The picture on screen, for this lease only.
			let shown: BrowserRelayFrame | undefined;
			measure();
			const observer = new ResizeObserver(measure);
			observer.observe(room);
			const preventLocalScroll = (event: WheelEvent) => event.preventDefault();
			room.addEventListener('wheel', preventLocalScroll, { passive: false });
			const api = window.maestro.browserSession;
			const pump = async () => {
				if (stopped || !id) return;
				let delay = FRAME_DELAY_MS;
				try {
					// The ratio is read each time: it changes when the window moves to another
					// screen, and when the user zooms.
					const pageWidth = frameRef.current?.width ?? viewport.current.width;
					const devicePixelRatio = streamedPixelRatio(
						window.devicePixelRatio,
						surface.current?.getBoundingClientRect().width ?? 0,
						pageWidth
					);
					const received = await enqueue((current) =>
						api.relayFrame(current, { ...viewport.current, devicePixelRatio }, shown?.frameRevision)
					);
					if (stopped) return;
					let next = received;
					if (received.unchanged && shown) {
						next = { ...received, dataUrl: shown.dataUrl };
					} else {
						const image = new Image();
						image.src = received.dataUrl;
						await image.decode();
						if (stopped) return;
						if (image.naturalWidth > next.width) delay = SHARP_FRAME_DELAY_MS;
					}
					shown = next;
					frameRef.current = next;
					setFrame(next);
					setError(null);
					if (!addressFocused.current) setAddress(next.url);
					// Host owns metadata persistence. A frame is presentation, not a session write.
				} catch (err) {
					delay = 1000;
					if (!stopped) setError(err instanceof Error ? err.message : String(err));
				} finally {
					if (!stopped)
						timer = window.setTimeout(() => {
							void pump();
						}, delay);
				}
			};
			const session = useSessionStore
				.getState()
				.sessions.find((s) => s.browserTabs?.some((t) => t.id === tab.id));
			openFailed.current = false;
			const earlier = openings.get(tab.id);
			const opening = Promise.withResolvers<void>();
			openings.set(tab.id, opening.promise);
			void (async () => {
				try {
					await earlier;
					if (stopped) return;
					if (!session) throw new Error('Browser tab host session is unavailable');
					id = await api.relayOpen({ sessionId: session.id, tabId: tab.id }, viewport.current);
					if (stopped) {
						await api.relayClose(id);
						return;
					}
					lease.current = id;
					opening.resolve();
					await pump();
				} catch (err) {
					if (!stopped) {
						openFailed.current = !lease.current;
						setError(err instanceof Error ? err.message : String(err));
					}
				} finally {
					opening.resolve();
					if (openings.get(tab.id) === opening.promise) openings.delete(tab.id);
				}
			})();
			return () => {
				stopped = true;
				alive.current = false;
				lease.current = null;
				requestedNavigation.current = undefined;
				navigationGeneration.current++;
				observer.disconnect();
				if (timer) window.clearTimeout(timer);
				room.removeEventListener('wheel', preventLocalScroll);
				if (id) void api.relayClose(id).catch(() => {});
			};
		}, [tab.id, isActive, bridgeConnected, openAttempt, enqueue, measure]);

		useEffect(() => {
			if (!addressFocused.current) setAddress(tab.url);
		}, [tab.url]);
		useEffect(
			() => () => {
				if (clearTimer.current) window.clearTimeout(clearTimer.current);
			},
			[]
		);
		const hostSize = useElementSize(host);
		const {
			box: frameBox,
			pan: panPicture,
			touchHandlers,
		} = useStreamedPageZoom({
			host,
			hostSize,
			frame,
			resetKey: viewportPreset,
			// Its card is laid out on the picture, so a zoomed one would cut it off.
			enabled: !designMode.armed,
		});
		// The desktop app lays out a tab it shows, and a client's pick must not change that.
		const presetWidth = browserViewportWidth(viewportPreset);
		const isDesktopWidth =
			presetWidth !== null &&
			frame?.offscreen === false &&
			Math.abs(frame.width / (frame.page?.scale ?? 1) - presetWidth) > 1;
		const point = (event: { clientX: number; clientY: number }) => {
			const rect = surface.current!.getBoundingClientRect();
			const dimensions = frameRef.current ?? viewport.current;
			return {
				x: Math.min(
					dimensions.width - 1,
					Math.max(0, Math.round(((event.clientX - rect.left) * dimensions.width) / rect.width))
				),
				y: Math.min(
					dimensions.height - 1,
					Math.max(0, Math.round(((event.clientY - rect.top) * dimensions.height) / rect.height))
				),
			};
		};
		const modifiers = (event: React.KeyboardEvent | React.PointerEvent | React.WheelEvent) =>
			[
				event.shiftKey ? 'shift' : '',
				event.ctrlKey ? 'control' : '',
				event.altKey ? 'alt' : '',
				event.metaKey ? 'meta' : '',
			].filter(Boolean);
		const pointer = (event: React.PointerEvent, type: 'mouseDown' | 'mouseUp' | 'mouseMove') => {
			event.preventDefault();
			event.stopPropagation();
			if (type === 'mouseDown') {
				keyboardInput.current?.focus();
				event.currentTarget.setPointerCapture(event.pointerId);
			}
			send({
				type,
				...point(event),
				button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
				buttons: event.buttons,
				clickCount: Math.min(3, Math.max(1, event.detail)),
				modifiers: modifiers(event),
			});
		};
		const touchPan = useMemo(() => createTouchPan(), []);
		const panPage = ({ x, y }: TouchPoint, dx: number, dy: number) => {
			const current = frameRef.current;
			// A zoomed picture moves first, and the page scrolls once it is at its edge.
			const rest = panPicture(dx, dy);
			if (!rest.dx && !rest.dy) return;
			// The page follows the finger: client px to frame px to page CSS px.
			const width = surface.current!.getBoundingClientRect().width;
			const ratio = current ? current.width / width / (current.page?.scale ?? 1) : 1;
			scroll.push(
				{ ...point({ clientX: x, clientY: y }), modifiers: [] },
				rest.dx * ratio,
				rest.dy * ratio
			);
		};
		const tapPage = ({ x, y }: TouchPoint) => {
			const at = { ...point({ clientX: x, clientY: y }), button: 'left' as const, clickCount: 1 };
			send({ type: 'mouseMove', ...at, buttons: 0 });
			send({ type: 'mouseDown', ...at, buttons: 1 });
			send({ type: 'mouseUp', ...at, buttons: 0 });
			// On a tap only: this raises a phone's keyboard, which must not come up
			// under a finger that scrolls. The field is at the picture's corner, which can
			// be out of view.
			keyboardInput.current?.focus({ preventScroll: true });
		};
		const key = (event: React.KeyboardEvent, type: 'keyDown' | 'keyUp') => {
			if (event.defaultPrevented || event.nativeEvent.isComposing) return;
			// Under the Design Mode layer the page has the keyboard only while Space
			// is held to use it, and that Space is not for the page.
			if (designMode.armed && event.key === ' ') {
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			if (
				(event.ctrlKey || event.metaKey) &&
				!event.altKey &&
				['c', 'x'].includes(event.key.toLowerCase())
			) {
				event.preventDefault();
				event.stopPropagation();
				if (type === 'keyDown')
					void enqueue(async (id) => {
						const api = window.maestro.browserSession;
						const selected = await api.relayAction(id, { kind: 'selection' });
						if (typeof selected !== 'string')
							throw new Error('Host browser returned an invalid selection');
						if (!selected) return;
						if (!(await safeClipboardWrite(selected)))
							throw new Error('Could not copy to the client clipboard');
						if (event.key.toLowerCase() === 'x')
							await api.relayAction(id, { kind: 'deleteSelection' });
					}).catch(() => {});
				return;
			}
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
				event.stopPropagation();
				return;
			}
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
				event.preventDefault();
				event.stopPropagation();
				setFindOpen(true);
				return;
			}
			// Application shortcuts belong to this client, never the owning host window.
			if (
				(event.metaKey || event.ctrlKey || event.altKey) &&
				!['Meta', 'Control', 'Alt', 'Shift'].includes(event.key) &&
				!(!event.altKey && 'acvxz'.includes(event.key.toLowerCase()))
			)
				return;
			event.preventDefault();
			event.stopPropagation();
			const keyCode = event.key;
			send({ type, keyCode, modifiers: modifiers(event) });
			if (
				type === 'keyDown' &&
				event.key.length === 1 &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey &&
				!event.nativeEvent.isComposing
			)
				send({ type: 'char', keyCode: event.key, modifiers: modifiers(event) });
		};

		return (
			<div
				className="flex-1 min-h-0 flex flex-col"
				data-testid="browser-tab-view"
				style={{ color: theme.colors.textMain, backgroundColor: theme.colors.bgMain }}
			>
				<div
					className="flex flex-wrap items-center gap-2 px-3 py-2 border-b"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
				>
					<button
						title="Back"
						disabled={!frame?.canGoBack}
						onClick={() => {
							void action({ kind: 'back' }).catch(() => {});
						}}
					>
						←
					</button>
					<button
						title="Forward"
						disabled={!frame?.canGoForward}
						onClick={() => {
							void action({ kind: 'forward' }).catch(() => {});
						}}
					>
						→
					</button>
					<button
						title={frame?.isLoading ? 'Stop' : 'Reload'}
						onClick={() => {
							void action({ kind: frame?.isLoading ? 'stop' : 'reload' }).catch(() => {});
						}}
					>
						↻
					</button>
					{tunnel ? <BrowserTunnelPill theme={theme} tunnel={tunnel} /> : null}
					<form
						className="flex-1 min-w-[10rem]"
						onSubmit={(event) => {
							event.preventDefault();
							try {
								navigate(address);
							} catch (err) {
								setError(err instanceof Error ? err.message : String(err));
							}
						}}
					>
						<input
							className="w-full bg-transparent border rounded px-2 py-1"
							aria-label="Browser URL"
							value={address}
							onChange={(event) => setAddress(event.target.value)}
							onFocus={(event) => {
								addressFocused.current = true;
								event.target.select();
							}}
							onBlur={() => {
								addressFocused.current = false;
							}}
						/>
					</form>
					{viewSwitch}
					<BrowserViewportControl
						theme={theme}
						value={viewportPreset}
						onChange={onViewportPresetChange}
					/>
					<button title="Find in page" onClick={() => setFindOpen(!findOpen)}>
						Find
					</button>
					{onDesignPick && (
						<BrowserDesignModeToggle
							theme={theme}
							on={designMode.designMode}
							available={designMode.available}
							onToggle={designMode.toggle}
						/>
					)}
					<button
						title="Open in host external browser"
						onClick={() => {
							void window.maestro.shell.openExternal(frame?.url ?? tab.url);
						}}
					>
						External
					</button>
					{coworkingEnabled && (
						<button
							title={
								tab.hiddenFromAgent ? 'Expose to coworking agents' : 'Hide from coworking agents'
							}
							aria-pressed={tab.hiddenFromAgent === true}
							onClick={() => updateRef.current(tab.id, { hiddenFromAgent: !tab.hiddenFromAgent })}
						>
							{tab.hiddenFromAgent ? 'Hidden' : 'Visible'}
						</button>
					)}
					<button
						title="Clear host browsing data (click twice)"
						onClick={() => {
							if (!clearArmed) {
								setClearArmed(true);
								clearTimer.current = window.setTimeout(() => setClearArmed(false), 4000);
								return;
							}
							setClearArmed(false);
							if (clearTimer.current) window.clearTimeout(clearTimer.current);
							void action({ kind: 'clearData' })
								.then(() => action({ kind: 'reload' }))
								.catch(() => {});
						}}
					>
						{clearArmed ? 'Confirm clear' : 'Clear'}
					</button>
				</div>
				{notice}
				{isDesktopWidth && (
					<BrowserViewNotice theme={theme}>
						The desktop app has this tab open, so you see it at the width it has there.
					</BrowserViewNotice>
				)}
				{(navigationError || error) && (
					<div role="alert" className="px-3 py-2 text-sm" style={{ color: theme.colors.error }}>
						{navigationError || error}
					</div>
				)}
				{findOpen && (
					<form
						className="flex gap-2 px-3 py-1"
						onSubmit={(event) => {
							event.preventDefault();
							void action({ kind: 'find', text: find, findNext: true }).catch(() => {});
						}}
					>
						<input
							autoFocus
							aria-label="Find in page"
							value={find}
							className="bg-transparent border rounded px-2"
							onChange={(event) => {
								setFind(event.target.value);
								void action({ kind: 'find', text: event.target.value }).catch(() => {});
							}}
						/>
						<button
							type="button"
							onClick={() => {
								void action({ kind: 'find', text: find, findNext: true, forward: false }).catch(
									() => {}
								);
							}}
						>
							Previous
						</button>
						<button>Next</button>
						<button
							type="button"
							onClick={() => {
								setFindOpen(false);
								void action({ kind: 'find', text: '' }).catch(() => {});
							}}
						>
							Close
						</button>
					</form>
				)}
				<div
					ref={host}
					className="relative flex-1 min-h-0 overflow-hidden"
					// A drag here scrolls the page; it does not open a side panel.
					data-no-swipe-dismiss
					{...touchHandlers}
				>
					{tunnel && !tunnelUp && onRetryTunnel ? (
						<BrowserTunnelNotice theme={theme} tunnel={tunnel} onRetry={onRetryTunnel} />
					) : null}
					<div className="absolute" style={frameBox ?? { inset: 0 }}>
						<div
							ref={surface}
							tabIndex={0}
							role="application"
							aria-label="Host browser page"
							className="absolute inset-0 overflow-hidden outline-none"
							style={{ touchAction: 'none' }}
							onPointerDown={(event) => {
								if (event.pointerType !== 'touch') {
									pointer(event, 'mouseDown');
									return;
								}
								event.preventDefault();
								event.stopPropagation();
								touchPan.down(event);
							}}
							onPointerUp={(event) => {
								if (event.pointerType === 'touch') touchPan.up(event, { onTap: tapPage });
								else pointer(event, 'mouseUp');
							}}
							onPointerMove={(event) => {
								if (event.pointerType === 'touch') touchPan.move(event, { onPan: panPage });
								else if (queued.current < 2) pointer(event, 'mouseMove');
							}}
							onPointerCancel={touchPan.cancel}
							onContextMenu={(event) => event.preventDefault()}
							onKeyDown={(event) => key(event, 'keyDown')}
							onKeyUp={(event) => key(event, 'keyUp')}
							onCompositionEnd={(event) => {
								send({ type: 'text', text: event.data });
								if (keyboardInput.current) keyboardInput.current.value = '';
							}}
							onPaste={(event) => {
								event.preventDefault();
								send({ type: 'text', text: event.clipboardData.getData('text/plain') });
							}}
							onWheel={(event) => {
								event.preventDefault();
								event.stopPropagation();
								const scale =
									event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.current.height : 1;
								scroll.push(
									{ ...point(event), modifiers: modifiers(event) },
									event.deltaX * scale,
									event.deltaY * scale
								);
							}}
						>
							{frame ? (
								<img
									alt="Host browser page"
									src={frame.dataUrl}
									draggable={false}
									className="w-full h-full pointer-events-none"
								/>
							) : (
								<div className="p-4 text-sm">Connecting to the host browser…</div>
							)}
							<textarea
								ref={keyboardInput}
								aria-label="Host browser keyboard input"
								tabIndex={-1}
								className="absolute w-px h-px opacity-0"
								onChange={(event) => {
									if (!(event.nativeEvent as InputEvent).isComposing && event.target.value) {
										send({ type: 'text', text: event.target.value });
										event.target.value = '';
									}
								}}
							/>
						</div>
						{/* Beside the surface, not in it: its keys must not reach the page. */}
						{designMode.armed ? (
							<BrowserDesignModeLayer
								theme={theme}
								access={designAccess}
								pageLoadCount={frame?.page?.loads ?? 0}
								onExit={designMode.exit}
								onDeliver={designMode.deliver}
								onQueue={designMode.queue}
								targets={designTargets}
							/>
						) : null}
					</div>
				</div>
			</div>
		);
	}
);
