import { DiscoveryController, type DiscoveredConnection } from './discovery/controller';
import type { DiscoveryConfig } from './discovery/types';
import { ADMISSION_HEADER, CONNECT_PATH } from './pairing/protocol';
import { DeviceCredentials } from './device-credentials';
import {
	app,
	BrowserWindow,
	WebContentsView,
	session,
	ipcMain,
	Menu,
	dialog,
	shell,
	powerMonitor,
} from 'electron';
import { invalidateTailnetCache } from './tailnet';
import type { Session, Event, DownloadItem, WebContents } from 'electron';
import path from 'path';
import { randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { LiteProfiles, normalizeRemoteUrl, hostPartition } from './profiles';
import type { LiteProfile } from '../../shared/lite-control';
import { openTunnel } from './tunnel';
import { openTailnetRelay, openLanRelay } from './tailnet-relay';
import { validateHandshake, HostConnectionError } from './handshake';
import { connectionPage } from './ui';
import { parseSshConfig } from '../utils/ssh-config-parser';
import { startLiteControlServer } from './control-server';
import { LiteLastConnections } from './last-connection';
import { resolveLiteDataDirectory } from '../../shared/lite-control';
import type { LiteControlOptions, LiteControlState } from '../../shared/lite-control';

/** Start an isolated attachment runtime without full Maestro backends, keeping remote content sandboxed. */
export async function startLite(): Promise<void> {
	// Separate startup preferences from full-mode data without opening any backend stores.
	const dataFlag = process.argv.indexOf('--lite-user-data');
	const explicitData = dataFlag < 0 ? undefined : process.argv[dataFlag + 1];
	if (dataFlag >= 0 && (!explicitData || explicitData.startsWith('--')))
		throw new Error('--lite-user-data requires a directory.');
	const liteData = resolveLiteDataDirectory(explicitData, app.getPath('userData'));
	app.setName('Maestro Lite');
	mkdirSync(liteData, { recursive: true });
	app.setPath('userData', liteData);
	app.setPath('sessionData', liteData);
	// Trim unused Chromium background subsystems and bound disk cache in thin-client Lite mode.
	app.commandLine.appendSwitch(
		'disable-features',
		'Translate,MediaRouter,AutofillServerCommunication,OptimizationHints,InterestFeedContentSuggestions'
	);
	app.commandLine.appendSwitch('disable-background-networking');
	app.commandLine.appendSwitch('disk-cache-size', String(32 * 1024 * 1024));
	if (!app.requestSingleInstanceLock()) {
		app.quit();
		return;
	}
	await app.whenReady();
	const profiles = new LiteProfiles(app.getPath('userData'));
	const deviceCredentials = new DeviceCredentials(app.getPath('userData'));
	const lastConnections = new LiteLastConnections(app.getPath('userData'));
	let loadError: string | undefined;
	const [profilesResult, lastConnResult] = await Promise.allSettled([
		profiles.load(),
		lastConnections.load(),
	]);
	if (profilesResult.status === 'rejected') {
		loadError = `Cannot load saved profiles: ${String(profilesResult.reason)}`;
	} else if (lastConnResult.status === 'rejected') {
		loadError = `Cannot load last connection: ${String(lastConnResult.reason)}`;
	}
	let aliases: string[] = [];
	const window = new BrowserWindow({
		width: 1280,
		height: 900,
		minWidth: 900,
		minHeight: 650,
		title: 'Maestro Lite',
		webPreferences: {
			preload: path.join(__dirname, 'preload.js'),
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
			webviewTag: false,
			spellcheck: false,
			v8CacheOptions: 'none',
		},
	});
	let view: WebContentsView | undefined;
	let tunnel: { stop(): Promise<void>; resetConnections?(): void } | undefined;
	let tunnelClosing: Promise<void> = Promise.resolve();
	let transportOpening: Promise<void> = Promise.resolve();
	let abort: AbortController | undefined;
	let selected: string | undefined;
	let connectionVersion = 0;
	let picker = true;
	let commandsVisible = false;
	let status = 'Disconnected';
	let error = loadError;
	let poll: NodeJS.Timeout | undefined;
	let pollGeneration = 0;
	let hostName = '';
	let lastPublishedKey = '';
	let recoveryTimer: NodeJS.Timeout | undefined;
	let recoveryResetTimer: NodeJS.Timeout | undefined;
	let recoveryAttempt = 0;
	let recovery: LiteControlState['recovery'];
	let autoRecover = false;
	let directRecovery = false;
	let recoveryInFlight = false;
	let recoveryEpoch = 0;
	let rendererNeedsReload = false;
	let rendererFailures: number[] = [];
	let controlServer: { close(): Promise<void> } | undefined;
	let discovered: DiscoveredConnection | undefined;
	let lastDiscovered:
		| (Pick<DiscoveredConnection, 'profile' | 'peerId'> & { credentialId?: string })
		| undefined;
	let discoveredSession: Session | undefined;
	let activeAdmission: { base: URL; credential: string; active: boolean } | undefined;
	let userDiscoveryConfig: DiscoveryConfig | undefined;
	const onDiscoveryChanged = () => {
		if (
			userDiscoveryConfig?.tailscalePeers &&
			discovery.discovery.currentConfig().tailscalePeers === false
		) {
			userDiscoveryConfig = { ...userDiscoveryConfig, tailscalePeers: false };
		}
		publish();
		// Reactively reconnect the moment a recovering discovered host becomes ready instead of
		// waiting out the remaining backoff timer.
		if (
			autoRecover &&
			selected?.startsWith('discovered-') &&
			discovered?.profile.id !== selected &&
			lastDiscovered &&
			!directRecovery &&
			recoveryTimer
		) {
			const origin = new URL(lastDiscovered.profile.url).origin;
			const ready = discovery
				.snapshot()
				.discovery.candidates.some(
					(candidate) =>
						candidate.id === lastDiscovered!.profile.instanceId &&
						candidate.endpoint === origin &&
						candidate.availability === 'ready'
				);
			if (ready) {
				clearTimeout(recoveryTimer);
				recoveryTimer = undefined;
				void attemptRecovery();
			}
		}
	};
	const discovery = new DiscoveryController(
		onDiscoveryChanged,
		() => profiles.list(),
		(connection) => {
			const previous = lastDiscovered;
			const credentialId = connection.credential.split('.')[0];
			const sameVerifiedHost =
				!!previous &&
				previous?.profile.instanceId === connection.profile.instanceId &&
				previous.profile.url === connection.profile.url &&
				previous.profile.transport === connection.profile.transport &&
				previous.peerId === connection.peerId &&
				(!previous.credentialId || previous.credentialId === credentialId);
			const next = {
				...connection,
				profile: {
					...connection.profile,
					...(previous && sameVerifiedHost
						? { id: previous.profile.id, localPort: previous.profile.localPort }
						: {}),
				},
			};
			discovered = next;
			lastDiscovered = { profile: next.profile, peerId: next.peerId, credentialId };
			if (!sameVerifiedHost || !discoveredSession) {
				discoveredSession =
					next.profile.instanceId && credentialId
						? session.fromPartition(
								hostPartition('discovered:' + credentialId, next.profile.instanceId)
							)
						: session.fromPartition('maestro-lite-discovered-' + randomUUID());
			}
			const automatic = directRecovery;
			void connect(
				next.profile.id,
				undefined,
				automatic && !!view && !rendererNeedsReload,
				automatic
			);
		},
		(reason) => {
			if (reason === 'network-changed' && userDiscoveryConfig?.tailscalePeers) {
				userDiscoveryConfig = { ...userDiscoveryConfig, tailscalePeers: false };
			}
			// A LAN interface change should not tear down an active Tailscale session.
			if (reason === 'network-changed' && discovered?.profile.transport === 'tailscale') {
				return;
			}
			discovered = undefined;
			// Intentional cancellation (switching hosts, cancelling pairing, forgetting) must not
			// immediately spin up background recovery for the previous host.
			if (reason === 'cancelled') return;
			recover(
				reason === 'network-changed'
					? 'Your network changed. Waiting to verify the same host again.'
					: reason === 'pairing-failed'
						? 'Pairing could not finish. Choose the host to try again.'
						: 'The connection closed. Waiting to reconnect.'
			);
		},
		deviceCredentials
	);
	function getState(): LiteControlState {
		return {
			status,
			error,
			selected,
			picker,
			commandsVisible,
			canReturn: !!view,
			recovery,
			profiles: profiles.list(),
			discoveryPairing: discovery.snapshot(),
			aliases,
		};
	}
	const localUrl = `data:text/html;charset=utf-8,${encodeURIComponent(connectionPage)}`;
	function publish(): void {
		if (window.isDestroyed()) return;
		window.webContents.send('lite:state', getState());
		if (view && !view.webContents.isDestroyed()) {
			view.setVisible(!picker);
			const [width, height] = window.getContentSize();
			view.setBounds({ x: 0, y: 72, width, height: Math.max(0, height - 72) });
		}
	}
	app.on('second-instance', () => {
		picker = true;
		commandsVisible = false;
		publish();
		window.show();
		window.focus();
	});
	function removeView(): void {
		if (!view) return;
		window.contentView.removeChildView(view);
		view.webContents.close();
		view = undefined;
	}
	function teardown(preserveView = false): Promise<void> {
		connectionVersion++;
		clearTimeout(recoveryResetTimer);
		// Always revoke active admission header injection before stopping the relay so a kept view
		// can never transmit the device credential to a freed loopback port during recovery.
		if (activeAdmission) activeAdmission.active = false;
		abort?.abort();
		abort = undefined;
		pollGeneration++;
		clearTimeout(poll);
		poll = undefined;
		if (!preserveView) {
			removeView();
		}
		if (tunnel) tunnelClosing = tunnel.stop();
		tunnel = undefined;
		picker = preserveView && view ? false : true;
		commandsVisible = false;
		if (!preserveView) hostName = '';
		publish();
		return Promise.all([tunnelClosing, transportOpening]).then(() => {});
	}
	function disconnect(): Promise<void> {
		autoRecover = false;
		directRecovery = false;
		recoveryEpoch++;
		if (activeAdmission) activeAdmission.active = false;
		clearTimeout(recoveryTimer);
		recoveryTimer = undefined;
		recoveryAttempt = 0;
		recovery = undefined;
		const closing = teardown();
		status = 'Disconnected. Work on the host keeps running.';
		error = undefined;
		publish();
		return Promise.all([closing, lastConnections.disable().catch(() => {})]).then(() => {});
	}
	function fail(message: string): void {
		autoRecover = false;
		directRecovery = false;
		recoveryEpoch++;
		if (activeAdmission) activeAdmission.active = false;
		void lastConnections.disable().catch(() => {});
		clearTimeout(recoveryTimer);
		recoveryTimer = undefined;
		recovery = undefined;
		void teardown();
		status = 'Connection failed';
		error = message;
		publish();
	}
	function recover(cause: unknown, renderer = false): void {
		if (!autoRecover || !selected || window.isDestroyed()) return;
		const message = cause instanceof Error ? cause.message : String(cause);
		if (renderer) {
			rendererNeedsReload = true;
			const now = Date.now();
			rendererFailures = [...rendererFailures.filter((time) => now - time < 60000), now];
			if (rendererFailures.length > 3) {
				fail('The host view crashed repeatedly. Reconnect to try again.');
				return;
			}
		}
		pollGeneration++;
		clearTimeout(poll);
		poll = undefined;
		if (recoveryTimer) return;
		const ceiling = Math.min(15000, 1000 * 2 ** recoveryAttempt);
		const delay = Math.max(500, Math.floor(Math.random() * (ceiling + 1)));
		recoveryAttempt++;
		recovery = { attempt: recoveryAttempt, nextRetryAt: Date.now() + delay };
		status = `Reconnecting · ${hostName || 'selected host'}`;
		error = message;
		publish();
		recoveryTimer = setTimeout(() => {
			recoveryTimer = undefined;
			void attemptRecovery();
		}, delay);
	}
	async function attemptRecovery(): Promise<void> {
		const id = selected;
		const myEpoch = recoveryEpoch;
		const stillActive = () => autoRecover && recoveryEpoch === myEpoch && selected === id;
		if (!stillActive() || !id) return;
		recoveryInFlight = true;
		try {
			if (id.startsWith('discovered-') && discovered?.profile.id !== id) {
				const previous = lastDiscovered;
				if (!previous) {
					fail('Select and pair the discovered private host first.');
					return;
				}
				let snapshot = discovery.snapshot().discovery;
				// Only restart discovery if it stopped or is no longer searching the remembered host's
				// transport; restarting an already-active search clears other available hosts in the UI.
				const needsRestart =
					!snapshot.running ||
					(previous.profile.transport === 'tailscale' && !discovery.isSearchingTailscalePeers()) ||
					(previous.profile.transport === 'lan' && !discovery.isSearchingLan());
				if (needsRestart) {
					await discovery
						.control('discovery-start', {
							lan: previous.profile.transport === 'lan',
							tailscale: previous.profile.transport === 'tailscale',
							tailscalePeers: previous.profile.transport === 'tailscale',
						})
						.catch(() => {});
					if (!stillActive()) return;
					snapshot = discovery.snapshot().discovery;
				}
				const origin = new URL(previous.profile.url).origin;
				const row = snapshot.candidates.find(
					(candidate) =>
						candidate.id === previous.profile.instanceId &&
						candidate.endpoint === origin &&
						candidate.availability === 'ready'
				);
				if (!row) {
					if (stillActive()) recover('Waiting for the same verified host to reappear.');
					return;
				}
				directRecovery = true;
				try {
					await discovery.control('pair-request', {
						key: row.key,
						generation: snapshot.generation,
						name: row.name,
						silent: true,
					});
				} catch (cause) {
					if (!stillActive()) return;
					const message = cause instanceof Error ? cause.message : String(cause);
					if (/identity|pair again|incompatible/i.test(message)) fail(message);
					else recover(cause);
				} finally {
					if (recoveryEpoch === myEpoch) directRecovery = false;
				}
				return;
			}
			const preserveView = !!view && !rendererNeedsReload;
			rendererNeedsReload = false;
			await connect(id, undefined, preserveView, true);
		} finally {
			if (recoveryEpoch === myEpoch) recoveryInFlight = false;
		}
	}
	function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				signal.removeEventListener('abort', onAbort);
				resolve();
			}, ms);
			signal.addEventListener('abort', onAbort, { once: true });
		});
	}
	function makeView(
		browserSession: Session,
		base: URL,
		allowDesktop: boolean,
		authenticatedNavigation?: () => void
	): WebContentsView {
		const remote = new WebContentsView({
			webPreferences: {
				session: browserSession,
				sandbox: true,
				nodeIntegration: false,
				contextIsolation: true,
				webviewTag: false,
				// Keep live WebSocket heartbeat and terminal timers unthrottled while Lite is
				// occluded or minimized so silent freezes are detected promptly.
				backgroundThrottling: false,
			},
		});
		const permitted = (url: string) => {
			try {
				const candidate = new URL(url);
				return (
					candidate.origin === base.origin &&
					(candidate.pathname === base.pathname ||
						candidate.pathname.startsWith(`${base.pathname}/`))
				);
			} catch {
				return false;
			}
		};
		remote.webContents.on('will-navigate', (event, url) => {
			if (!permitted(url)) {
				event.preventDefault();
				return;
			}
			if (!allowDesktop && new URL(url).pathname === `${base.pathname}/desktop`) {
				event.preventDefault();
				authenticatedNavigation?.();
			}
		});
		remote.webContents.on('will-redirect', (event, url) => {
			if (!permitted(url)) event.preventDefault();
			else if (!allowDesktop && new URL(url).pathname === `${base.pathname}/desktop`) {
				event.preventDefault();
				authenticatedNavigation?.();
			}
		});
		remote.webContents.on('will-frame-navigate', (event) => {
			if (
				!event.isMainFrame &&
				!permitted(event.url) &&
				!event.url.startsWith(`blob:${base.origin}/`)
			)
				event.preventDefault();
		});
		remote.webContents.setWindowOpenHandler(({ url }) => {
			try {
				const candidate = new URL(url);
				if (
					candidate.protocol === 'https:' &&
					candidate.origin !== base.origin &&
					!candidate.username &&
					!candidate.password
				)
					void dialog
						.showMessageBox(window, {
							type: 'question',
							message: `Open external link in your browser?`,
							detail: candidate.toString(),
							buttons: ['Cancel', 'Open'],
							defaultId: 0,
							cancelId: 0,
						})
						.then(({ response }) => {
							if (response === 1) void shell.openExternal(candidate.toString());
						});
			} catch {
				/* Invalid links never leave the sandbox. */
			}
			return { action: 'deny' };
		});
		browserSession.setPermissionRequestHandler((_contents, _permission, callback) =>
			callback(false)
		);
		browserSession.setPermissionCheckHandler(() => false);
		let unresponsiveTimer: NodeJS.Timeout | undefined;
		remote.webContents.on('render-process-gone', (_event, details) => {
			if (poll && details.reason !== 'clean-exit')
				recover(new Error(`Host view ended (${details.reason}).`), true);
		});
		remote.webContents.on(
			'did-fail-load',
			(_event, errorCode, description, _validatedURL, isMainFrame) => {
				if (poll && isMainFrame && errorCode !== -3)
					recover(new Error(`Host view failed to load: ${description} (${errorCode}).`), true);
			}
		);
		remote.webContents.on('unresponsive', () => {
			clearTimeout(unresponsiveTimer);
			unresponsiveTimer = setTimeout(() => {
				if (poll) recover(new Error('Host view is not responding.'), true);
			}, 15000);
		});
		remote.webContents.on('responsive', () => clearTimeout(unresponsiveTimer));
		remote.webContents.once('destroyed', () => clearTimeout(unresponsiveTimer));
		const download = (event: Event, item: DownloadItem, contents: WebContents) => {
			if (contents !== remote.webContents) return;
			if (!permitted(item.getURL()) && !item.getURL().startsWith(`blob:${base.origin}/`)) {
				event.preventDefault();
				return;
			}
			item.setSaveDialogOptions({
				title: 'Download from Maestro host',
				defaultPath: item.getFilename(),
			});
		};
		browserSession.on('will-download', download);
		remote.webContents.once('destroyed', () =>
			browserSession.removeListener('will-download', download)
		);
		return remote;
	}
	async function loadView(contents: WebContents, url: string, signal: AbortSignal): Promise<void> {
		const interrupted = Promise.withResolvers<never>();
		const cancel = () => interrupted.reject(new Error('Connection canceled.'));
		const timer = setTimeout(
			() => interrupted.reject(new Error('Host view load timed out.')),
			45000
		);
		signal.addEventListener('abort', cancel, { once: true });
		try {
			if (signal.aborted) cancel();
			await Promise.race([contents.loadURL(url), interrupted.promise]);
		} finally {
			clearTimeout(timer);
			signal.removeEventListener('abort', cancel);
		}
	}
	async function handshake(
		browserSession: Session,
		base: URL,
		signal: AbortSignal,
		healthOnly = false
	): Promise<unknown | undefined> {
		const deadline = Promise.withResolvers<never>();
		const timer = setTimeout(() => deadline.reject(new Error('Host handshake timed out.')), 10000);
		const endpoint = healthOnly
			? `${base}/api/lite/handshake?mode=health`
			: `${base}/api/lite/handshake`;
		let response: Response;
		try {
			response = await Promise.race([
				browserSession.fetch(endpoint, {
					signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
					credentials: 'include',
					redirect: 'error',
					headers: { 'Cache-Control': 'no-store' },
				}),
				deadline.promise,
			]);
		} finally {
			clearTimeout(timer);
		}
		if (response.status === 401) return undefined;
		if (
			response.status === 429 ||
			response.status === 500 ||
			response.status === 502 ||
			response.status === 503 ||
			response.status === 504
		)
			throw new Error('Host handshake temporarily unavailable (HTTP ' + response.status + ').');
		if (!response.ok)
			throw new HostConnectionError(
				base.pathname === CONNECT_PATH
					? `Host refused this device (HTTP ${response.status}). If it was revoked, forget this pairing and request a new code.`
					: `Host handshake failed (HTTP ${response.status}). Verify Remote Control URL/token and host compatibility.`
			);
		if (!response.headers.get('content-type')?.includes('application/json'))
			throw new HostConnectionError(
				base.pathname === CONNECT_PATH
					? 'Host did not return a Lite handshake. Keep full Maestro open and verify the host is reachable.'
					: 'Host did not return a Lite handshake. Verify the URL and host availability.'
			);
		return response.json();
	}
	/** Drain the previous transport, cancel superseded attempts and validate host trust before showing remote content. */
	async function connect(
		id: string,
		initialState?: () => void,
		preserveView = false,
		automatic = false
	): Promise<void> {
		clearTimeout(recoveryTimer);
		autoRecover = true;
		recoveryTimer = undefined;
		if (!automatic) {
			recoveryAttempt = 0;
			rendererFailures = [];
		}
		const retainedView = view;
		let retainView = preserveView && !!retainedView;
		if (!automatic) error = undefined;
		const closing = teardown(retainView);
		const version = connectionVersion;
		await closing;
		if (version !== connectionVersion || window.isDestroyed()) {
			initialState?.();
			return;
		}
		selected = id;
		const controller = new AbortController();
		abort = controller;
		const signal = controller.signal;
		try {
			const selectedDiscovery = discovered?.profile.id === id ? discovered : undefined;
			let profile: LiteProfile;
			try {
				profile = selectedDiscovery?.profile ?? profiles.get(id);
			} catch (cause) {
				throw new HostConnectionError(cause instanceof Error ? cause.message : String(cause));
			}
			const clientId = encodeURIComponent(profile.id);
			status = `${automatic ? 'Reconnecting transport' : 'Opening transport'} · ${profile.name}`;
			publish();
			let base = normalizeRemoteUrl(profile.url, profile.transport);
			const openWithPortFallback = async <R>(
				openFn: (allowFallback: boolean) => Promise<R>
			): Promise<R> => {
				try {
					return await openFn(!retainView);
				} catch (err) {
					if (retainView && (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
						// Loopback port was taken while disconnected; fall back to an ephemeral port
						// and reload the view instead of wedging in an infinite EADDRINUSE loop.
						retainView = false;
						return await openFn(true);
					}
					throw err;
				}
			};
			if (profile.transport === 'tailscale' || profile.transport === 'lan') {
				if (!selectedDiscovery)
					throw new HostConnectionError('Select and pair the discovered private host first.');
				const onRelayDrop = (cause: Error) => {
					if (abort === controller) recover(cause);
				};
				const opening = openWithPortFallback((allowFallback) =>
					profile.transport === 'lan'
						? openLanRelay(
								base,
								selectedDiscovery.credential,
								signal,
								profile.localPort,
								allowFallback,
								onRelayDrop
							)
						: openTailnetRelay(
								base,
								selectedDiscovery.credential,
								signal,
								selectedDiscovery.peerId!,
								profile.localPort,
								allowFallback,
								onRelayDrop
							)
				);
				transportOpening = opening.then(
					() => {},
					() => {}
				);
				const result = await opening;
				if (signal.aborted) {
					await result.tunnel.stop();
					return;
				}
				tunnel = result.tunnel;
				base = result.url;
			} else if (profile.transport === 'ssh') {
				const opening = openWithPortFallback((allowFallback) =>
					openTunnel(
						profile.ssh!,
						base,
						signal,
						(cause) => {
							if (abort === controller) {
								controller.abort();
								recover(cause);
							}
						},
						profile.localPort,
						allowFallback
					)
				);
				transportOpening = opening.then(
					() => {},
					() => {}
				);
				const result = await opening;
				if (signal.aborted) {
					await result.tunnel.stop();
					return;
				}
				tunnel = result.tunnel;
				base = result.url;
			}
			status = `Validating host · ${profile.name}`;
			publish();
			const authentication = selectedDiscovery
				? discoveredSession!
				: session.fromPartition('maestro-lite-auth-' + randomUUID());
			if (profile.transport === 'tailscale' || profile.transport === 'lan')
				await authentication.setProxy({ mode: 'direct' });
			status = `Checking authorization · ${profile.name}`;
			publish();
			if (selectedDiscovery) {
				const admission = { base, credential: selectedDiscovery.credential, active: true };
				activeAdmission = admission;
				authentication.webRequest.onBeforeSendHeaders((details, callback) => {
					const url = new URL(details.url);
					const sameOrigin =
						url.host === admission.base.host &&
						(url.protocol === admission.base.protocol ||
							url.protocol === (admission.base.protocol === 'https:' ? 'wss:' : 'ws:'));
					const inside =
						url.pathname === admission.base.pathname ||
						url.pathname.startsWith(admission.base.pathname + '/');
					const headers = { ...details.requestHeaders };
					for (const key of Object.keys(headers))
						if (key.toLowerCase() === ADMISSION_HEADER) delete headers[key];
					if (sameOrigin && inside) {
						if (
							signal.aborted ||
							!admission.active ||
							discovered?.credential !== admission.credential
						) {
							callback({ cancel: true });
							return;
						}
						headers[ADMISSION_HEADER] = admission.credential;
					}
					callback({ requestHeaders: headers });
				});
			}
			status = `Reading host state · ${profile.name}`;
			publish();
			let raw: unknown;
			let confirmedOnce = false;
			try {
				raw = await handshake(authentication, base, signal);
			} catch (cause) {
				if (
					selectedDiscovery &&
					!signal.aborted &&
					cause instanceof HostConnectionError &&
					!cause.retryable &&
					/HTTP 403/.test(cause.message)
				) {
					// Confirm before permanently disabling auto-recovery: a host waking from a >60s freeze
					// or refreshing its Tailscale peer list can briefly return 403 before stabilizing.
					confirmedOnce = true;
					invalidateTailnetCache();
					await sleepAbortable(1500, signal);
					if (signal.aborted) return;
					raw = await handshake(authentication, base, signal);
				} else {
					throw cause;
				}
			}
			if (raw === undefined && selectedDiscovery && !confirmedOnce && !signal.aborted) {
				invalidateTailnetCache();
				await sleepAbortable(1500, signal);
				if (signal.aborted) return;
				raw = await handshake(authentication, base, signal);
			}
			if (raw === undefined) {
				if (selectedDiscovery)
					throw new HostConnectionError(
						'Device authorization was revoked. Forget this pairing, select the host and pair again.'
					);
				status = `Sign in to ${profile.name} below`;
				picker = false;
				publish();
				let checking = false;
				const login = Promise.withResolvers<unknown>();
				const check = async () => {
					if (checking || signal.aborted) return;
					checking = true;
					try {
						const response = await handshake(authentication, base, signal);
						if (response !== undefined) login.resolve(response);
					} catch (cause) {
						login.reject(cause);
					} finally {
						checking = false;
					}
				};
				removeView();
				view = makeView(authentication, base, false, () => void check());
				window.contentView.addChildView(view);
				publish();
				view.webContents.on('did-finish-load', () => void check());
				const next = `${base.pathname}/desktop?lite=1&liteClientId=${clientId}`;
				const timer = setInterval(() => void check(), 1500);
				const canceled = () => login.reject(new Error('Connection canceled.'));
				signal.addEventListener('abort', canceled, { once: true });
				if (signal.aborted) canceled();
				try {
					const loaded = loadView(
						view.webContents,
						`${base}/login?next=${encodeURIComponent(next)}`,
						signal
					).then(() => initialState?.());
					const [, authenticated] = await Promise.all([loaded, login.promise]);
					raw = authenticated;
				} finally {
					clearInterval(timer);
					signal.removeEventListener('abort', canceled);
				}
			}
			if (signal.aborted) return;
			const host = validateHandshake(raw, profile, !!selectedDiscovery);
			const localPort = ['ssh', 'tailscale', 'lan'].includes(profile.transport)
				? Number(base.port)
				: undefined;
			if (
				!selectedDiscovery &&
				(profile.instanceId !== host.instanceId || profile.localPort !== localPort)
			) {
				profile = { ...profile, instanceId: host.instanceId, localPort };
				await profiles.save(profile);
			}
			if (signal.aborted) return;
			if (selectedDiscovery && profile.localPort !== localPort) {
				profile = { ...profile, localPort };
				discovered = { ...selectedDiscovery, profile };
				void lastConnections.remember(profile, signal, selectedDiscovery.peerId).catch(() => {});
			}
			if (selectedDiscovery)
				lastDiscovered = {
					profile,
					peerId: selectedDiscovery.peerId,
					credentialId: selectedDiscovery.credential.split('.')[0],
				};
			if (
				!id.startsWith('discovered-') ||
				profile.transport === 'lan' ||
				profile.transport === 'tailscale'
			)
				await lastConnections.remember(profile, signal, selectedDiscovery?.peerId).catch(() => {});
			if (signal.aborted) return;
			const isolated = selectedDiscovery
				? authentication
				: session.fromPartition(hostPartition(profile.id, host.instanceId));
			// Never restore authentication into an endpoint before identity validation, even on port reuse.
			for (const cookie of isolated === authentication
				? []
				: await authentication.cookies.get({
						url: `${base}/api/lite/handshake`,
					})) {
				await isolated.cookies.set({
					url: `${base}/api/lite/handshake`,
					name: cookie.name,
					value: cookie.value,
					path: cookie.path,
					secure: cookie.secure,
					httpOnly: cookie.httpOnly,
					sameSite: cookie.sameSite,
					...(cookie.session ? {} : { expirationDate: cookie.expirationDate }),
				});
			}
			if (isolated !== authentication)
				validateHandshake(await handshake(isolated, base, signal), profile, !!selectedDiscovery);
			// Native Lite is online-only: migrate PWA workers without clearing host cookies or drafts.
			await isolated.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
			if (signal.aborted) return;
			const sameViewOrigin = (candidateView: WebContentsView): boolean => {
				try {
					const currentUrl = candidateView.webContents.getURL();
					return !!currentUrl && new URL(currentUrl).origin === base.origin;
				} catch {
					return false;
				}
			};
			const reuseView =
				retainView &&
				!!view &&
				retainedView === view &&
				view.webContents.session === isolated &&
				(profile.transport === 'ssh' || profile.transport === 'https' || !!selectedDiscovery) &&
				!view.webContents.isDestroyed() &&
				sameViewOrigin(view);
			if (!reuseView) {
				removeView();
				view = makeView(isolated, base, true);
				window.contentView.addChildView(view);
			}
			hostName =
				host.hostName === profile.name ? host.hostName : `${host.hostName} (${profile.name})`;
			picker = false;
			status = `Opening Maestro on ${hostName}`;
			error = undefined;
			recovery = undefined;
			rendererNeedsReload = false;
			recoveryResetTimer = setTimeout(() => {
				recoveryAttempt = 0;
				rendererFailures = [];
			}, 30000);
			lastPublishedKey = '';
			publish();
			if (!reuseView) {
				await loadView(
					view!.webContents,
					`${base}/desktop?lite=1&liteClientId=${clientId}`,
					signal
				);
			} else {
				// Immediately wake a backed-off BridgeClient inside the preserved view instead of
				// waiting up to 30s for its stale exponential reconnect timer to fire.
				void view!.webContents
					.executeJavaScript('window.dispatchEvent(new Event("online"))')
					.catch(() => {});
			}
			// Stop background mDNS/Tailscale peer discovery once connected with the picker closed
			// so Lite does not burn idle CPU or keep SynSent probe sockets open. Discovery restarts
			// automatically when the picker opens or recovery needs to rediscover the host.
			if (!picker && discovery.snapshot().discovery.running) {
				discovery.discovery.stop();
			}
			initialState?.();
			const myPollGen = ++pollGeneration;
			let lastHealthCheckAt = performance.now();
			let disconnectedSince: number | undefined;
			let probedDisconnect = false;
			let consecutiveHealthFailures = 0;
			const evalBridgeState = (contents: WebContents): Promise<string> => {
				const timer = Promise.withResolvers<never>();
				const handle = setTimeout(
					() => timer.reject(new Error('Host view bridge check timed out.')),
					5000
				);
				return Promise.race([
					contents.executeJavaScript(
						'window.__MAESTRO_BRIDGE_STATE__ || "connecting"'
					) as Promise<string>,
					timer.promise,
				]).finally(() => clearTimeout(handle));
			};
			const confirmRevocation = async (): Promise<boolean> => {
				if (!selectedDiscovery) return true;
				invalidateTailnetCache();
				await sleepAbortable(1500, signal);
				if (signal.aborted || myPollGen !== pollGeneration) return false;
				try {
					const retry = await handshake(isolated, base, signal, false);
					if (retry === undefined) return true;
					validateHandshake(retry, profile, true);
					consecutiveHealthFailures = 0;
					return false;
				} catch (retryCause) {
					if (retryCause instanceof HostConnectionError && !retryCause.retryable) return true;
					// Transient network/5xx error during confirmation: do not permanently kill auto-reconnect.
					throw retryCause;
				}
			};
			const scheduleNextPoll = (delayMs: number) => {
				if (signal.aborted || myPollGen !== pollGeneration) return;
				clearTimeout(poll);
				poll = setTimeout(() => {
					void runPoll();
				}, delayMs);
			};
			const runPoll = async (): Promise<void> => {
				if (signal.aborted || myPollGen !== pollGeneration || !view) return;
				const current = view;
				let nextDelayMs = 1000;
				try {
					const now = performance.now();
					if (now - lastHealthCheckAt >= 20000) {
						lastHealthCheckAt = now;
						try {
							const response = await handshake(isolated, base, signal, true);
							if (signal.aborted || myPollGen !== pollGeneration) return;
							if (response === undefined) {
								if (await confirmRevocation()) {
									throw new HostConnectionError(
										'Host login expired or was revoked. Reconnect and authenticate again.'
									);
								}
							} else {
								validateHandshake(response, profile, !!selectedDiscovery);
								consecutiveHealthFailures = 0;
							}
						} catch (cause) {
							if (signal.aborted || myPollGen !== pollGeneration) return;
							if (cause instanceof HostConnectionError && !cause.retryable) {
								if (selectedDiscovery && /HTTP 403/.test(cause.message)) {
									try {
										if (await confirmRevocation()) throw cause;
									} catch (confirmCause) {
										if (signal.aborted || myPollGen !== pollGeneration) return;
										if (confirmCause === cause) throw cause;
										if (confirmCause instanceof HostConnectionError && !confirmCause.retryable) {
											throw confirmCause;
										}
										consecutiveHealthFailures++;
										if (consecutiveHealthFailures >= 3) {
											recover(confirmCause);
											return;
										}
									}
								} else {
									throw cause;
								}
							} else {
								consecutiveHealthFailures++;
								// After sustained transport/relay failures, trigger transport recovery instead of
								// leaving a wedged relay silently returning 502 forever.
								if (consecutiveHealthFailures >= 3) {
									recover(cause);
									return;
								}
							}
						}
					}
					if (signal.aborted || myPollGen !== pollGeneration) return;
					const bridge = String(await evalBridgeState(current.webContents));
					if (!signal.aborted && myPollGen === pollGeneration) {
						if (bridge === 'connected') {
							// Back off IPC polling to 3s while healthy to save CPU and renderer wakeups.
							nextDelayMs = 3000;
							disconnectedSince = undefined;
							probedDisconnect = false;
						} else if (bridge === 'disconnected') {
							disconnectedSince ??= performance.now();
							const elapsed = performance.now() - disconnectedSince;
							if (elapsed >= 3000 && !probedDisconnect) {
								probedDisconnect = true;
								// Probe handshake first so genuine revocation fails promptly without tearing down
								// a disabled view prematurely before in-flight diagnostics finish.
								try {
									const check = await handshake(isolated, base, signal, true);
									if (signal.aborted || myPollGen !== pollGeneration) return;
									if (check === undefined && (await confirmRevocation())) {
										throw new HostConnectionError(
											'Host login expired or was revoked. Reconnect and authenticate again.'
										);
									}
								} catch (cause) {
									if (signal.aborted || myPollGen !== pollGeneration) return;
									if (cause instanceof HostConnectionError && !cause.retryable) {
										if (selectedDiscovery && /HTTP 403/.test(cause.message)) {
											if (await confirmRevocation()) throw cause;
										} else {
											throw cause;
										}
									}
								}
							} else if (elapsed >= 5000) {
								disconnectedSince = undefined;
								probedDisconnect = false;
								recover(new Error('Host bridge disconnected. Reconnecting…'), true);
								return;
							}
						} else {
							disconnectedSince = undefined;
							probedDisconnect = false;
						}
						if (signal.aborted || myPollGen !== pollGeneration) return;
						const nextStatus = `${bridge} · ${hostName}`;
						const nextKey = `${nextStatus}|`;
						if (nextKey !== lastPublishedKey || error !== undefined) {
							status = nextStatus;
							error = undefined;
							lastPublishedKey = nextKey;
							publish();
						}
					}
				} catch (cause) {
					if (!signal.aborted && myPollGen === pollGeneration) {
						if (cause instanceof HostConnectionError && !cause.retryable) {
							fail(cause.message);
							return;
						} else if (cause instanceof HostConnectionError) {
							recover(cause);
							return;
						} else {
							const nextStatus = `Reconnecting · ${hostName}. Check your last message before sending it again.`;
							const nextError = String(cause);
							const nextKey = `${nextStatus}|${nextError}`;
							if (nextKey !== lastPublishedKey) {
								status = nextStatus;
								error = nextError;
								lastPublishedKey = nextKey;
								publish();
							}
						}
					}
				}
				scheduleNextPoll(nextDelayMs);
			};
			scheduleNextPoll(1000);
		} catch (cause) {
			if (!signal.aborted) {
				if (cause instanceof HostConnectionError && !cause.retryable) fail(cause.message);
				else recover(cause);
			}
		} finally {
			initialState?.();
		}
	}
	async function cancelBackgroundRecovery(resetSelection: boolean): Promise<void> {
		const wasDirectRecovery = directRecovery;
		autoRecover = false;
		directRecovery = false;
		recoveryInFlight = false;
		recoveryEpoch++;
		clearTimeout(recoveryTimer);
		recoveryTimer = undefined;
		recoveryAttempt = 0;
		recovery = undefined;
		if (resetSelection) {
			connectionVersion++;
			abort?.abort();
			abort = undefined;
			selected = undefined;
			hostName = '';
		}
		if (status.startsWith('Reconnecting')) status = 'Not connected';
		if (error === 'Waiting for the same verified host to reappear.') error = undefined;
		if (wasDirectRecovery) {
			await discovery.control('pair-cancel', undefined).catch(() => {});
		}
		publish();
	}
	async function control(
		name: string,
		payload?: unknown,
		options: LiteControlOptions = {}
	): Promise<{ state: LiteControlState; profile?: LiteProfile }> {
		const cli = options.source === 'cli';
		if (cli && ['remove', 'trust', 'close'].includes(name) && !options.confirmed)
			throw new Error(`${name} requires explicit confirmation.`);
		switch (name) {
			case 'discovery-start': {
				// Ignore the renderer's initial all-false boot call while main-process startup
				// auto-reconnect is actively searching for the last verified host.
				const cfg = payload as {
					lan?: boolean;
					tailscale?: boolean;
					tailscalePeers?: boolean;
				} | null;
				const isRendererBootCall =
					!!cfg && cfg.lan === false && cfg.tailscale === false && cfg.tailscalePeers === false;
				if (
					autoRecover &&
					selected?.startsWith('discovered-') &&
					isRendererBootCall &&
					discovery.snapshot().discovery.running
				) {
					return { state: getState() };
				}
				if (autoRecover && !view && !isRendererBootCall) {
					await cancelBackgroundRecovery(true);
				}
				await discovery.control(name, payload);
				if (!isRendererBootCall) {
					userDiscoveryConfig = discovery.discovery.currentConfig();
				}
				return { state: getState() };
			}
			case 'discovery-import':
			case 'discovery-stop':
			case 'discovery-status':
			case 'network-changed':
			case 'pair-request':
			case 'pair-submit':
			case 'pair-read':
			case 'pair-cancel':
			case 'pair-forget': {
				const isManualPairRequest =
					name === 'pair-request' && !(payload as { silent?: boolean } | null)?.silent;
				if (
					(isManualPairRequest &&
						autoRecover &&
						(!view || !!recoveryTimer || directRecovery || recoveryInFlight)) ||
					((name === 'discovery-stop' || name === 'discovery-import') && autoRecover && !view)
				) {
					await cancelBackgroundRecovery(!view);
				}
				let forgetOrigin: string | undefined;
				if (name === 'pair-forget') {
					const explicitOrigin =
						payload &&
						typeof payload === 'object' &&
						typeof (payload as { origin?: unknown }).origin === 'string'
							? (payload as { origin: string }).origin
							: undefined;
					const lastDiscoveredOrigin = lastDiscovered
						? new URL(lastDiscovered.profile.url).origin
						: undefined;
					forgetOrigin = explicitOrigin ?? discovery.selectedOrigin() ?? lastDiscoveredOrigin;
					const partitionsToClear = forgetOrigin
						? await deviceCredentials.partitionKeysForOrigin(forgetOrigin).catch(() => [])
						: [];
					const isDiscoveredSelected = !!selected?.startsWith('discovered-');
					const activeDiscoveredOrigin = isDiscoveredSelected ? lastDiscoveredOrigin : undefined;
					const forgettingActive =
						isDiscoveredSelected &&
						(!activeDiscoveredOrigin || !forgetOrigin || forgetOrigin === activeDiscoveredOrigin);
					if (forgettingActive) {
						autoRecover = false;
						if (activeAdmission) activeAdmission.active = false;
						clearTimeout(recoveryTimer);
						recoveryTimer = undefined;
						await teardown();
						await lastConnections.disable().catch(() => {});
					}
					if (!lastDiscoveredOrigin || !forgetOrigin || forgetOrigin === lastDiscoveredOrigin) {
						if (discoveredSession) {
							await discoveredSession.clearStorageData().catch(() => {});
							await discoveredSession.clearCache().catch(() => {});
						}
						lastDiscovered = undefined;
						discovered = undefined;
						discoveredSession = undefined;
					}
					for (const { instanceId, credentialId } of partitionsToClear) {
						const partSession = session.fromPartition(
							hostPartition('discovered:' + credentialId, instanceId)
						);
						await partSession.clearStorageData().catch(() => {});
						await partSession.clearCache().catch(() => {});
					}
				}
				await discovery.control(
					name,
					name === 'pair-forget' && forgetOrigin ? { origin: forgetOrigin } : payload
				);
				if (name === 'discovery-stop') {
					userDiscoveryConfig = undefined;
				}
				return { state: getState() };
			}
			case 'discover':
				picker = true;
				commandsVisible = false;
				if (!discovery.snapshot().discovery.running && userDiscoveryConfig) {
					void discovery.control('discovery-start', userDiscoveryConfig).catch(() => {});
				}
				publish();
				window.webContents.send('lite:discover');
				return { state: getState() };
			case 'status':
			case 'list':
				return { state: getState() };
			case 'read':
				return { state: getState(), profile: profiles.get(String(payload)) };
			case 'ready':
				publish();
				break;
			case 'connections':
				picker = true;
				commandsVisible = false;
				if (!discovery.snapshot().discovery.running && userDiscoveryConfig) {
					void discovery.control('discovery-start', userDiscoveryConfig).catch(() => {});
				}
				publish();
				window.webContents.focus();
				break;
			case 'commands':
				picker = true;
				commandsVisible = true;
				publish();
				window.webContents.focus();
				window.webContents.send('lite:commands');
				break;
			case 'dismiss':
				commandsVisible = false;
				if (view) {
					picker = false;
					if (discovery.snapshot().discovery.running) {
						discovery.discovery.stop();
					}
					publish();
					view.webContents.focus();
					break;
				}
				picker = true;
				publish();
				break;
			case 'close':
				commandsVisible = false;
				if (cli) {
					if (!options.afterResponse)
						throw new Error('CLI close requires an acknowledged control response.');
					options.afterResponse(() => window.close());
				} else window.close();
				return { state: { ...getState(), closing: true } };
			case 'disconnect':
				await discovery.control('pair-cancel', undefined);
				await disconnect();
				break;
			case 'connect':
			case 'reconnect': {
				const id = name === 'connect' ? String(payload) : selected;
				if (discovered && id !== discovered.profile.id)
					await discovery.control('pair-cancel', undefined);
				if (!id) {
					if (cli) throw new Error('Select a host before reconnecting.');
					picker = true;
					publish();
					break;
				}
				if (name === 'reconnect' && id.startsWith('discovered-') && discovered?.profile.id !== id) {
					autoRecover = true;
					clearTimeout(recoveryTimer);
					recoveryTimer = undefined;
					await attemptRecovery();
				} else if (cli) {
					const initial = Promise.withResolvers<void>();
					void connect(id, initial.resolve);
					await initial.promise;
					if (error) throw new Error(error);
				} else await connect(id);
				break;
			}
			case 'save': {
				const profile = payload as LiteProfile;
				const previous = profiles.list().find((entry) => entry.id === profile.id);
				if (selected === profile.id) await disconnect();
				await profiles.save({
					...profile,
					instanceId: previous?.instanceId,
					localPort: previous?.localPort,
				});
				publish();
				return { state: getState(), profile: profiles.get(profile.id) };
			}
			case 'remove': {
				const id = String(payload);
				profiles.get(id);
				const response = cli
					? 1
					: (
							await dialog.showMessageBox(window, {
								message: 'Delete saved host connection?',
								detail: 'This removes only local connection preferences, not host work.',
								buttons: ['Cancel', 'Delete'],
								cancelId: 0,
								defaultId: 0,
							})
						).response;
				if (response === 1) {
					if (selected === id) await disconnect();
					await profiles.remove(id);
					publish();
				}
				break;
			}
			case 'trust': {
				const profile = { ...profiles.get(String(payload)) };
				const response = cli
					? 1
					: (
							await dialog.showMessageBox(window, {
								type: 'warning',
								message: 'Forget previously validated host identity?',
								detail:
									'Verify the changed host out of band first. Its previous cookies, drafts, and storage will not transfer to another identity.',
								buttons: ['Cancel', 'Forget identity'],
								cancelId: 0,
								defaultId: 0,
							})
						).response;
				if (response === 1) {
					await disconnect();
					delete profile.instanceId;
					await profiles.save(profile);
					publish();
				}
				break;
			}
			default:
				throw new Error('Unknown Lite control action.');
		}
		return { state: getState() };
	}
	function shortcuts(event: Electron.Event, input: Electron.Input): void {
		if (input.type !== 'keyDown') return;
		if ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'd') {
			event.preventDefault();
			void control('discover');
		}
		if ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'l') {
			event.preventDefault();
			void control('connections');
		}
		if ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'r') {
			event.preventDefault();
			void control('reconnect');
		}
		if ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'p') {
			event.preventDefault();
			void control('commands');
		}
	}
	ipcMain.handle('lite:connection-update', async (event, action: string) => {
		if (
			event.sender !== window.webContents ||
			event.senderFrame !== window.webContents.mainFrame ||
			event.sender.getURL() !== localUrl
		)
			throw new Error('Updates require the trusted local connection window.');
		if (action === 'install') {
			const answer = await dialog.showMessageBox(window, {
				type: 'warning',
				buttons: ['Cancel', 'Restart and install'],
				defaultId: 0,
				cancelId: 0,
				message: 'Restart this Lite client to install?',
				detail: 'This disconnects Lite. Work on the remote host is not stopped or updated.',
			});
			if (answer.response !== 1)
				return {
					status: 'downloaded',
					message: 'Restart cancelled. Your update remains downloaded.',
				};
			await disconnect();
			discovery.close();
			await controlServer?.close();
			controlServer = undefined;
		}
		const { connectionUpdateAction } = await import('../auto-updater');
		return connectionUpdateAction(action);
	});
	ipcMain.handle('lite:control', (event, name: string, payload: unknown) => {
		if (
			event.sender !== window.webContents ||
			event.senderFrame !== window.webContents.mainFrame ||
			event.sender.getURL() !== localUrl
		)
			throw new Error('Lite controls are available only to the trusted local connection window.');
		return control(name, payload);
	});
	window.webContents.on('will-navigate', (event) => event.preventDefault());
	window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
	window.webContents.on('before-input-event', (event, input) => shortcuts(event, input));
	window.on('resize', publish);
	const onSystemResume = () => {
		invalidateTailnetCache();
		tunnel?.resetConnections?.();
		recoveryAttempt = 0;
		if (view && !view.webContents.isDestroyed()) {
			void view.webContents
				.executeJavaScript('window.dispatchEvent(new Event("online"))')
				.catch(() => {});
		}
		if (autoRecover && recoveryTimer) {
			clearTimeout(recoveryTimer);
			recoveryTimer = undefined;
			void attemptRecovery();
		}
	};
	powerMonitor?.on?.('resume', onSystemResume);
	window.on('closed', () => {
		autoRecover = false;
		if (activeAdmission) activeAdmission.active = false;
		powerMonitor?.removeListener?.('resume', onSystemResume);
		clearTimeout(recoveryTimer);
		clearTimeout(recoveryResetTimer);
		discovery.close();
		abort?.abort();
		clearTimeout(poll);
		void tunnel?.stop();
		view?.webContents.close();
		ipcMain.removeHandler('lite:control');
		ipcMain.removeHandler('lite:connection-update');
		app.quit();
	});
	let stoppingControl: Promise<void> | undefined;
	let quitReady = false;
	app.on('before-quit', (event) => {
		if (quitReady) return;
		if (stoppingControl) {
			event.preventDefault();
			return;
		}
		autoRecover = false;
		if (activeAdmission) activeAdmission.active = false;
		powerMonitor?.removeListener?.('resume', onSystemResume);
		clearTimeout(recoveryTimer);
		clearTimeout(recoveryResetTimer);
		discovery.close();
		abort?.abort();
		const stoppingTunnel = tunnel?.stop().catch(() => {});
		tunnel = undefined;
		if (controlServer || stoppingTunnel) {
			event.preventDefault();
			const serverToClose = controlServer;
			controlServer = undefined;
			stoppingControl = Promise.all([stoppingTunnel, serverToClose?.close().catch(() => {})])
				.then(() => {})
				.finally(() => {
					quitReady = true;
					app.quit();
				});
		}
	});
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
			{
				label: 'Connection',
				submenu: [
					{
						label: 'Discover hosts',
						accelerator: 'CmdOrCtrl+Shift+D',
						click: () => void control('discover'),
					},
					{
						label: 'Connections',
						accelerator: 'CmdOrCtrl+Shift+L',
						click: () => void control('connections'),
					},
					{
						label: 'Connection Commands',
						accelerator: 'CmdOrCtrl+Shift+P',
						click: () => void control('commands'),
					},
					{
						label: 'Reconnect',
						accelerator: 'CmdOrCtrl+Shift+R',
						click: () => void control('reconnect'),
					},
					{ label: 'Disconnect', click: () => void control('disconnect') },
					{ label: 'Close Lite', accelerator: 'CmdOrCtrl+W', click: () => void control('close') },
				],
			},
			{ role: 'editMenu' },
			{ role: 'viewMenu' },
		])
	);
	const startingControlServer = startLiteControlServer(app.getPath('userData'), control).then(
		(server) => {
			if (window.isDestroyed()) {
				void server.close().catch(() => {});
				return undefined;
			}
			controlServer = server;
			return server;
		}
	);
	try {
		await Promise.all([startingControlServer, window.loadURL(localUrl)]);
	} catch (startupError) {
		await startingControlServer.then((server) => server?.close().catch(() => {})).catch(() => {});
		controlServer = undefined;
		throw startupError;
	}
	if (window.isDestroyed()) {
		void controlServer?.close().catch(() => {});
		controlServer = undefined;
		return;
	}
	// Defer synchronous ~/.ssh/config read until after first paint so slow disk/AV never delays startup.
	setImmediate(() => {
		if (window.isDestroyed()) return;
		try {
			const loadedAliases = parseSshConfig().hosts.map((host) => host.host);
			if (loadedAliases.length > 0) {
				aliases = loadedAliases;
				publish();
			}
		} catch {
			/* Optional SSH config aliases are best-effort. */
		}
	});
	const restore = lastConnections.get();
	if (restore?.enabled) {
		const { profile, peerId } = restore;
		if (profile.transport === 'lan' || profile.transport === 'tailscale') {
			selected = profile.id;
			lastDiscovered = { profile, ...(peerId ? { peerId } : {}) };
			autoRecover = true;
			hostName = profile.name;
			await discovery.control('discovery-start', {
				lan: profile.transport === 'lan',
				tailscale: profile.transport === 'tailscale',
				tailscalePeers: profile.transport === 'tailscale',
			});
			// Schedule recovery after a brief probe window so async mDNS/Tailscale probes can land
			// (onDiscoveryChanged also triggers immediately the instant the host becomes ready).
			recoveryTimer = setTimeout(() => {
				recoveryTimer = undefined;
				void attemptRecovery();
			}, 750);
		} else if (profiles.list().some((candidate) => candidate.id === profile.id)) {
			await connect(profile.id, undefined, false, true);
		}
	}
}
