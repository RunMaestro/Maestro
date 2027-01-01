import React, {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from 'react';
import type { Theme } from '../../types';
import type { BrowserTab } from '../../../shared/browserPage';
import {
	LIVE_SITE_MESSAGE,
	parseLiveSiteMessage,
	type LiveSiteExtractFormat,
	type LiveSiteViewMessage,
} from '../../../shared/liveSite';
import type { BrowserViewportPreset } from '../../../shared/browserViewport';
import { resolveBrowserTabNavigationTarget } from '../../utils/browserTabPersistence';
import { useElementSize } from '../../hooks/ui/useElementWidth';
import { computeBrowserViewportBox } from '../../utils/browserViewport';
import { isCoarsePointer } from '../../utils/touch';
import type { LiveSite } from '../../hooks/browser/useLiveSite';
import type { BrowserTabViewHandle } from './BrowserTabView';
import { BrowserDesignModeToggle } from './BrowserDesignModeToggle';
import { BrowserViewNotice } from './BrowserViewSwitch';
import { BrowserViewportControl } from './BrowserViewportControl';

const EXTRACT_TIMEOUT_MS = 5_000;
/** How long after a load the page's script has to say where it is. */
const REPORT_GRACE_MS = 1_500;
const MAX_LISTED_ORIGINS = 3;

/**
 * The page's own origin is not Maestro's, so `allow-same-origin` gives it its own
 * storage and nothing of ours. Left out on purpose: navigating the top window, and
 * popups that escape the sandbox.
 */
const SANDBOX =
	'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock';
/**
 * No camera, microphone, location or clipboard reading: the browser would ask for
 * them in Maestro's name, or not ask at all where Maestro already has them.
 */
const PERMISSIONS = 'fullscreen; autoplay; clipboard-write';

interface LiveSiteViewProps {
	tab: BrowserTab;
	theme: Theme;
	site: LiveSite;
	viewSwitch: React.ReactNode;
	onUpdateTab: (tabId: string, updates: Partial<BrowserTab>) => void;
	/** Show another address, which the stream opens. */
	onLeave: (url: string) => void;
	onPathChange: (siteOrigin: string, path: string) => void;
	canDesign: boolean;
	viewportPreset: BrowserViewportPreset;
	onViewportPresetChange: (preset: BrowserViewportPreset) => void;
}

/** A dev site on the host as a real page: its own DOM, scrolling, selection and hot reload. */
export const LiveSiteView = forwardRef<BrowserTabViewHandle, LiveSiteViewProps>(
	function LiveSiteView(
		{
			tab,
			theme,
			site,
			viewSwitch,
			onUpdateTab,
			onLeave,
			onPathChange,
			canDesign,
			viewportPreset,
			onViewportPresetChange,
		},
		ref
	) {
		const frame = useRef<HTMLIFrameElement>(null);
		const room = useRef<HTMLDivElement>(null);
		const roomSize = useElementSize(room);
		const viewportBox = computeBrowserViewportBox(viewportPreset, roomSize);
		// Maestro gets no touch on another origin's page, so it cannot zoom one.
		const [zoomHint, setZoomHint] = useState(true);
		const [page, setPage] = useState({
			path: site.path,
			title: '',
			canGoBack: false,
			canGoForward: false,
		});
		const [address, setAddress] = useState(site.siteOrigin + site.path);
		const addressFocused = useRef(false);
		const [unreachable, setUnreachable] = useState<string[]>([]);
		const [silent, setSilent] = useState(false);
		const [error, setError] = useState<string | null>(null);
		const lastReport = useRef(0);
		/** The address Maestro sent the page to, until the page says where it is. */
		const requestedPath = useRef<string | null>(null);
		const loadTimer = useRef<number>();
		const extracts = useRef(new Map<number, (value: string) => void>());
		const nextExtract = useRef(0);

		useEffect(() => {
			const listener = (event: MessageEvent) => {
				if (event.source !== frame.current?.contentWindow || event.origin !== site.frameOrigin)
					return;
				const message = parseLiveSiteMessage(event.data);
				if (!message) return;
				if (message.type === 'location') {
					lastReport.current = performance.now();
					requestedPath.current = null;
					setSilent(false);
					setPage(message);
					onPathChange(site.siteOrigin, message.path);
					if (!addressFocused.current) setAddress(site.siteOrigin + message.path);
				} else if (message.type === 'unreachable') {
					setUnreachable((origins) =>
						origins.includes(message.origin) || origins.length >= MAX_LISTED_ORIGINS
							? origins
							: [...origins, message.origin]
					);
				} else if (message.type === 'leave') {
					onLeave(message.url);
				} else {
					extracts.current.get(message.requestId)?.(message.value);
					extracts.current.delete(message.requestId);
				}
			};
			window.addEventListener('message', listener);
			return () => window.removeEventListener('message', listener);
		}, [site, onLeave, onPathChange]);
		useEffect(() => () => window.clearTimeout(loadTimer.current), []);

		const send = useCallback(
			(message: LiveSiteViewMessage) =>
				frame.current?.contentWindow?.postMessage(
					{ source: LIVE_SITE_MESSAGE, ...message },
					site.frameOrigin
				),
			[site.frameOrigin]
		);
		const load = useCallback(
			(path: string) => {
				requestedPath.current = path;
				if (frame.current) frame.current.src = site.frameOrigin + path;
			},
			[site.frameOrigin]
		);
		const reload = useCallback(() => {
			setUnreachable([]);
			// A page without the script (an error, another site) cannot be asked.
			if (silent) load(requestedPath.current ?? page.path);
			else send({ type: 'reload' });
		}, [silent, load, page.path, send]);
		const navigate = useCallback(
			(value: string) => {
				const target = resolveBrowserTabNavigationTarget(value);
				if (target.kind === 'error') throw new Error(target.message);
				setError(null);
				const url = new URL(target.url);
				if (url.origin === site.siteOrigin) load(url.pathname + url.search + url.hash);
				else onLeave(target.url);
				return target.url;
			},
			[site.siteOrigin, load, onLeave]
		);
		const extract = useCallback(
			(format: LiveSiteExtractFormat) =>
				new Promise<string>((resolve, reject) => {
					const requestId = ++nextExtract.current;
					const timer = window.setTimeout(() => {
						extracts.current.delete(requestId);
						reject(new Error('The live page did not answer'));
					}, EXTRACT_TIMEOUT_MS);
					extracts.current.set(requestId, (value) => {
						window.clearTimeout(timer);
						resolve(value);
					});
					send({ type: 'extract', requestId, format });
				}),
			[send]
		);
		const startDesignMode = useCallback(
			() => onUpdateTab(tab.id, { designMode: true }),
			[onUpdateTab, tab.id]
		);

		useImperativeHandle(ref, () => {
			const streamOnly = () =>
				Promise.reject(
					new Error('The live page is on this device. Switch the tab to Stream first.')
				);
			return {
				getTabId: () => tab.id,
				getMeta: () => ({ url: site.siteOrigin + page.path, title: page.title || tab.title }),
				getContent: () => extract('text'),
				extract,
				executeJavaScript: streamOnly,
				capturePage: streamOnly,
				navigate,
				goBack: () => send({ type: 'back' }),
				goForward: () => send({ type: 'forward' }),
				reload,
				stop: () => {},
				openFind: () => setError("Click the page, then use your browser's own Find."),
				focusWebview: () => frame.current?.focus(),
				toggleDesignMode: startDesignMode,
				inspectElement: streamOnly,
				inspectRegion: streamOnly,
				getViewportPreset: () => viewportPreset,
				setViewportPreset: onViewportPresetChange,
			};
		}, [
			tab,
			site,
			page,
			extract,
			navigate,
			send,
			reload,
			startDesignMode,
			viewportPreset,
			onViewportPresetChange,
		]);

		return (
			<div
				className="flex-1 min-h-0 flex flex-col"
				data-testid="live-site-view"
				style={{ color: theme.colors.textMain, backgroundColor: theme.colors.bgMain }}
			>
				<div
					className="flex flex-wrap items-center gap-2 px-3 py-2 border-b"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
				>
					<button title="Back" disabled={!page.canGoBack} onClick={() => send({ type: 'back' })}>
						←
					</button>
					<button
						title="Forward"
						disabled={!page.canGoForward}
						onClick={() => send({ type: 'forward' })}
					>
						→
					</button>
					<button title="Reload" onClick={reload}>
						↻
					</button>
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
					{canDesign && (
						<BrowserDesignModeToggle
							theme={theme}
							on={false}
							available
							onToggle={startDesignMode}
						/>
					)}
				</div>
				{error && (
					<BrowserViewNotice theme={theme} onDismiss={() => setError(null)}>
						{error}
					</BrowserViewNotice>
				)}
				{silent && (
					<BrowserViewNotice theme={theme}>
						This page does not answer Maestro. The dev server may have stopped, or the page went to
						another site. Reload it, or switch to Stream.
					</BrowserViewNotice>
				)}
				{unreachable.length > 0 && (
					<BrowserViewNotice theme={theme} onDismiss={() => setUnreachable([])}>
						The live page could not reach {unreachable.join(', ')} from this device. If something is
						missing, switch to Stream.
					</BrowserViewNotice>
				)}
				{zoomHint && viewportBox && viewportBox.scale < 1 && isCoarsePointer() && (
					<BrowserViewNotice theme={theme} onDismiss={() => setZoomHint(false)}>
						To zoom in with two fingers, switch to Stream.
					</BrowserViewNotice>
				)}
				{/* A drag here scrolls the page; it does not open a side panel. */}
				<div ref={room} className="relative flex-1 min-h-0 overflow-hidden" data-no-swipe-dismiss>
					<iframe
						ref={frame}
						title={page.title || 'Live dev site'}
						src={site.frameUrl}
						sandbox={SANDBOX}
						allow={PERMISSIONS}
						referrerPolicy="no-referrer"
						className="absolute border-0 bg-white"
						style={
							viewportBox
								? {
										left: viewportBox.frame.left,
										top: 0,
										width: viewportBox.width,
										height: viewportBox.height,
										transform: `scale(${viewportBox.scale})`,
										transformOrigin: '0 0',
									}
								: { left: 0, top: 0, width: '100%', height: '100%' }
						}
						onLoad={() => {
							// Only the page that is loaded now can answer.
							const asked = performance.now();
							send({ type: 'report' });
							window.clearTimeout(loadTimer.current);
							loadTimer.current = window.setTimeout(
								() => setSilent(lastReport.current < asked),
								REPORT_GRACE_MS
							);
						}}
					/>
				</div>
			</div>
		);
	}
);
