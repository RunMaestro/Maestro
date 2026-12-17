import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Network, RefreshCw, ShieldCheck, Trash2, Wifi } from 'lucide-react';
import type {
	Candidate,
	DiscoveryPairingState,
	DiscoverySource,
} from '../../shared/lite-discovery';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useSshRemotes } from '../hooks/remote/useSshRemotes';
import { useStationPeers } from '../hooks/federation/useStationSidebar';
import { openConfirmModal, selectModalOpen, useModalStore } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { useSettingsStore } from '../stores/settingsStore';
import { isWebDesktop } from '../utils/runtimeContext';
import { isImeComposing } from '../utils/ime';
import {
	linkFederationStationAsync,
	refreshFederationStationLinks,
	unlinkFederationStationAsync,
	useFederationStationStore,
} from '../services/federationStations';
import { Modal, ModalFooter } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { ThemedSelect } from './shared/ThemedSelect';

export interface PairedStationConfig {
	stationId: string;
	displayName: string;
	instanceId: string;
	transport: {
		kind: 'tailscale' | 'lan' | 'cloudflare';
		origin: string;
		tailscaleNodeId?: string;
	};
	enabled: boolean;
	createdAt: number;
}

interface PairingFederationBridge {
	listPairedStations?: () => Promise<PairedStationConfig[]>;
	removePairedStation?: (stationId: string) => Promise<boolean>;
	pairStatus?: () => Promise<DiscoveryPairingState>;
	pairStart?: (config: { tailscale?: boolean; lan?: boolean }) => Promise<DiscoveryPairingState>;
	pairStop?: () => Promise<void>;
	pairImport?: (invitation: string) => Promise<DiscoveryPairingState>;
	pairRequest?: (payload: {
		key: string;
		generation: number;
		name: string;
		silent?: boolean;
	}) => Promise<DiscoveryPairingState>;
	pairSubmit?: (pin: string) => Promise<DiscoveryPairingState>;
	pairCancel?: () => Promise<DiscoveryPairingState>;
	onPairState?: (handler: (state: DiscoveryPairingState) => void) => () => void;
}

type ModalTab = 'link' | 'pair';

interface LinkStationModalHostProps {
	theme: Theme;
}

interface LinkStationModalProps extends LinkStationModalHostProps {
	close: () => void;
}

const ACTIVE_PAIRING_PHASES = new Set([
	'requesting',
	'awaiting-host',
	'pin-issued',
	'awaiting-confirmation',
	'finishing',
]);

function getPairingBridge(): PairingFederationBridge | undefined {
	if (typeof window === 'undefined') return undefined;
	return window.maestro?.federation as PairingFederationBridge | undefined;
}

function transportBadgeLabel(kind: 'tailscale' | 'lan' | 'cloudflare' | 'ssh' | undefined): string {
	switch (kind) {
		case 'tailscale':
			return 'Tailscale';
		case 'lan':
			return 'LAN';
		case 'cloudflare':
			return 'Temporary';
		default:
			return 'SSH';
	}
}

function candidateSourceBadge(source: DiscoverySource): string {
	return transportBadgeLabel(source);
}

function isCandidatePairable(candidate: Candidate): boolean {
	return (
		candidate.availability === 'ready' ||
		candidate.availability === 'unmeasured' ||
		candidate.availability === 'auth-required'
	);
}

function availabilityLabel(availability: Candidate['availability']): string {
	switch (availability) {
		case 'ready':
			return 'Ready';
		case 'peer-offline':
			return 'Offline';
		case 'unreachable':
			return 'Unreachable';
		case 'incompatible':
			return 'Incompatible';
		case 'pairing-disabled':
			return 'Pairing disabled';
		case 'auth-required':
			return 'Auth required';
		default:
			return 'Checking';
	}
}

export function LinkStationModalHost({ theme }: LinkStationModalHostProps) {
	const open = useModalStore(selectModalOpen('linkStation'));
	const closeModal = useModalStore((s) => s.closeModal);
	if (!open) return null;
	return <LinkStationModal theme={theme} close={() => closeModal('linkStation')} />;
}

