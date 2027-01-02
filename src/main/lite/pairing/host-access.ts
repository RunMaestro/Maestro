import { app, clipboard, shell, dialog, type BrowserWindow } from 'electron';
import {
	REMOTE_ACCESS_VISIBILITY_CHANNEL,
	type CloudflareAccessState,
	type RemoteAccessAction,
	type RemoteAccessInvitation,
	type RemoteAccessPayload,
	type RemoteAccessState,
} from '../../../shared/remoteDesktopAccess';
import { FEDERATION_DEVICE_CONSENT_TIMEOUT_MS } from '../../../shared/federationCommands';
import { PairedDevices, type PairedDevice } from './paired-devices';
import { PairingHost } from './host';
import { DirectTailnetHost, type TailnetListener } from './direct-tailnet';
import { DirectLanHost } from './direct-lan';
import { lanIPv4 } from '../lan';
import { MdnsAdvertiser } from '../discovery/advertiser';
import { availableLanInterfaces } from '../discovery/interfaces';
import { issueInvitation, parseInvitation } from '../discovery/invitation';
import { httpsOrigin } from '../discovery/types';
import { tailscaleApplication, tailscaleInstallUrl } from '../discovery/tailscale-command';
import { GRANT_TTL } from './protocol';
import { getAgentLinkService } from '../../federation/agent-links';
import { logger } from '../../utils/logger';

const CLOUDFLARED_INSTALL_URL =
	'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

/** How long a question to the owner stays open. Shorter than the CLI waits for its answer. */
const OWNER_CONSENT_MS = FEDERATION_DEVICE_CONSENT_TIMEOUT_MS - 10_000;

export interface HostTunnelStatus {
	installed: boolean;
	running: boolean;
	url?: string;
	error?: string;
}

export interface HostPairingOptions {
	name: string;
	appVersion: string;
	endpoints: () => string[];
	/** Existing all-interface listener port; undefined when the backend is loopback-only. */
	backendPort?: () => number | undefined;
	listenTailnet?: TailnetListener;
	listenLan?: TailnetListener;
	/** Preferred direct-access port (defaults to 56036 in prod, 56037 in dev). */
	preferredDirectPort?: number;
	parent?: () => BrowserWindow | null;
	/** Inspect local cloudflared installation and tunnel state (refresh clears cached install check). */
	tunnelStatus?: (refresh?: boolean) => Promise<HostTunnelStatus>;
	/** Start the managed Cloudflare quick tunnel against this host server and return its HTTPS origin. */
	startTunnel?: () => Promise<string>;
}
/**
 * Host-only access, consent and codes for Remote Desktop Access.
 *
 * It owns the listeners and the pairing requests. The controls are a modal in
 * the desktop window, which reaches this only through the desktop-only
 * `remoteAccess:*` IPC. A window that has them open is a "viewer": temporary
 * HTTPS access lasts only while one is there to watch it.
 */
