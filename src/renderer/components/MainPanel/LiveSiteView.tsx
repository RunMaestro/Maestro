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
	type LiveSiteProblem,
	type LiveSiteStatus,
	type LiveSiteViewMessage,
} from '../../../shared/liveSite';
import { DEFAULT_BROWSER_VIEWPORT_PRESET } from '../../../shared/browserViewport';
import { resolveBrowserTabNavigationTarget } from '../../utils/browserTabPersistence';
import type { LiveSite } from '../../hooks/browser/useLiveSite';
import type { BrowserTabViewHandle } from './BrowserTabView';
import { BrowserDesignModeToggle } from './BrowserDesignModeToggle';
import { BrowserViewNotice } from './BrowserViewSwitch';

const EXTRACT_TIMEOUT_MS = 5_000;
/** How long after a load the page's script has to say where it is. */
const REPORT_GRACE_MS = 1_500;
const MAX_LISTED_ORIGINS = 3;
/** A page that shows something sooner needs no notice. */
const BLANK_GRACE_MS = 1_500;

const NEW_PAGE: LiveSiteStatus = {
	isBlank: true,
	isLoading: true,
	files: 0,
	waiting: '',
	problem: null,
};

function describeProblem({ kind, detail }: LiveSiteProblem): string {
	switch (kind) {
		case 'error':
			return `The page reported: "${detail}".`;
		case 'file':
			return `It could not load ${detail}.`;
		case 'refused':
			return `A request was refused (${detail}), so it may need a login.`;
		case 'service-worker':
			return 'It asked for a service worker, which could not start here.';
	}
}

/** What a page that shows nothing is doing, or what stopped it. */
export function describeBlankPage({ isLoading, files, waiting, problem }: LiveSiteStatus): string {
	const reason = problem ? ` ${describeProblem(problem)}` : '';
	if (!isLoading)
		return `The live page shows nothing.${reason} It runs on another address than the stream, without the stream's login.`;
	const count = files > 0 ? ` ${files} ${files === 1 ? 'file' : 'files'} so far.` : '';
	return `Loading the live page.${count}${waiting ? ` Waiting for ${waiting}.` : ''}${reason}`;
}

/** Public addresses whose notice the user closed. */
const seenAddresses = new Set<string>();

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
	/** The browser did not keep the cookie that lets it in. */
	onBlocked: () => void;
	/** Open the site again, at a new address if the old one is gone. */
	onReopen: () => void;
	onStream: () => void;
	canDesign: boolean;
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
			onBlocked,
			onReopen,
			onStream,
			canDesign,
		},
		ref
	) {
		const frame = useRef<HTMLIFrameElement>(null);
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
		const [status, setStatus] = useState(NEW_PAGE);
		const [isBlankLong, setBlankLong] = useState(false);
		const [pageCount, setPageCount] = useState(0);
		/** Maestro asked for a page that has not started. Its wait counts from the request. */
		const isRequested = useRef(true);
		const [isAddressSeen, setAddressSeen] = useState(() => seenAddresses.has(site.frameOrigin));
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
				} else if (message.type === 'status') {
					if (message.started) {
						setUnreachable([]);
						if (!isRequested.current) setPageCount((count) => count + 1);
						isRequested.current = false;
					}
					setStatus(message);
				} else if (message.type === 'unreachable') {
					setUnreachable((origins) =>
						origins.includes(message.origin) || origins.length >= MAX_LISTED_ORIGINS
							? origins
							: [...origins, message.origin]
					);
				} else if (message.type === 'leave') {
					onLeave(message.url);
				} else if (message.type === 'blocked') {
					onBlocked();
				} else {
					extracts.current.get(message.requestId)?.(message.value);
					extracts.current.delete(message.requestId);
				}
			};
			window.addEventListener('message', listener);
			return () => window.removeEventListener('message', listener);
		}, [site, onLeave, onPathChange, onBlocked]);
		useEffect(() => () => window.clearTimeout(loadTimer.current), []);
		useEffect(() => {
			setBlankLong(false);
			if (!status.isBlank) return;
			const timer = window.setTimeout(() => setBlankLong(true), BLANK_GRACE_MS);
			return () => window.clearTimeout(timer);
		}, [status.isBlank, pageCount]);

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
				setStatus(NEW_PAGE);
				isRequested.current = true;
				setPageCount((count) => count + 1);
				if (frame.current) frame.current.src = site.frameOrigin + path;
			},
			[site.frameOrigin]
		);
		const reload = useCallback(() => {
			setUnreachable([]);
			// A page without the script (an error, another site) cannot be asked.
			if (silent && site.isPublic) onReopen();
			else if (silent) load(requestedPath.current ?? page.path);
			else send({ type: 'reload' });
		}, [silent, site.isPublic, onReopen, load, page.path, send]);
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
				getViewportPreset: () => tab.viewportPreset ?? DEFAULT_BROWSER_VIEWPORT_PRESET,
				setViewportPreset: (preset) => onUpdateTab(tab.id, { viewportPreset: preset }),
			};
		}, [tab, site, page, extract, navigate, send, reload, startDesignMode, onUpdateTab]);

		return (
			<div
				className="flex-1 min-h-0 flex flex-col"
				data-testid="live-site-view"
				style={{ color: theme.colors.textMain, backgroundColor: theme.colors.bgMain }}
			>
				<div
					className="flex items-center gap-2 px-3 py-2 border-b"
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
						className="flex-1 min-w-0"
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
				{site.isPublic && !isAddressSeen && (
					<BrowserViewNotice
						theme={theme}
						onDismiss={() => {
							seenAddresses.add(site.frameOrigin);
							setAddressSeen(true);
						}}
					>
						This dev site has a temporary public address while it is live. Only this browser can
						open it. Choose Stream to close it.
					</BrowserViewNotice>
				)}
				{silent && (
					<BrowserViewNotice theme={theme}>
						This page does not answer Maestro. The dev server may have stopped, or the page went to
						another site. Reload it, or switch to Stream.
					</BrowserViewNotice>
				)}
				{!silent && isBlankLong && (
					<BrowserViewNotice theme={theme} action={{ label: 'Use Stream', onClick: onStream }}>
						{describeBlankPage(status)}
					</BrowserViewNotice>
				)}
				{unreachable.length > 0 && (
					<BrowserViewNotice theme={theme} onDismiss={() => setUnreachable([])}>
						The live page could not reach {unreachable.join(', ')} from this device. If something is
						missing, switch to Stream.
					</BrowserViewNotice>
				)}
				{/* A drag here scrolls the page; it does not open a side panel. */}
				<div className="relative flex-1 min-h-0" data-no-swipe-dismiss>
					<iframe
						ref={frame}
						title={page.title || 'Live dev site'}
						src={site.frameUrl}
						sandbox={SANDBOX}
						allow={PERMISSIONS}
						referrerPolicy="no-referrer"
						className="absolute inset-0 w-full h-full border-0 bg-white"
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