function LinkStationModal({ theme, close }: LinkStationModalProps) {
	const webDesktop = isWebDesktop();
	const links = useFederationStationStore((s) => s.links);
	const hosting = useSettingsStore((s) => s.federationHostedAgents === true);
	const setFederationHostedAgents = useSettingsStore((s) => s.setFederationHostedAgents);
	const peers = useStationPeers();
	const mirrorPeersById = usePeerMirrorStore((s) => s.peers);
	const { configs } = useSshRemotes();

	const [activeTab, setActiveTab] = useState<ModalTab>('link');
	const [remoteId, setRemoteId] = useState('');
	const [pairedStations, setPairedStations] = useState<PairedStationConfig[]>([]);
	const [removingStationId, setRemovingStationId] = useState<string | null>(null);
	const [enablingHosting, setEnablingHosting] = useState(false);
	const [linkingStation, setLinkingStation] = useState(false);

	// Pairing state (desktop-only)
	const [pairState, setPairState] = useState<DiscoveryPairingState | null>(null);
	const [includeLan, setIncludeLan] = useState(false);
	const [inviteCode, setInviteCode] = useState('');
	const [inviteError, setInviteError] = useState<string | null>(null);
	const [importingInvite, setImportingInvite] = useState(false);
	const [pairingHostName, setPairingHostName] = useState('');
	const [pinInput, setPinInput] = useState('');
	const [submittingPin, setSubmittingPin] = useState(false);
	const [pairActionError, setPairActionError] = useState<string | null>(null);
	const [refreshingDiscovery, setRefreshingDiscovery] = useState(false);
	const completedPairRef = useRef(false);
	const ownedAttemptRef = useRef(false);
	const pairingPhaseRef = useRef<string>('idle');
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const linkedIds = new Set(links.filter((link) => link.linked).map((link) => link.remoteId));
	const reachable = hosting
		? peers.filter((peer) => peer.connection === 'connected' && !linkedIds.has(peer.remoteId))
		: [];
	const canLink = reachable.some((peer) => peer.remoteId === remoteId);

	const loadPairedStations = useCallback(async () => {
		if (webDesktop) return;
		const api = getPairingBridge();
		if (!api?.listPairedStations) return;
		try {
			const stations = await api.listPairedStations();
			if (Array.isArray(stations)) {
				setPairedStations(stations);
			}
		} catch {
			// Leave list empty if unavailable.
		}
	}, [webDesktop]);

	useEffect(() => {
		void loadPairedStations();
	}, [loadPairedStations]);

	// Discovery lifecycle while the "Pair a Maestro" tab is active on desktop.
	useEffect(() => {
		if (webDesktop || activeTab !== 'pair') return;
		const api = getPairingBridge();
		if (!api) return;

		let disposed = false;
		completedPairRef.current = false;
		setPairActionError(null);

		const offState = api.onPairState?.((nextState) => {
			if (!disposed) setPairState(nextState);
		});

		const startDiscovery = async () => {
			setRefreshingDiscovery(true);
			try {
				const initial = await api.pairStart?.({ tailscale: true, lan: includeLan });
				if (!disposed && initial) setPairState(initial);
			} catch (error) {
				if (!disposed) {
					setPairActionError(
						error instanceof Error ? error.message : 'Could not start station discovery.'
					);
				}
			} finally {
				if (!disposed) setRefreshingDiscovery(false);
			}
		};

		void startDiscovery();

		return () => {
			disposed = true;
			offState?.();
			void api.pairStop?.().catch(() => {});
		};
	}, [webDesktop, activeTab, includeLan]);

	// Cancel an unfinished pairing attempt owned by this modal if the user leaves
	// the Pair tab or closes the modal (never canceling a completed pairing, an
	// uncancellable finishing save, or another caller's attempt on the shared
	// pairing session).
	useEffect(() => {
		if (webDesktop || activeTab !== 'pair') return;
		const api = getPairingBridge();
		return () => {
			if (
				ownedAttemptRef.current &&
				!completedPairRef.current &&
				pairingPhaseRef.current !== 'finishing'
			) {
				ownedAttemptRef.current = false;
				void api?.pairCancel?.().catch(() => {});
			}
		};
	}, [webDesktop, activeTab]);

	// Handle completed pairing transitions.
	const pairingPhase = pairState?.pairing?.phase ?? 'idle';
	pairingPhaseRef.current = pairingPhase;
	useEffect(() => {
		if (webDesktop || activeTab !== 'pair') return;
		if (pairingPhase === 'cancelled' || pairingPhase === 'idle') {
			ownedAttemptRef.current = false;
			return;
		}
		if (pairingPhase !== 'connected') return;
		if (completedPairRef.current) return;
		completedPairRef.current = true;
		ownedAttemptRef.current = false;
		const pairedName = pairState?.pairing?.metadata?.name || pairingHostName || 'Station';
		notifyToast({
			color: 'green',
			title: 'Paired and linked!',
			message: `${pairedName} is now connected.`,
		});
		void loadPairedStations();
		void refreshFederationStationLinks();
		close();
	}, [
		webDesktop,
		activeTab,
		pairingPhase,
		pairState?.pairing?.metadata?.name,
		pairingHostName,
		loadPairedStations,
		close,
	]);

	const handleEnableHostedAgents = async () => {
		if (enablingHosting) return;
		setEnablingHosting(true);
		try {
			await setFederationHostedAgents(true);
		} catch (error) {
			notifyToast({
				color: 'red',
				title: 'Could not enable Hosted Agents',
				message: error instanceof Error ? error.message : 'Please try again in Settings.',
			});
		} finally {
			setEnablingHosting(false);
		}
	};

	const handleRemovePairedStation = async (station: PairedStationConfig) => {
		const api = getPairingBridge();
		if (!api?.removePairedStation || removingStationId) return;
		setRemovingStationId(station.stationId);
		try {
			const removed = await api.removePairedStation(station.stationId);
			if (!removed) {
				notifyToast({
					color: 'red',
					title: 'Could not remove paired station',
					message: `Unable to remove "${station.displayName}".`,
				});
			}
		} catch (error) {
			notifyToast({
				color: 'red',
				title: 'Could not remove paired station',
				message: error instanceof Error ? error.message : 'Please try again.',
			});
		} finally {
			await loadPairedStations();
			if (mountedRef.current) {
				setRemovingStationId(null);
			}
		}
	};

	const handleRefreshDiscovery = async () => {
		const api = getPairingBridge();
		if (!api?.pairStart || refreshingDiscovery) return;
		setRefreshingDiscovery(true);
		setPairActionError(null);
		try {
			const next = await api.pairStart({ tailscale: true, lan: includeLan });
			if (next) setPairState(next);
		} catch (error) {
			setPairActionError(error instanceof Error ? error.message : 'Could not refresh discovery.');
		} finally {
			setRefreshingDiscovery(false);
		}
	};

	const handleRequestPair = async (candidate: Candidate) => {
		const api = getPairingBridge();
		if (!api?.pairRequest) return;
		setPairActionError(null);
		setPinInput('');
		setPairingHostName(candidate.name);
		completedPairRef.current = false;
		ownedAttemptRef.current = true;
		try {
			const next = await api.pairRequest({
				key: candidate.key,
				generation: pairState?.discovery?.generation ?? 0,
				name: candidate.name,
			});
			if (next) {
				setPairState(next);
				if (
					next.pairing.phase === 'connected' ||
					next.pairing.phase === 'paired' ||
					next.pairing.phase === 'cancelled' ||
					next.pairing.phase === 'idle'
				) {
					ownedAttemptRef.current = false;
				}
			}
		} catch (error) {
			ownedAttemptRef.current = false;
			setPairActionError(
				error instanceof Error ? error.message : 'Could not send pairing request.'
			);
		}
	};

	const handleSubmitPin = async () => {
		const api = getPairingBridge();
		const cleaned = pinInput.trim();
		if (!api?.pairSubmit || !/^\d{6}$/.test(cleaned) || submittingPin) return;
		setSubmittingPin(true);
		setPairActionError(null);
		try {
			const next = await api.pairSubmit(cleaned);
			if (next) setPairState(next);
		} catch (error) {
			setPairActionError(error instanceof Error ? error.message : 'Invalid or expired PIN.');
		} finally {
			setSubmittingPin(false);
		}
	};

	const handleCancelPair = async () => {
		if (pairingPhaseRef.current === 'finishing') return;
		const api = getPairingBridge();
		ownedAttemptRef.current = false;
		setPinInput('');
		setPairActionError(null);
		if (!api?.pairCancel) return;
		try {
			const next = await api.pairCancel();
			if (next) setPairState(next);
		} catch {
			// Ignore cancel errors.
		}
	};

	const handleImportInvite = async () => {
		const api = getPairingBridge();
		const trimmed = inviteCode.trim();
		if (!api?.pairImport || !trimmed || importingInvite) return;
		setImportingInvite(true);
		setInviteError(null);
		try {
			const next = await api.pairImport(trimmed);
			if (next) setPairState(next);
			setInviteCode('');
		} catch (error) {
			setInviteError(error instanceof Error ? error.message : 'Could not import invitation code.');
		} finally {
			setImportingInvite(false);
		}
	};

	const isInPairingFlow = ACTIVE_PAIRING_PHASES.has(pairingPhase);
	const visibleCandidates = (pairState?.discovery?.candidates ?? []).filter(
		(candidate) => !(candidate.requiresManifest && candidate.availability === 'unmeasured')
	);
	const tailscaleSource = pairState?.discovery?.sources?.tailscale;
	const lanSource = pairState?.discovery?.sources?.lan;
	const pairingError = pairActionError || pairState?.pairing?.error;

	const renderLinkHostTab = () => (
		<div className="space-y-4">
			{reachable.length ? (
				<ThemedSelect
					id="link-station-remote"
					theme={theme}
					aria-label="Federation host"
					value={canLink ? remoteId : ''}
					onChange={setRemoteId}
					options={[
						{ value: '', label: 'Choose a host' },
						...reachable.map((peer) => {
							const fullPeer = mirrorPeersById[peer.peerId];
							const host = configs.find((config) => config.id === peer.remoteId)?.host;
							const transportLabel =
								fullPeer?.transport === 'paired' ? transportBadgeLabel(fullPeer.transportKind) : '';
							const qualifier = [
								transportLabel,
								host && host !== peer.name ? host : '',
								peer.peerId !== peer.name ? peer.peerId : '',
							]
								.filter(Boolean)
								.join(' - ');
							return {
								value: peer.remoteId,
								label: qualifier ? `${peer.name} - ${qualifier}` : peer.name,
							};
						}),
					]}
				/>
			) : (
				<p className="text-sm" style={{ color: theme.colors.textDim }}>
					{hosting ? 'No unlinked Federation hosts are reachable.' : 'Federation is off.'}
				</p>
			)}

			{!webDesktop && pairedStations.length > 0 && (
				<div className="space-y-2 pt-2 border-t" style={{ borderColor: theme.colors.border }}>
					<div
						className="text-xs font-bold uppercase tracking-wider"
						style={{ color: theme.colors.textDim }}
					>
						Paired Stations
					</div>
					<div className="space-y-1.5">
						{pairedStations.map((station) => {
							const badge = transportBadgeLabel(station.transport.kind);
							const isTemporary = station.transport.kind === 'cloudflare';
							return (
								<div
									key={station.stationId}
									className="flex items-center justify-between gap-2 px-3 py-2 rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
								>
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-2">
											<span
												className="text-sm font-medium truncate"
												style={{ color: theme.colors.textMain }}
											>
												{station.displayName}
											</span>
											<span
												className="text-2xs px-1.5 py-0.5 rounded font-medium shrink-0"
												style={{
													backgroundColor: isTemporary
														? `${theme.colors.warning}20`
														: `${theme.colors.accent}20`,
													color: isTemporary ? theme.colors.warning : theme.colors.accent,
												}}
											>
												{badge}
											</span>
										</div>
										<div
											className="text-xs truncate mt-0.5"
											style={{ color: theme.colors.textDim }}
										>
											{station.transport.origin}
										</div>
									</div>
									<button
										type="button"
										disabled={removingStationId === station.stationId}
										onClick={() => void handleRemovePairedStation(station)}
										className="px-2 py-1 rounded border text-xs flex items-center gap-1 hover:bg-white/5 transition-colors disabled:opacity-50"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.error,
										}}
										aria-label={`Remove ${station.displayName}`}
									>
										<Trash2 className="w-3.5 h-3.5" />
										<span>Remove</span>
									</button>
								</div>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);

	const renderPairMaestroTab = () => (
		<div className="space-y-4">
			{!hosting && (
				<div
					className="p-3 rounded border space-y-2"
					style={{
						backgroundColor: `${theme.colors.warning}15`,
						borderColor: `${theme.colors.warning}50`,
					}}
				>
					<div className="flex items-start gap-2">
						<AlertTriangle
							className="w-4 h-4 shrink-0 mt-0.5"
							style={{ color: theme.colors.warning }}
						/>
						<div className="flex-1 min-w-0">
							<p className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Enable Hosted Agents to connect stations
							</p>
							<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
								Hosted Agents must be enabled on this computer before paired stations can connect.
							</p>
						</div>
					</div>
					<div>
						<button
							type="button"
							disabled={enablingHosting}
							onClick={() => void handleEnableHostedAgents()}
							className="px-3 py-1.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
						>
							{enablingHosting ? 'Enabling...' : 'Enable Hosted Agents'}
						</button>
					</div>
				</div>
			)}

			{isInPairingFlow ? (
				<div
					className="p-4 rounded border space-y-3"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
				>
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2 min-w-0">
							<ShieldCheck className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
							<span
								className="text-sm font-semibold truncate"
								style={{ color: theme.colors.textMain }}
							>
								Pairing with {pairingHostName || 'Maestro host'}
							</span>
						</div>
						{pairingPhase !== 'finishing' && (
							<button
								type="button"
								onClick={() => void handleCancelPair()}
								className="px-2.5 py-1 rounded border text-xs hover:bg-white/5 transition-colors"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								Cancel
							</button>
						)}
					</div>

					{pairingPhase === 'requesting' && (
						<div
							className="flex items-center gap-2 text-sm"
							style={{ color: theme.colors.textDim }}
						>
							<Spinner size={16} decorative />
							<span>Connecting to host...</span>
						</div>
					)}

					{pairingPhase === 'awaiting-host' && (
						<div
							className="flex items-center gap-2 text-sm"
							style={{ color: theme.colors.textMain }}
						>
							<Spinner size={16} color={theme.colors.accent} decorative />
							<span>Approve on the other computer to show its 6-digit code</span>
						</div>
					)}

					{pairingPhase === 'pin-issued' && (
						<div className="space-y-2.5">
							<p className="text-xs" style={{ color: theme.colors.textDim }}>
								Enter the 6-digit code shown on the other computer:
							</p>
							<div className="flex items-center gap-2">
								<input
									type="text"
									inputMode="numeric"
									maxLength={6}
									aria-label="6-digit pairing code"
									placeholder="000000"
									value={pinInput}
									onChange={(e) => setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
									onKeyDown={(e) => {
										if (!isImeComposing(e) && e.key === 'Enter' && /^\d{6}$/.test(pinInput)) {
											e.preventDefault();
											void handleSubmitPin();
										}
									}}
									className="w-36 px-3 py-1.5 rounded border text-sm font-mono tracking-widest outline-none"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								/>
								<button
									type="button"
									disabled={!/^\d{6}$/.test(pinInput) || submittingPin}
									onClick={() => void handleSubmitPin()}
									className="px-3 py-1.5 rounded text-sm font-medium transition-colors disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
								>
									{submittingPin ? 'Submitting...' : 'Submit'}
								</button>
							</div>
						</div>
					)}

					{pairingPhase === 'awaiting-confirmation' && (
						<div
							className="flex items-center gap-2 text-sm"
							style={{ color: theme.colors.textMain }}
						>
							<Spinner size={16} color={theme.colors.accent} decorative />
							<span>Confirm access on the other computer</span>
						</div>
					)}

					{pairingPhase === 'finishing' && (
						<div
							className="flex items-center gap-2 text-sm"
							style={{ color: theme.colors.textMain }}
						>
							<Spinner size={16} color={theme.colors.accent} decorative />
							<span>Saving paired station...</span>
						</div>
					)}

					{pairingError && (
						<p className="text-xs" style={{ color: theme.colors.error }}>
							{pairingError}
						</p>
					)}
				</div>
			) : (
				<>
					{pairingError && (
						<div
							className="p-2.5 rounded border flex items-center justify-between gap-2 text-xs"
							style={{
								backgroundColor: `${theme.colors.error}15`,
								borderColor: `${theme.colors.error}50`,
								color: theme.colors.error,
							}}
						>
							<span>{pairingError}</span>
							<button
								type="button"
								onClick={() => void handleCancelPair()}
								className="underline shrink-0"
							>
								Dismiss
							</button>
						</div>
					)}

					{/* Tailscale (Recommended) + discovered hosts */}
					<div className="space-y-2">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-2">
								<Wifi className="w-4 h-4" style={{ color: theme.colors.accent }} />
								<span
									className="text-xs font-bold uppercase tracking-wider"
									style={{ color: theme.colors.textMain }}
								>
									Tailscale
								</span>
								<span
									className="text-2xs px-1.5 py-0.5 rounded font-medium"
									style={{
										backgroundColor: `${theme.colors.accent}20`,
										color: theme.colors.accent,
									}}
								>
									Recommended
								</span>
							</div>
							<button
								type="button"
								disabled={refreshingDiscovery}
								onClick={() => void handleRefreshDiscovery()}
								className="px-2 py-1 rounded border text-xs flex items-center gap-1 hover:bg-white/5 transition-colors disabled:opacity-50"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								{refreshingDiscovery ? (
									<Spinner icon={RefreshCw} size={12} decorative />
								) : (
									<RefreshCw className="w-3 h-3" />
								)}
								<span>Refresh</span>
							</button>
						</div>

						{tailscaleSource?.message && visibleCandidates.length === 0 && (
							<p className="text-xs" style={{ color: theme.colors.textDim }}>
								{tailscaleSource.message}
							</p>
						)}

						{visibleCandidates.length > 0 ? (
							<div className="space-y-1.5">
								{visibleCandidates.map((candidate) => {
									const canPair = isCandidatePairable(candidate);
									const badge = candidateSourceBadge(candidate.source);
									const isTemp = candidate.source === 'cloudflare';
									return (
										<div
											key={candidate.key}
											className="flex items-center justify-between gap-2 px-3 py-2 rounded border"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
											}}
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2">
													<span
														className="text-sm font-medium truncate"
														style={{ color: theme.colors.textMain }}
													>
														{candidate.name}
													</span>
													<span
														className="text-2xs px-1.5 py-0.5 rounded font-medium shrink-0"
														style={{
															backgroundColor: isTemp
																? `${theme.colors.warning}20`
																: `${theme.colors.accent}20`,
															color: isTemp ? theme.colors.warning : theme.colors.accent,
														}}
													>
														{badge}
													</span>
												</div>
												<div
													className="text-xs truncate mt-0.5"
													style={{ color: theme.colors.textDim }}
												>
													{candidate.detail || candidate.endpoint}
												</div>
											</div>
											<button
												type="button"
												disabled={!canPair}
												onClick={() => void handleRequestPair(candidate)}
												className="px-3 py-1 rounded text-xs font-medium transition-colors disabled:opacity-50"
												style={{
													backgroundColor: canPair ? theme.colors.accent : 'transparent',
													color: canPair ? theme.colors.accentForeground : theme.colors.textDim,
													border: canPair ? 'none' : `1px solid ${theme.colors.border}`,
												}}
											>
												{canPair ? 'Pair' : availabilityLabel(candidate.availability)}
											</button>
										</div>
									);
								})}
							</div>
						) : (
							!tailscaleSource?.message && (
								<p className="text-xs" style={{ color: theme.colors.textDim }}>
									{refreshingDiscovery
										? 'Searching for Maestro hosts on Tailscale...'
										: 'No Maestro hosts found yet.'}
								</p>
							)
						)}
					</div>

					{/* Trusted LAN (Opt-in) */}
					<div className="pt-3 border-t space-y-1.5" style={{ borderColor: theme.colors.border }}>
						<label
							className="flex items-center gap-2 cursor-pointer text-sm"
							style={{ color: theme.colors.textMain }}
						>
							<input
								type="checkbox"
								checked={includeLan}
								onChange={(e) => setIncludeLan(e.target.checked)}
								className="w-4 h-4 rounded"
								style={{ accentColor: theme.colors.accent }}
							/>
							<span>Also search local network (LAN)</span>
						</label>
						<p className="text-xs pl-6" style={{ color: theme.colors.warning }}>
							Unencrypted HTTP on your local network - only use on networks you trust
						</p>
						{includeLan && lanSource?.message && (
							<p className="text-xs pl-6" style={{ color: theme.colors.textDim }}>
								{lanSource.message}
							</p>
						)}
					</div>

					{/* Cloudflare Tunnel (Temporary) */}
					<div className="pt-3 border-t space-y-2" style={{ borderColor: theme.colors.border }}>
						<div className="flex items-center gap-2">
							<span
								className="text-xs font-bold uppercase tracking-wider"
								style={{ color: theme.colors.textMain }}
							>
								Cloudflare Tunnel
							</span>
							<span
								className="text-2xs px-1.5 py-0.5 rounded font-medium"
								style={{
									backgroundColor: `${theme.colors.warning}20`,
									color: theme.colors.warning,
								}}
							>
								Temporary
							</span>
						</div>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							Temporary quick-tunnel link - if the remote tunnel restarts, import a new invitation
						</p>
						<div className="flex items-center gap-2">
							<input
								type="text"
								aria-label="Cloudflare invitation code"
								placeholder="maestro-invite:..."
								value={inviteCode}
								onChange={(e) => {
									setInviteCode(e.target.value);
									setInviteError(null);
								}}
								className="flex-1 px-2.5 py-1.5 rounded border text-xs font-mono outline-none"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							/>
							<button
								type="button"
								disabled={!inviteCode.trim() || importingInvite}
								onClick={() => void handleImportInvite()}
								className="px-3 py-1.5 rounded border text-xs font-medium hover:bg-white/5 transition-colors disabled:opacity-50"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								{importingInvite ? 'Importing...' : 'Import'}
							</button>
						</div>
						{inviteError && (
							<p className="text-xs" style={{ color: theme.colors.error }}>
								{inviteError}
							</p>
						)}
					</div>
				</>
			)}
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Link Station"
			subtitle="Show the agents reported by a Maestro host in your Left Bar"
			priority={MODAL_PRIORITIES.LINK_STATION}
			onClose={close}
			headerIcon={<Network className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={560}
			resizeKey="linkStation"
			defaultSize={{ width: 560, height: 680 }}
			minSize={{ width: 460, height: 380 }}
			fitContentHeight
			contentClassName="p-5 select-none overflow-y-auto flex-1 min-h-0"
			footer={
				activeTab === 'link' || webDesktop ? (
					<ModalFooter
						theme={theme}
						onCancel={close}
						confirmLabel={linkingStation ? 'Linking...' : 'Link Station'}
						confirmDisabled={!canLink || linkingStation}
						onConfirm={() => {
							if (linkingStation) return;
							setLinkingStation(true);
							void linkFederationStationAsync(remoteId)
								.then((saved) => {
									if (saved) {
										if (mountedRef.current) close();
									} else {
										notifyToast({
											color: 'red',
											title: 'Could not link the station',
											message: 'Check the host connection and try again.',
										});
									}
								})
								.finally(() => {
									if (mountedRef.current) {
										setLinkingStation(false);
									}
								});
						}}
					/>
				) : (
					<button
						type="button"
						onClick={close}
						className="px-4 py-1.5 rounded border text-sm hover:bg-white/5 transition-colors"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Close
					</button>
				)
			}
		>
			{!webDesktop && (
				<div
					role="tablist"
					aria-label="Station setup mode"
					className="flex items-center gap-1 p-1 rounded border mb-4"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
				>
					<button
						type="button"
						role="tab"
						aria-selected={activeTab === 'link'}
						onClick={() => setActiveTab('link')}
						className="flex-1 px-3 py-1.5 rounded text-xs font-semibold transition-colors"
						style={{
							backgroundColor: activeTab === 'link' ? theme.colors.accent : 'transparent',
							color: activeTab === 'link' ? theme.colors.accentForeground : theme.colors.textDim,
						}}
					>
						Link Host
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={activeTab === 'pair'}
						onClick={() => setActiveTab('pair')}
						className="flex-1 px-3 py-1.5 rounded text-xs font-semibold transition-colors"
						style={{
							backgroundColor: activeTab === 'pair' ? theme.colors.accent : 'transparent',
							color: activeTab === 'pair' ? theme.colors.accentForeground : theme.colors.textDim,
						}}
					>
						Pair a Maestro
					</button>
				</div>
			)}

			{activeTab === 'pair' && !webDesktop ? renderPairMaestroTab() : renderLinkHostTab()}
		</Modal>
	);
}

export function requestUnlinkStation(remoteId: string, name: string): void {
	openConfirmModal(
		`Unlink "${name}" and remove the agent rows added by this station from your Left Bar?`,
		() => {
			void unlinkFederationStationAsync(remoteId).then((saved) => {
				if (!saved) {
					notifyToast({
						color: 'red',
						title: 'Could not unlink the station',
						message: 'The desktop could not save the change.',
					});
				}
			});
		}
	);
}