export class HostAccess {
	private currentHost?: PairingHost;
	/** Windows with the controls open, and how to stop following each. */
	private viewers = new Map<BrowserWindow, () => void>();
	private direct?: DirectTailnetHost;
	private lan?: DirectLanHost;
	private devices = new PairedDevices(app.getPath('userData'));
	private advertiser = new MdnsAdvertiser();
	private advertising = false;
	private expiry?: NodeJS.Timeout;
	private expiresAt?: number;
	private revision = 0;
	private busy = false;
	private error?: string;
	private origin?: string;
	private knownOrigin = false;
	private cloudflareMode = false;
	private cloudflareTunnel: Omit<
		CloudflareAccessState,
		'enabled' | 'ready' | 'origin' | 'message'
	> & { url?: string } = {
		checking: false,
		starting: false,
		installed: false,
		running: false,
	};
	private tunnelRefreshPending?: Promise<void>;
	private endpoints?: () => string[];
	private invitation?: RemoteAccessInvitation;
	private updateStatus?: { status: string; message: string };
	private parent?: BrowserWindow;
	private context?: { instanceId: string; options: HostPairingOptions };
	private focusRequestId?: string;
	private requestQueue: Array<{ host: PairingHost; id: string }> = [];
	private prompting = false;
	private askingOwner = false;
	private activePrompt?: { host: PairingHost; id: string; abort: AbortController };
	private readonly incomingRequest = (host: PairingHost, id: string): void => {
		if (this.activePrompt?.host === host && this.activePrompt.id === id) return;
		if (!this.requestQueue.some((entry) => entry.host === host && entry.id === id))
			this.requestQueue.push({ host, id });
		void this.showNextRequest();
	};
	private async showNextRequest(): Promise<void> {
		if (this.prompting) return;
		this.prompting = true;
		try {
			while (this.requestQueue.length) {
				const { host, id } = this.requestQueue.shift()!;
				const context = this.context;
				const parent = context?.options.parent?.() ?? this.parent;
				const current = () =>
					this.host === host
						? host
								.localRequests()
								.find((row) => row.requestId === id && row.state === 'awaiting-host')
						: undefined;
				const request = current();
				if (!context || !parent || parent.isDestroyed() || !request) continue;
				const abort = new AbortController();
				this.activePrompt = { host, id, abort };
				const watch = setInterval(() => {
					if (!current() || parent.isDestroyed()) abort.abort();
				}, 250);
				const expires = setTimeout(
					() => abort.abort(),
					Math.max(0, request.expiresAt - Date.now())
				);
				try {
					if (parent.isMinimized()) parent.restore();
					parent.show();
					parent.focus();
					const isFederation = request.purpose === 'federation';
					const answer = await dialog.showMessageBox(parent, {
						type: 'question',
						title: isFederation ? 'Federation station pairing request' : 'Pairing request',
						message: isFederation
							? request.clientName + ' wants to link this computer as a Federation station'
							: request.clientName + ' wants to connect to this computer',
						detail: isFederation
							? "If you started this on that computer to link this machine as a Federation station, choose Show code and type the code there. You'll approve Federation station access in a separate step.\n\nThe name comes from the other computer. If you didn't start this, choose Decline."
							: "If you started this on that device, choose Show code and type the code there. You'll approve access in a separate step.\n\nThe name comes from the device itself. If you didn't start this, choose Decline.",
						buttons: ['Decline', 'Show code'],
						defaultId: 0,
						cancelId: 0,
						noLink: true,
						signal: abort.signal,
					});
					if (abort.signal.aborted || !current()) continue;
					if (answer.response !== 1) {
						await host.revoke(id);
						continue;
					}
					host.approvePin(id);
					this.focusRequestId = id;
					parent.webContents.send(REMOTE_ACCESS_VISIBILITY_CHANNEL, true);
				} catch (error) {
					this.error =
						error instanceof Error
							? error.message
							: 'Pairing prompt could not be shown. Review requests on the host.';
				} finally {
					clearInterval(watch);
					clearTimeout(expires);
					this.activePrompt = undefined;
				}
			}
		} finally {
			this.prompting = false;
		}
	}

