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
import { DEFAULT_BROWSER_VIEWPORT_PRESET } from '../../../shared/browserViewport';
import { chunkBrowserRelayText } from '../../../shared/browserRelay';

interface RemoteBrowserTabViewProps {
	tab: BrowserTab;
	theme: Theme;
	onUpdateTab: (tabId: string, updates: Partial<BrowserTab>) => void;
	isActive?: boolean;
}

/** Pixels and input only. No iframe/webview on the client ever loads the workload URL. */
export const RemoteBrowserTabView = forwardRef<BrowserTabViewHandle, RemoteBrowserTabViewProps>(
	function RemoteBrowserTabView({ tab, theme, onUpdateTab, isActive = true }, ref) {
		const surface = useRef<HTMLDivElement>(null);
		const keyboardInput = useRef<HTMLTextAreaElement>(null);
		const lease = useRef<string | null>(null);
		const viewport = useRef<BrowserRelayViewport>({ width: 1024, height: 768 });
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

		const enqueue = useCallback(<T,>(operation: (id: string) => Promise<T>): Promise<T> => {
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
					if (alive.current) setError(err instanceof Error ? err.message : String(err));
				})
				.finally(() => {
					queued.current--;
				});
			return result;
		}, []);
		const action = useCallback(
			(value: BrowserRelayAction) =>
				enqueue((id) => window.maestro.browserSession.relayAction(id, value)),
			[enqueue]
		);
		const send = useCallback(
			(input: BrowserRelayInput) => {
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
			[enqueue]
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
				capturePage: async () => {
					const image = await enqueue((id) =>
						window.maestro.browserSession.relayFrame(id, viewport.current)
					);
					return image.dataUrl;
				},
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
				// Design Mode scripts and crops a live guest; a streamed page has neither.
				toggleDesignMode: () => {},
				inspectElement: async () => {
					throw new Error('Design Mode needs a browser tab running in this window');
				},
				inspectRegion: async () => {
					throw new Error('Design Mode needs a browser tab running in this window');
				},
				// The preset is tab state: it is saved here and applied when the tab
				// opens in a window with a live guest. A streamed page is drawn at the
				// size this view relays, so it shows no preset of its own.
				getViewportPreset: () => tab.viewportPreset ?? DEFAULT_BROWSER_VIEWPORT_PRESET,
				setViewportPreset: (preset) => updateRef.current(tab.id, { viewportPreset: preset }),
			}),
			[action, enqueue, navigate, tab.id, tab.title, tab.url, tab.viewportPreset]
		);

		useEffect(() => {
			if (!isActive || !bridgeConnected) return;
			const host = surface.current;
			if (!host) return;
			alive.current = true;
			setError(null);
			let stopped = false;
			let timer: number | undefined;
			let id: string | undefined;
			const measure = () => {
				const rect = host.getBoundingClientRect();
				viewport.current = {
					width: Math.min(2560, Math.max(1, Math.round(rect.width))),
					height: Math.min(1600, Math.max(1, Math.round(rect.height))),
				};
			};
			measure();
			const observer = new ResizeObserver(measure);
			observer.observe(host);
			const preventLocalScroll = (event: WheelEvent) => event.preventDefault();
			host.addEventListener('wheel', preventLocalScroll, { passive: false });
			const api = window.maestro.browserSession;
			const pump = async () => {
				if (stopped || !id) return;
				let delay = 125;
				try {
					const next = await enqueue((current) => api.relayFrame(current, viewport.current));
					if (stopped) return;
					const image = new Image();
					image.src = next.dataUrl;
					await image.decode();
					if (stopped) return;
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
			void (async () => {
				try {
					if (!session) throw new Error('Browser tab host session is unavailable');
					id = await api.relayOpen({ sessionId: session.id, tabId: tab.id }, viewport.current);
					if (stopped) {
						await api.relayClose(id);
						return;
					}
					lease.current = id;
					await pump();
				} catch (err) {
					if (!stopped) setError(err instanceof Error ? err.message : String(err));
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
				host.removeEventListener('wheel', preventLocalScroll);
				if (id) void api.relayClose(id).catch(() => {});
			};
		}, [tab.id, isActive, bridgeConnected, enqueue]);

		useEffect(() => {
			if (!addressFocused.current) setAddress(tab.url);
		}, [tab.url]);
		useEffect(
			() => () => {
				if (clearTimer.current) window.clearTimeout(clearTimer.current);
			},
			[]
		);
		const point = (event: React.PointerEvent | React.WheelEvent) => {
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
		const key = (event: React.KeyboardEvent, type: 'keyDown' | 'keyUp') => {
			if (event.defaultPrevented || event.nativeEvent.isComposing) return;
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
					className="flex items-center gap-2 px-3 py-2 border-b"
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
					<button title="Find in page" onClick={() => setFindOpen(!findOpen)}>
						Find
					</button>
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
					ref={surface}
					tabIndex={0}
					role="application"
					aria-label="Host browser page"
					className="relative flex-1 min-h-0 overflow-hidden outline-none"
					style={{ touchAction: 'none' }}
					onPointerDown={(event) => pointer(event, 'mouseDown')}
					onPointerUp={(event) => pointer(event, 'mouseUp')}
					onPointerMove={(event) => {
						if (queued.current < 2) pointer(event, 'mouseMove');
					}}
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
						send({
							type: 'mouseWheel',
							...point(event),
							deltaX: event.deltaX * scale,
							deltaY: event.deltaY * scale,
							modifiers: modifiers(event),
						});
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
			</div>
		);
	}
);