	/** Restore paired devices and consented direct transports without opening the controls. */
	async initialize(instanceId: string, options: HostPairingOptions): Promise<void> {
		this.context = { instanceId, options };
		await this.devices.load();
		this.endpoints = options.endpoints;
		this.direct ??= new DirectTailnetHost(
			app.getPath('userData'),
			this.devices,
			instanceId,
			options.name,
			() => options.backendPort?.(),
			options.listenTailnet,
			this.incomingRequest,
			options.preferredDirectPort
		);
		await this.direct.initialize();
		this.lan ??= new DirectLanHost(
			app.getPath('userData'),
			this.devices,
			instanceId,
			options.name,
			options.listenLan,
			this.incomingRequest,
			() => !this.direct?.state.enabled && !this.currentHost,
			options.preferredDirectPort
		);
		await this.lan.initialize();
	}
	/** The computers paired with this one for Federation, for a caller with no window. */
	async federationDevices(): Promise<PairedDevice[]> {
		if (!this.context)
			throw new Error("Maestro's server is still starting. Try again in a moment.");
		await this.devices.load();
		return this.devices
			.list(this.context.instanceId)
			.filter((device) => device.purpose === 'federation');
	}
	/**
	 * Change a device's network access for a caller with no window (`maestro-cli`). Turning it off
	 * just happens. Turning it on waits for a person at this computer: a paired computer runs
	 * agents here, and an agent can run this command, so the command alone would let the device
	 * approve itself.
	 */
	async setNetworkAccessFromCommand(id: string, allowed: boolean): Promise<PairedDevice> {
		const device = (await this.federationDevices()).find((entry) => entry.id === id);
		if (!device) throw new Error('No such paired Federation device.');
		if (allowed && device.networkAccess !== true)
			await this.askOwner({
				title: 'Network access request',
				message: `Allow ${device.name} to open web pages through this computer's network?`,
				detail:
					"A command on this computer asked for this. Browser tabs on that computer will reach what this computer can reach, including servers that only this computer can reach. If you didn't start this, choose Keep off.",
			});
		return this.applyNetworkAccess(id, allowed);
	}
	private async applyNetworkAccess(id: string, allowed: boolean): Promise<PairedDevice> {
		const device = await this.devices.setNetworkAccess(id, allowed);
		logger.info(`Network access turned ${allowed ? 'on' : 'off'}`, 'PairedTcp', {
			device: device.name,
		});
		return device;
	}
	/** A paired Federation computer as its permissions stand now, for a check on a live frame. */
	federationDevice(id: string): PairedDevice | undefined {
		if (!this.context) return undefined;
		return this.devices
			.list(this.context.instanceId)
			.find((device) => device.id === id && device.purpose === 'federation');
	}
	/** Store this computer's side of an agent link. `AgentLinkService.setAllowed()` is the switch. */
	async setAgentLink(id: string, allowed: boolean): Promise<void> {
		await this.devices.setAgentLink(id, allowed);
	}
	/** Ask the person at this computer to allow what a command asked for. Throws unless they do. */
	async askOwner(question: { title: string; message: string; detail: string }): Promise<void> {
		if (this.askingOwner)
			throw new Error('Another request is already open on this computer. Answer that one first.');
		const parent = this.context?.options.parent?.() ?? this.parent;
		if (!parent || parent.isDestroyed())
			throw new Error('Maestro needs an open window on this computer to ask its owner.');
		this.askingOwner = true;
		const abort = new AbortController();
		const expires = setTimeout(() => abort.abort(), OWNER_CONSENT_MS);
		try {
			const answer = await dialog.showMessageBox(parent, {
				type: 'question',
				...question,
				buttons: ['Keep off', 'Allow'],
				defaultId: 0,
				cancelId: 0,
				noLink: true,
				signal: abort.signal,
			});
			if (abort.signal.aborted) throw new Error('Nobody answered on this computer. It stays off.');
			if (answer.response !== 1)
				throw new Error('The owner of this computer chose to keep it off.');
		} finally {
			clearTimeout(expires);
			this.askingOwner = false;
		}
	}
	/** True when user-consented direct Tailscale/LAN access is enabled and momentarily refreshing (e.g. after sleep). */
	isTemporarilyUnavailable(): boolean {
		if (this.direct?.isTemporarilyUnavailable()) return true;
		if (this.lan?.isTemporarilyUnavailable()) return true;
		return false;
	}
	/** Record snapshot freshness before host sleep. */
	onSystemSuspend(): void {
		this.direct?.onSystemSuspend();
	}
	/** Refresh direct Tailscale/LAN transports immediately after system wake from sleep. */
	onSystemResume(): void {
		this.direct?.onSystemResume();
		this.lan?.onSystemResume();
	}
	/** Resolve the enabled transport and revoke HTTPS/Cloudflare access when its managed origin stops or changes. */
	get host(): PairingHost | undefined {
		if (this.direct?.state.enabled) return this.direct.host;
		if (this.lan?.state.enabled) return this.lan.host;
		if (this.expiresAt && this.expiresAt <= Date.now()) this.stopTemporary();
		if (
			this.knownOrigin &&
			this.origin &&
			!this.endpoints?.().map(httpsOrigin).includes(this.origin)
		) {
			const wasCloudflare = this.cloudflareMode;
			this.stop();
			this.error = wasCloudflare
				? 'The Cloudflare tunnel stopped or changed URL. Start it again before sharing.'
				: 'The published HTTPS endpoint changed. Review it before sharing again.';
		}
		return this.currentHost;
	}
	/**
	 * Whether the remote desktop paths exist for this request: Remote Desktop Access is on, and
	 * the request came in over the connection type the user picked. During a short transport
	 * outage nothing can be checked, so the routes answer with their own "try again".
	 */
	servesConnection(
		authority: string | undefined,
		address?: string,
		localAddress?: string
	): boolean {
		return (
			!!this.host?.servesConnection(authority, address, localAddress) ||
			this.isTemporarilyUnavailable()
		);
	}
	private stopTemporary(): void {
		this.revision++;
		clearTimeout(this.expiry);
		this.expiresAt = undefined;
		this.currentHost?.dispose();
		this.currentHost = undefined;
		this.origin = undefined;
		this.invitation = undefined;
		this.knownOrigin = false;
		this.cloudflareMode = false;
		this.advertiser.stop();
		this.advertising = false;
	}
	stop(): void {
		this.stopTemporary();
	}
	private async buildInvitation(
		instanceId: string,
		name: string,
		origin: string
	): Promise<RemoteAccessInvitation> {
		const text = issueInvitation({ id: instanceId, name, endpoint: origin });
		const { default: QRCode } = await import('qrcode');
		const qr = await QRCode.toDataURL(text, {
			errorCorrectionLevel: 'M',
			margin: 2,
			width: 320,
		});
		return { text, qr, expiresAt: parseInvitation(text).expiresAt };
	}
	private async refreshTunnel(refreshInstall = false): Promise<void> {
		if (this.tunnelRefreshPending && !refreshInstall) return this.tunnelRefreshPending;
		const options = this.context?.options;
		if (!options) return;
		const endpoints = options.endpoints().map(httpsOrigin);
		if (!options.tunnelStatus) {
			this.cloudflareTunnel = {
				checking: false,
				starting: this.cloudflareTunnel.starting,
				installed: endpoints.length > 0,
				running: endpoints.length > 0,
				url: endpoints[0],
				error: undefined,
			};
			return;
		}
		this.cloudflareTunnel.checking = true;
		const operation = (async () => {
			try {
				const status = await options.tunnelStatus!(refreshInstall);
				const liveEndpoints = options.endpoints().map(httpsOrigin);
				const url = status.url ? httpsOrigin(status.url) : liveEndpoints[0];
				const running = (status.running && !!url) || liveEndpoints.length > 0;
				this.cloudflareTunnel = {
					checking: false,
					starting: this.cloudflareTunnel.starting,
					installed: status.installed || running,
					running,
					url,
					error: status.error,
				};
			} catch (error) {
				this.cloudflareTunnel = {
					...this.cloudflareTunnel,
					checking: false,
					error:
						error instanceof Error ? error.message : 'Could not check Cloudflare tunnel status.',
				};
			}
		})();
		this.tunnelRefreshPending = operation;
		try {
			await operation;
		} finally {
			if (this.tunnelRefreshPending === operation) this.tunnelRefreshPending = undefined;
		}
	}
	/** Attach a desktop window's controls and read the state they start from. */
	async open(
		viewer: BrowserWindow,
		instanceId: string,
		options: HostPairingOptions
	): Promise<RemoteAccessState> {
		this.parent = viewer;
		this.follow(viewer);
		await this.initialize(instanceId, options);
		void this.direct?.refresh();
		void this.refreshTunnel(false);
		return this.act(viewer, 'state');
	}
	/** Detach a window's controls. Temporary HTTPS access ends with the last one. */
	closeControls(viewer: BrowserWindow): void {
		const unfollow = this.viewers.get(viewer);
		if (!unfollow) return;
		this.viewers.delete(viewer);
		unfollow();
		if (this.viewers.size === 0 && !this.cloudflareMode) this.stopTemporary();
	}
	/** A window that closes, reloads or crashes takes its modal with it, and never says so itself. */
	private follow(viewer: BrowserWindow): void {
		if (this.viewers.has(viewer)) return;
		const { webContents } = viewer;
		const gone = () => this.closeControls(viewer);
		viewer.on('closed', gone);
		webContents.on('did-navigate', gone);
		webContents.on('render-process-gone', gone);
		this.viewers.set(viewer, () => {
			if (viewer.isDestroyed()) return;
			viewer.off('closed', gone);
			webContents.off('did-navigate', gone);
			webContents.off('render-process-gone', gone);
		});
	}
	/** Run one action for a window that has the controls open, and return the state after it. */
	async act(
		viewer: BrowserWindow,
		action: RemoteAccessAction,
		payload: RemoteAccessPayload = {}
	): Promise<RemoteAccessState> {
		if (!this.viewers.has(viewer) || !this.context || !this.direct || !this.lan)
			throw new Error('Remote Desktop Access is not open in this window.');
		const { instanceId, options } = this.context;
		if (this.expiresAt && this.expiresAt <= Date.now()) this.stopTemporary();
		if (this.invitation && this.invitation.expiresAt <= Date.now()) this.invitation = undefined;
		const endpoints = options.endpoints().map(httpsOrigin);
		if (action !== 'state') this.error = undefined;
		if (action === 'inspect') {
			await Promise.all([this.direct.refresh(), this.lan.refresh(), this.refreshTunnel(true)]);
		} else if (action === 'start-tunnel') {
			if (!options.startTunnel) throw new Error('Cloudflare tunnel control is not available.');
			if (this.cloudflareTunnel.starting) throw new Error('Cloudflare tunnel is already starting.');
			this.cloudflareTunnel.starting = true;
			this.cloudflareTunnel.error = undefined;
			try {
				await options.startTunnel();
				await this.refreshTunnel(false);
			} catch (error) {
				this.cloudflareTunnel.error =
					error instanceof Error ? error.message : 'Could not start Cloudflare tunnel.';
				throw error;
			} finally {
				this.cloudflareTunnel.starting = false;
			}
		} else if (action === 'open-cloudflared-install') {
			await shell.openExternal(CLOUDFLARED_INSTALL_URL);
		} else if (action === 'enable-cloudflare') {
			if (this.direct.state.enabled)
				throw new Error(
					'Disable direct Tailscale access before enabling Cloudflare Tunnel access.'
				);
			if (this.lan.state.enabled)
				throw new Error('Disable direct LAN access before enabling Cloudflare Tunnel access.');
			if (this.currentHost && !this.cloudflareMode)
				throw new Error('Disable HTTPS access before enabling Cloudflare Tunnel access.');
			if (this.busy) throw new Error('An access operation is already in progress.');
			if (payload.consent !== true) throw new Error('Explicit host consent is required.');
			const origin = endpoints[0];
			if (!origin) throw new Error('Start the Cloudflare tunnel before turning on access.');
			this.busy = true;
			this.stopTemporary();
			const revision = this.revision;
			try {
				const host = await PairingHost.create(
					payload.name ?? options.name,
					instanceId,
					[origin],
					Date.now,
					true,
					this.devices
				);
				const invitation = await this.buildInvitation(
					instanceId,
					payload.name ?? options.name,
					origin
				);
				if (revision !== this.revision || !this.viewers.has(viewer)) {
					host.dispose();
					throw new Error('Pairing cancelled');
				}
				if (!options.endpoints().map(httpsOrigin).includes(origin)) {
					host.dispose();
					throw new Error('The Cloudflare tunnel stopped before access could be enabled.');
				}
				host.onRequest((id) => this.incomingRequest(host, id));
				this.currentHost = host;
				this.origin = origin;
				this.knownOrigin = true;
				this.cloudflareMode = true;
				this.invitation = invitation;
				// Cloudflare mode stays active while the managed tunnel keeps running on the
				// same origin (or until disabled); invitation expiry stays tracked separately.
				this.expiresAt = undefined;
			} finally {
				this.busy = false;
			}
		} else if (action === 'disable-cloudflare') {
			if (this.cloudflareMode) this.stopTemporary();
		} else if (action === 'enable-direct') {
			if (this.lan.state.enabled)
				throw new Error('Disable direct LAN access before enabling Tailscale access.');
			if (this.currentHost)
				throw new Error(
					this.cloudflareMode
						? 'Disable Cloudflare Tunnel access before enabling Tailscale access.'
						: 'Disable HTTPS access before enabling Tailscale access.'
				);
			if (this.busy) throw new Error('An access operation is already in progress.');
			if (payload.consent !== true) throw new Error('Explicit host consent is required.');
			this.busy = true;
			try {
				this.stopTemporary();
				await this.direct.enable(true);
			} finally {
				this.busy = false;
			}
		} else if (action === 'disable-direct') {
			await this.direct.disable();
		} else if (action === 'enable-lan') {
			if (this.direct.state.enabled)
				throw new Error('Disable direct Tailscale access before enabling LAN access.');
			if (this.currentHost)
				throw new Error(
					this.cloudflareMode
						? 'Disable Cloudflare Tunnel access before enabling LAN access.'
						: 'Disable HTTPS access before enabling LAN access.'
				);
			if (this.busy) throw new Error('An access operation is already in progress.');
			if (payload.consent !== true) throw new Error('Explicit host consent is required.');
			this.busy = true;
			try {
				await this.lan.enable(true, payload.interfaceAddress ?? '');
			} finally {
				this.busy = false;
			}
		} else if (action === 'disable-lan') {
			await this.lan.disable();
		} else if (action === 'open-tailscale') {
			const application = tailscaleApplication();
			if (application) {
				const error = await shell.openPath(application);
				if (error) throw new Error('Tailscale could not be opened.');
			} else await shell.openExternal(tailscaleInstallUrl());
		} else if (action === 'enable') {
			if (this.lan.state.enabled)
				throw new Error('Disable direct LAN access before choosing a different connection.');
			if (this.direct.state.enabled)
				throw new Error('Disable direct Tailscale access before choosing a different connection.');
			if (this.cloudflareMode)
				throw new Error('Disable Cloudflare Tunnel access before choosing a different connection.');
			if (this.busy) throw new Error('Pairing setup in progress');
			if (payload.consent !== true) throw new Error('Explicit host consent required');
			const origin = httpsOrigin(payload.endpoint);
			if (!payload.advanced && !endpoints.includes(origin))
				throw new Error('Choose a detected HTTPS endpoint or explicitly provide one in Advanced.');
			const selected = payload.lan
				? availableLanInterfaces().find((i) => i.address === payload.interfaceAddress)
				: undefined;
			if (payload.lan && !selected) throw new Error('Choose an eligible LAN interface');
			this.busy = true;
			this.stopTemporary();
			const revision = this.revision;
			try {
				const host = await PairingHost.create(
					payload.name ?? options.name,
					instanceId,
					[origin],
					Date.now,
					false,
					this.devices
				);
				if (revision !== this.revision || !this.viewers.has(viewer)) {
					host.dispose();
					throw new Error('Pairing cancelled');
				}
				host.onRequest((id) => this.incomingRequest(host, id));
				this.currentHost = host;
				this.origin = origin;
				this.knownOrigin = endpoints.includes(origin);
				if (selected) {
					this.advertising = true;
					this.advertiser.start(
						selected.address,
						instanceId,
						payload.name ?? options.name,
						origin,
						(message) => {
							if (this.currentHost === host) {
								this.advertising = false;
								this.error = message;
							}
						}
					);
				}
				this.expiresAt = Date.now() + GRANT_TTL;
				this.expiry = setTimeout(() => this.stopTemporary(), GRANT_TTL);
			} finally {
				this.busy = false;
			}
		} else if (action === 'invite') {
			if (!this.currentHost || !this.origin) throw new Error('Enable the HTTPS connection first.');
			const revision = this.revision;
			const invitation = await this.buildInvitation(
				instanceId,
				payload.name ?? options.name,
				this.origin
			);
			if (revision !== this.revision || !this.viewers.has(viewer))
				throw new Error('Pairing cancelled');
			this.invitation = invitation;
		} else if (action === 'copy-invitation') {
			if (!this.currentHost || !this.invitation)
				throw new Error('Create a current invitation first');
			clipboard.writeText(this.invitation.text);
		} else if (action === 'approve') this.host?.approvePin(payload.id ?? '');
		else if (action === 'confirm') this.host?.confirm(payload.id ?? '');
		else if (action === 'revoke') await this.host?.revoke(payload.id ?? '');
		else if (action === 'revoke-device') await this.devices.revoke(payload.id ?? '');
		else if (action === 'set-network-access') {
			if (typeof payload.allowed !== 'boolean') throw new Error('Say whether to allow it or not.');
			await this.applyNetworkAccess(payload.id ?? '', payload.allowed);
		} else if (action === 'set-agent-link') {
			if (typeof payload.allowed !== 'boolean') throw new Error('Say whether to allow it or not.');
			const links = getAgentLinkService();
			if (!links) throw new Error('Agent links are not ready yet. Try again in a moment.');
			await links.setAllowed(payload.id ?? '', payload.allowed, true);
		} else if (action === 'stop') this.stopTemporary();
		else if (['update-check', 'update-download', 'update-install'].includes(action)) {
			const { connectionUpdateAction } = await import('../../auto-updater');
			this.updateStatus = await connectionUpdateAction(action.slice(7));
		} else if (action !== 'state') throw new Error('Unknown host pairing action');
		const interfaces = availableLanInterfaces();
		const activeHost = this.host;
		const currentEndpoints = options.endpoints().map(httpsOrigin);
		const liveTunnelUrl = currentEndpoints[0];
		const cloudflareReady = this.cloudflareMode && !!activeHost;
		const cloudflare: CloudflareAccessState = {
			enabled: this.cloudflareMode,
			ready: cloudflareReady,
			checking: this.cloudflareTunnel.checking,
			starting: this.cloudflareTunnel.starting,
			installed: this.cloudflareTunnel.installed || !!liveTunnelUrl,
			running: !!liveTunnelUrl,
			origin: liveTunnelUrl ?? (this.cloudflareMode ? this.origin : undefined),
			error: this.cloudflareTunnel.error,
			message: cloudflareReady
				? 'Cloudflare Tunnel access is on. Closing this dialog keeps access on while the tunnel runs.'
				: liveTunnelUrl
					? `Cloudflare tunnel is running (${new URL(liveTunnelUrl).host}). Turn on access to create an invitation for Maestro Lite.`
					: this.cloudflareTunnel.starting
						? 'Starting Cloudflare tunnel...'
						: this.cloudflareTunnel.installed || !options.tunnelStatus
							? 'Start the Cloudflare tunnel to connect Maestro Lite over HTTPS from anywhere.'
							: 'Install cloudflared to create an HTTPS Cloudflare tunnel for Maestro Lite.',
		};
		return {
			enabled: !!activeHost,
			direct: this.direct.state,
			lan: this.lan.state,
			cloudflare,
			advertising: this.advertising || this.lan.advertising,
			requests: activeHost?.localRequests() ?? [],
			devices: this.devices.list(instanceId),
			agentLinks: (await getAgentLinkService()?.list()) ?? [],
			focusRequestId: this.focusRequestId,
			error: this.error,
			invitation: this.invitation,
			interfaces,
			lanInterfaces: interfaces.filter((entry) => lanIPv4(entry.address)),
			endpoints: currentEndpoints,
			name: options.name,
			expiresAt: this.expiresAt,
			updateStatus: this.updateStatus,
		};
	}
	/** Cancel pending prompts and release both direct transport listeners when the host shuts down. */
	async close(): Promise<void> {
		this.activePrompt?.abort.abort();
		this.requestQueue = [];
		this.context = undefined;
		this.parent = undefined;
		this.stopTemporary();
		for (const [viewer, unfollow] of this.viewers) {
			unfollow();
			if (!viewer.isDestroyed()) viewer.webContents.send(REMOTE_ACCESS_VISIBILITY_CHANNEL, false);
		}
		this.viewers.clear();
		await this.direct?.close();
		this.direct = undefined;
		await this.lan?.close();
		this.lan = undefined;
	}
}
