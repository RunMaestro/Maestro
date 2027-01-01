import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Folder, AlertTriangle, Network, RefreshCw } from 'lucide-react';
import type { AdditionalDirectory, AgentConfig, AITab, Session, ToolType } from '../../types';
import type {
	SshRemoteConfig,
	AgentSshRemoteConfig,
	AgentDiscoveryRequest,
} from '../../../shared/types';
import type {
	MirroredPeer,
	MirroredPeerAddress,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AgentCreateInput, ProviderInfo } from '../../../shared/maestro-lib/client/types';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	pathPickerRemoteId,
	pickDirectory,
	UNRESOLVED_REMOTE_MESSAGE,
	usePathPickerStore,
} from '../../services/pathPicker';
import { validateNewSession } from '../../utils/sessionValidation';
import { isAdaptiveModeDefaultOn } from '../../../shared/agentConstants';
import { normalizeAdditionalDirectories } from '../../../shared/additionalDirectories';
import { getBasename } from '../../../shared/formatters';
import { FormInput } from '../ui/FormInput';
import { AdditionalDirectoriesSection } from '../shared/AdditionalDirectoriesSection';
import { AgentResilienceSection } from './AgentResilienceSection';
import { Modal, ModalFooter } from '../ui/Modal';
import { Spinner } from '../ui/Spinner';
import { SshRemoteSelector } from '../shared/SshRemoteSelector';
import { ThemedSelect } from '../shared/ThemedSelect';
import { useModalStore } from '../../stores/modalStore';
import { notifyToast } from '../../stores/notificationStore';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { useSessionStore } from '../../stores/sessionStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { isImeComposing } from '../../utils/ime';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type { AgentDebugInfo, NewInstanceModalProps } from './types';
import { SUPPORTED_AGENTS, NEW_SESSION_MESSAGE_MAX_LENGTH } from './types';
import { useRemotePathValidation } from '../../hooks/agent/useRemotePathValidation';
import { NudgeMessageField } from './NudgeMessageField';
import { RemotePathStatus } from './RemotePathStatus';
import type { RemotePathValidationState } from './types';
import { AgentPickerGrid } from './AgentPickerGrid';
import {
	filterToAvailableProviders,
	providerLocationLabel,
} from '../../utils/providerAvailability';
import { logger } from '../../utils/logger';
import type { CodexTransport } from '../../../shared/codexTransport';
import {
	canStartProvider,
	isNativeOnlyProvider,
	type HarnessControlMode,
} from '../../../shared/maestro-lib/providers/native-control';
import { acpPresetIdFor, type AcpPresetId } from '../../../shared/acp/presets';
import { getEffortConfigKey, readEffortFromConfig } from '../../utils/agentEffort';
import { gitService } from '../../services/git';
import { withBlankEnvVarRow } from '../../../shared/envVarCatalog';
import { buildDuplicateAgentInput } from '../../../shared/newAgentRecord';
import { useAgentModelEffortOptions } from '../../hooks/agent/useAgentModelEffortOptions';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import type { CodexCyberAccessProgram } from '../../../shared/codexCyberAccess';
import { useCodexModelAccess } from '../../hooks/agent/useCodexModelAccess';
import { Checkbox } from '../ui/Checkbox';
import { LOCAL_HOST_STATION_ID } from '../../../shared/hostAttach';
import { useAttachedToHost } from '../../services/attachedHost';

/** The path-status row for an SSH draft whose remote is not chosen yet. */
const UNRESOLVED_PATH_STATUS: RemotePathValidationState = {
	checking: false,
	valid: false,
	isDirectory: false,
	error: UNRESOLVED_REMOTE_MESSAGE,
};

interface StationCreateFederationBridge {
	createAgent?: (
		peerId: MirroredPeerAddress,
		input: AgentCreateInput
	) => Promise<{ ok: true; agent: AgentRecord } | { ok: false; error: string }>;
	listProviders?: (
		peerId: MirroredPeerAddress
	) => Promise<{ ok: true; providers: ProviderInfo[] } | { ok: false; error: string }>;
	listModels?: (
		peerId: MirroredPeerAddress,
		providerId: string,
		refresh?: boolean
	) => Promise<{ ok: true; models: string[] } | { ok: false; error: string }>;
}

function getStationFederationBridge(): StationCreateFederationBridge | undefined {
	if (typeof window === 'undefined') return undefined;
	return window.maestro?.federation as StationCreateFederationBridge | undefined;
}

function stationTransportBadge(
	peer: Pick<MirroredPeer, 'transport' | 'transportKind' | 'temporary'>
): string {
	if (peer.temporary || peer.transportKind === 'cloudflare') return 'Temporary';
	if (peer.transportKind === 'tailscale') return 'Tailscale';
	if (peer.transportKind === 'lan') return 'LAN';
	if (peer.transportKind === 'local') return 'This Computer';
	return 'SSH';
}

export function NewInstanceModal({
	isOpen,
	onClose,
	onCreate,
	theme,
	existingSessions,
	sourceSession,
	presetGroupId,
	presetWorkingDir,
	presetSshRemoteId,
	targetStationRemoteId: targetStationRemoteIdProp,
}: NewInstanceModalProps) {
	const [agents, setAgents] = useState<AgentConfig[]>([]);
	const [detectedSshRemoteId, setDetectedSshRemoteId] = useState<string | null>();
	const [selectedAgent, setSelectedAgent] = useState('');
	const [expandedAgent, setExpandedAgent] = useState<string | null>(null);
	const [showAllProviders, setShowAllProviders] = useState(false);
	const [workingDir, setWorkingDir] = useState('');
	const [additionalDirectories, setAdditionalDirectories] = useState<AdditionalDirectory[]>([]);
	const [instanceName, setInstanceName] = useState('');
	const [nudgeMessage, setNudgeMessage] = useState('');
	const [newSessionMessage, setNewSessionMessage] = useState('');
	const [loading, setLoading] = useState(true);
	const [readyDraftSource, setReadyDraftSource] = useState<string | null>();
	const [refreshingAgent, setRefreshingAgent] = useState<string | null>(null);
	const [debugInfo, setDebugInfo] = useState<AgentDebugInfo | null>(null);
	const [homeDir, setHomeDir] = useState<string>('');
	const [customAgentPaths, setCustomAgentPaths] = useState<Record<string, string>>({});
	const [customAgentArgs, setCustomAgentArgs] = useState<Record<string, string>>({});
	const [customAgentEnvVars, setCustomAgentEnvVars] = useState<
		Record<string, Record<string, string>>
	>({});
	const [enableMaestroPByAgent, setEnableMaestroPByAgent] = useState<Record<string, boolean>>({});
	const [maestroPModeByAgent, setMaestroPModeByAgent] = useState<
		Record<string, 'interactive' | 'dynamic'>
	>({});
	const [maestroPPathByAgent, setMaestroPPathByAgent] = useState<Record<string, string>>({});
	const [detectedMaestroPPath, setDetectedMaestroPPath] = useState<string | undefined>(undefined);
	// Agent Resilience (auto-retry) per-agent toggles. Both default ON; a map
	// only holds a value once the user flips a switch, so we read with `?? true`.
	const [retryAvailabilityByAgent, setRetryAvailabilityByAgent] = useState<Record<string, boolean>>(
		{}
	);
	const [retryTokenByAgent, setRetryTokenByAgent] = useState<Record<string, boolean>>({});
	// Codex automatic usage resets, per provider. Defaults OFF - unlike the
	// resilience toggles above, spending a reset credit is irreversible.
	const [codexAutoResetByAgent, setCodexAutoResetByAgent] = useState<Record<string, boolean>>({});
	// Codex transport, per provider. Absent means the default (app-server).
	const [codexTransportByAgent, setCodexTransportByAgent] = useState<
		Partial<Record<string, CodexTransport>>
	>({});
	const [harnessControlModeByAgent, setHarnessControlModeByAgent] = useState<
		Record<string, HarnessControlMode>
	>({});
	// Codex Daybreak program per agent id ('' is Off).
	const [cyberAccessProgramByAgent, setCyberAccessProgramByAgent] = useState<
		Record<string, CodexCyberAccessProgram | ''>
	>({});
	// The known agent an ACP draft was set up from. ACP is one provider, so one value is enough.
	const [acpPresetId, setAcpPresetId] = useState<AcpPresetId | undefined>(undefined);
	const [agentConfigs, setAgentConfigs] = useState<Record<string, Record<string, any>>>({});
	const [availableModels, setAvailableModels] = useState<Record<string, string[]>>({});
	const [loadingModels, setLoadingModels] = useState<Record<string, boolean>>({});
	const [dynamicOptions, setDynamicOptions] = useState<Record<string, Record<string, string[]>>>(
		{}
	);
	const [loadingDynamicOptions, setLoadingDynamicOptions] = useState<Record<string, boolean>>({});
	const [directoryWarningAcknowledged, setDirectoryWarningAcknowledged] = useState(false);
	// Git repo status of the selected working directory.
	// 'unknown' = haven't checked yet, 'is-repo' / 'not-repo' = checked.
	const [gitRepoStatus, setGitRepoStatus] = useState<'unknown' | 'is-repo' | 'not-repo'>('unknown');
	const [isInitializingRepo, setIsInitializingRepo] = useState(false);
	const [initRepoError, setInitRepoError] = useState<string | null>(null);
	// SSH Remote configuration
	const [sshRemotes, setSshRemotes] = useState<SshRemoteConfig[]>([]);
	const [agentSshRemoteConfigs, setAgentSshRemoteConfigs] = useState<
		Record<string, AgentSshRemoteConfig>
	>({});
	// SSH connection error state - shown when we can't connect to the selected remote
	const [sshConnectionError, setSshConnectionError] = useState<string | null>(null);
	// The Codex row's account model access list (Daybreak compatibility).
	const codexModelAccess = useCodexModelAccess(
		'codex',
		customAgentEnvVars.codex,
		!!(agentSshRemoteConfigs.codex?.enabled && agentSshRemoteConfigs.codex?.remoteId)
	);

	// Group placement: '' means "No Group (Ungrouped)". Initialized when the modal
	// opens from the source session (when duplicating) or the caller's preset.
	const [selectedGroupId, setSelectedGroupId] = useState<string>('');
	const groups = useSessionStore((s) => s.groups);

	// Federation Station target state: '' means "This Computer".
	const modalTargetStationRemoteId = useModalStore(
		(s) =>
			(s.modals.get('newInstance')?.data as { targetStationRemoteId?: string | null } | undefined)
				?.targetStationRemoteId ?? null
	);
	const mirrorPeers = usePeerMirrorStore((s) => s.peers);
	const mirrorOrder = usePeerMirrorStore((s) => s.order);
	const connectedStations = useMemo(
		() =>
			mirrorOrder
				.map((id) => mirrorPeers[id])
				.filter((peer): peer is MirroredPeer => !!peer && peer.connection === 'connected'),
		[mirrorOrder, mirrorPeers]
	);
	const attachedToHost = useAttachedToHost();
	const [selectedStationRemoteId, setSelectedStationRemoteId] = useState<string>('');
	const [stationProviders, setStationProviders] = useState<ProviderInfo[]>([]);
	const [stationProvidersLoading, setStationProvidersLoading] = useState(false);
	const [stationProvidersError, setStationProvidersError] = useState<string | null>(null);
	const [stationModels, setStationModels] = useState<Record<string, string[]>>({});
	const [stationLoadingModels, setStationLoadingModels] = useState<Record<string, boolean>>({});
	const [stationModel, setStationModel] = useState('');
	const [stationCreating, setStationCreating] = useState(false);
	const [stationCreateError, setStationCreateError] = useState<string | null>(null);

	const isStationTarget = !sourceSession && selectedStationRemoteId.length > 0;
	const targetStation = useMemo(
		() =>
			isStationTarget
				? (connectedStations.find((peer) => peer.remoteId === selectedStationRemoteId) ?? null)
				: null,
		[isStationTarget, connectedStations, selectedStationRemoteId]
	);

	const nameInputRef = useRef<HTMLInputElement>(null);
	const agentLoadSequence = useRef(0);
	const targetStationRef = useRef<string>('');
	const stationProvidersSeqRef = useRef(0);
	const stationModelsSeqRef = useRef(0);
	const initialSeedPending = useRef(false);
	/**
	 * The open's seeding finished (configs loaded, the draft marked ready). A first load that stops
	 * early (its SSH remote is offline) leaves this false, so the redetect for the next remote the
	 * user picks finishes the seeding instead of only refreshing availability.
	 */
	const initialSeedDone = useRef(false);
	/** The duplicate source the open's seeding was started with, for a redetect that finishes it. */
	const seedSource = useRef<Session | undefined>(undefined);

	// Fetch home directory on mount for tilde expansion
	useEffect(() => {
		window.maestro.fs.homeDir().then(setHomeDir);
	}, []);

	// Resolve the auto-detected maestro-p path for the Batch Mode toggle's helper text.
	useEffect(() => {
		void window.maestro.agents
			.getMaestroPDetectedPath()
			.then((p) => setDetectedMaestroPPath(p ?? undefined))
			.catch(() => setDetectedMaestroPPath(undefined));
	}, []);

	// Expand tilde in path
	const expandTilde = React.useCallback(
		(path: string): string => {
			if (!homeDir) return path;
			if (path === '~') return homeDir;
			if (path.startsWith('~/')) return homeDir + path.slice(1);
			return path;
		},
		[homeDir]
	);

	const handleWorkingDirChange = React.useCallback((value: string) => {
		setWorkingDir(value);
		setDirectoryWarningAcknowledged(false);
	}, []);

	// Validate session uniqueness
	const validation = useMemo(() => {
		const name = instanceName.trim();
		const expandedDir = expandTilde(workingDir.trim());
		if (!name || !expandedDir || !selectedAgent) {
			return { valid: true }; // Don't show errors until fields are filled
		}
		const sshConfig = agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'];
		const sshRemoteId = sshConfig?.enabled ? sshConfig?.remoteId : null;
		return validateNewSession(
			name,
			expandedDir,
			selectedAgent as ToolType,
			existingSessions,
			sshRemoteId
		);
	}, [instanceName, workingDir, selectedAgent, existingSessions, homeDir, agentSshRemoteConfigs]);

	// Check if SSH remote is enabled for the selected agent or pending config
	// When no agent is selected, check the _pending_ config (user may select SSH before choosing agent)
	const isSshEnabled = useMemo(() => {
		const config = selectedAgent
			? agentSshRemoteConfigs[selectedAgent]
			: agentSshRemoteConfigs['_pending_'];
		return config?.enabled && !!config?.remoteId;
	}, [selectedAgent, agentSshRemoteConfigs]);

	// An SSH draft with no remote chosen yet (a duplicate of such an agent): its path lives on no
	// machine Maestro can check, so the status row says so instead of checking this disk.
	const isSshRemoteUnresolved = useMemo(() => {
		const config = selectedAgent
			? agentSshRemoteConfigs[selectedAgent]
			: agentSshRemoteConfigs['_pending_'];
		return !!config?.enabled && !config?.remoteId;
	}, [selectedAgent, agentSshRemoteConfigs]);

	// Get SSH remote host for display (moved up for use in validation)
	// Also works with pending config when no agent is selected
	const sshRemoteHost = useMemo(() => {
		if (!isSshEnabled) return undefined;
		const config = selectedAgent
			? agentSshRemoteConfigs[selectedAgent]
			: agentSshRemoteConfigs['_pending_'];
		if (!config?.remoteId) return undefined;
		const remote = sshRemotes.find((r) => r.id === config.remoteId);
		return remote?.host;
	}, [isSshEnabled, selectedAgent, agentSshRemoteConfigs, sshRemotes]);

	// Validate the path (debounced) where the agent will run: on the SSH remote, or on this
	// machine (with `~` expanded here, as the agent's spawn cwd is). Edit Agent checks a local
	// path the same way, so the status row under the field reads the same in every mode.
	const remotePathValidation = useRemotePathValidation({
		isSshEnabled: !isStationTarget && !!isSshEnabled,
		validateLocal: !isStationTarget && !isSshRemoteUnresolved,
		path: isSshEnabled ? workingDir : expandTilde(workingDir.trim()),
		sshRemoteId: (agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'])
			?.remoteId,
	});

	// Define handlers first before they're used in effects
	const loadAgents = async (requestedSource?: Session, sshRemoteId?: string, redetect = false) => {
		if (!redetect) {
			initialSeedDone.current = false;
			seedSource.current = requestedSource;
		}
		// A redetect before the seeding finished picks the seeding up where it stopped.
		const resumingSeed = redetect && !initialSeedDone.current;
		const source = resumingSeed ? seedSource.current : requestedSource;
		const sourceSshConfig: AgentSshRemoteConfig | undefined =
			source?.sessionSshRemoteConfig ??
			(source?.sshRemoteId ? { enabled: true, remoteId: source.sshRemoteId } : undefined);
		// A redetect names the remote the user picked (none: this machine); only an open's seeding
		// falls back to the source's.
		const selectedSshRemoteId = redetect
			? sshRemoteId
			: (sshRemoteId ??
				(sourceSshConfig?.enabled ? (sourceSshConfig.remoteId ?? undefined) : undefined));
		const sequence = ++agentLoadSequence.current;
		const isCurrentLocalLoad = () =>
			sequence === agentLoadSequence.current && !targetStationRef.current;
		if (!isCurrentLocalLoad()) return;
		if (!redetect) {
			initialSeedPending.current = true;
			setReadyDraftSource(undefined);
		}
		setLoading(true);
		setRefreshingAgent(null);
		setSshConnectionError(null);
		try {
			const detectedAgents = await window.maestro.agents.detect(selectedSshRemoteId);
			if (!isCurrentLocalLoad()) return;

			// Check if all agents have connection errors (indicates SSH connection failure)
			if (selectedSshRemoteId) {
				const connectionErrors = detectedAgents
					.filter((a: AgentConfig) => !a.hidden)

					.filter((a: any) => a.error)

					.map((a: any) => a.error);
				const allHaveErrors =
					connectionErrors.length > 0 &&
					detectedAgents
						.filter((a: AgentConfig) => !a.hidden)

						.every((a: any) => a.error || !a.available);

				if (allHaveErrors && connectionErrors.length > 0) {
					setSshConnectionError(connectionErrors[0]);
					setLoading(false);
					return;
				}
			}

			setAgents(detectedAgents);
			setDetectedSshRemoteId(selectedSshRemoteId ?? null);
			// A host change refreshes availability, not the user's draft selections.
			if (redetect && !resumingSeed) return;

			// Per-agent config (path, args, env vars) starts empty - each agent gets its own config
			// No provider-level loading - config is set per-agent during creation
			// Only reset if NOT duplicating (source session will provide values).
			// A remote seeded at open (presetSshRemoteId) keeps its SSH config.
			if (!source) {
				setCustomAgentPaths({});
				setCustomAgentArgs({});
				setCustomAgentEnvVars({});
				setEnableMaestroPByAgent({});
				setMaestroPModeByAgent({});
				setMaestroPPathByAgent({});
				setRetryAvailabilityByAgent({});
				setRetryTokenByAgent({});
				setAcpPresetId(undefined);
				if (!selectedSshRemoteId) setAgentSshRemoteConfigs({});
			}

			// Load configurations for all agents (model, contextWindow - these are provider-level)
			const configs: Record<string, Record<string, any>> = {};
			const paths: Record<string, string> = {};
			const args: Record<string, string> = {};
			const envVars: Record<string, Record<string, string>> = {};

			for (const agent of detectedAgents) {
				const config = await window.maestro.agents.getConfig(agent.id);
				if (!isCurrentLocalLoad()) return;
				configs[agent.id] = { ...config };

				// Extract per-agent settings from the loaded config
				// Local detection validates and recovers rotating binary paths. SSH paths
				// belong to the remote host and must not be validated against the local filesystem.
				const customPath = selectedSshRemoteId ? config.customPath : agent.customPath;
				if (customPath) {
					paths[agent.id] = customPath;
				}
				if (config.customArgs) {
					args[agent.id] = config.customArgs;
				}
				if (config.customEnvVars) {
					envVars[agent.id] = { ...config.customEnvVars };
				}
			}

			// What a duplicate inherits is decided by the shared carry-over rules,
			// the same ones `maestro-cli duplicate-agent` uses.
			const duplicate = source ? buildDuplicateAgentInput(source) : undefined;

			// If duplicating, merge source session config values into loaded configs
			if (duplicate) {
				const sourceConfig: Record<string, any> = { ...configs[duplicate.toolType] };
				// Preserve inheritance, not a snapshot of today's provider defaults.
				sourceConfig.model = duplicate.customModel ?? '';
				if (duplicate.customContextWindow) {
					sourceConfig.contextWindow = duplicate.customContextWindow;
				}
				if (duplicate.customProviderPath) {
					sourceConfig.providerPath = duplicate.customProviderPath;
				}
				// Agents use either `effort` (Claude Code) or `reasoningEffort` (Codex,
				// Copilot-CLI, Factory Droid). Pick whichever key the source agent
				// actually defines so the value round-trips through the modal, and
				// carry an unset effort as unset rather than today's provider default.
				const sourceAgent = detectedAgents.find((a: AgentConfig) => a.id === duplicate.toolType);
				delete sourceConfig.effort;
				delete sourceConfig.reasoningEffort;
				sourceConfig[getEffortConfigKey(sourceAgent)] = duplicate.customEffort ?? '';
				configs[duplicate.toolType] = sourceConfig;
			}

			setAgentConfigs(configs);
			setCustomAgentPaths(paths);
			setCustomAgentArgs(args);
			setCustomAgentEnvVars(envVars);

			// Select first available non-hidden agent (or source agent if duplicating)
			// (hidden agents like 'terminal' should never be auto-selected)
			if (duplicate) {
				setSelectedAgent(duplicate.toolType);
			} else if (!selectedSshRemoteId) {
				// Only auto-select on initial load, not on SSH remote re-detection
				const firstAvailable = detectedAgents.find((a: AgentConfig) => a.available && !a.hidden);
				if (firstAvailable) {
					setSelectedAgent(firstAvailable.id);
				}
			}

			// Pre-fill form fields AFTER agents are loaded (ensures no race condition)
			if (duplicate) {
				const toolType = duplicate.toolType;
				// For an SSH agent this is the REMOTE directory it runs in; the value on
				// screen is then the single source for the copy's cwd AND its override.
				handleWorkingDirChange(duplicate.cwd);
				// Already a clone: the rows are edited in place.
				setAdditionalDirectories(duplicate.additionalDirectories);
				setInstanceName(duplicate.name);
				setNudgeMessage(duplicate.nudgeMessage ?? '');
				setNewSessionMessage(duplicate.newSessionMessage ?? '');

				// Pre-fill custom agent configuration
				setCustomAgentPaths((prev) => ({ ...prev, [toolType]: duplicate.customPath ?? '' }));
				setCustomAgentArgs((prev) => ({ ...prev, [toolType]: duplicate.customArgs ?? '' }));
				// Absence inherits the provider env; a map is an override, an empty
				// one included (it clears an inherited account such as GROK_HOME), so
				// it is read from the source rather than the normalized duplicate.
				// onCreate passes the entry through as-is.
				const sourceEnvVars = source?.customEnvVars;
				setCustomAgentEnvVars((prev) => {
					const next = { ...prev };
					if (sourceEnvVars === undefined) {
						delete next[toolType];
					} else {
						next[toolType] = { ...sourceEnvVars };
					}
					return next;
				});
				// Only an EXPLICIT Adaptive Mode choice is pinned. Unset stays unset so
				// submit falls through to the same default path as a fresh agent (see
				// agentEnableMaestroP below) instead of pinning a falsy default as if it
				// were an explicit "API" choice.
				setEnableMaestroPByAgent((prev) => {
					const next = { ...prev };
					if (duplicate.enableMaestroP === undefined) {
						delete next[toolType];
					} else {
						next[toolType] = duplicate.enableMaestroP;
					}
					return next;
				});
				setMaestroPModeByAgent((prev) => ({
					...prev,
					[toolType]: duplicate.maestroPMode ?? 'dynamic',
				}));
				setMaestroPPathByAgent((prev) => ({ ...prev, [toolType]: duplicate.maestroPPath ?? '' }));
				setRetryAvailabilityByAgent((prev) => ({
					...prev,
					[toolType]: duplicate.retryOnAvailabilityErrors,
				}));
				setRetryTokenByAgent((prev) => ({ ...prev, [toolType]: duplicate.retryOnTokenExhaustion }));
				setCodexAutoResetByAgent((prev) => ({
					...prev,
					[toolType]: duplicate.codexAutoResetOnExhaustion,
				}));
				setCodexTransportByAgent((prev) => ({ ...prev, [toolType]: duplicate.codexTransport }));
				setHarnessControlModeByAgent((prev) => ({
					...prev,
					[toolType]: duplicate.harnessControlMode ?? 'current',
				}));
				setCyberAccessProgramByAgent((prev) => ({
					...prev,
					[toolType]: source?.cyberAccessProgram ?? '',
				}));
				setAcpPresetId(duplicate.acpPresetId);

				// SSH comes from the source's resolved config: a legacy session may only
				// have an observed SSH ID, and an enabled config whose remote is
				// unresolved stays remote (Create waits for a remote) rather than
				// silently running the copy locally. Explicit disablement wins. The
				// override is the copy's own directory, as in buildDuplicateAgentInput().
				// Finishing a seeding the user moved to another remote keeps their pick.
				const draftSshConfig = resumingSeed
					? { enabled: !!selectedSshRemoteId, remoteId: selectedSshRemoteId ?? null }
					: sourceSshConfig;
				setAgentSshRemoteConfigs({
					[toolType]: draftSshConfig?.enabled
						? {
								enabled: true,
								remoteId: draftSshConfig.remoteId ?? null,
								workingDirOverride: duplicate.cwd || undefined,
							}
						: { enabled: false, remoteId: null },
				});
			}
			initialSeedDone.current = true;
			setReadyDraftSource(source?.id ?? null);
		} catch (error) {
			logger.error('Failed to load agents:', undefined, error);
		} finally {
			if (isCurrentLocalLoad()) {
				initialSeedPending.current = false;
				setLoading(false);
			}
		}
	};

	// Resolve the SSH remote ID currently selected (pending or per-agent).
	const effectiveSshRemoteId = useMemo(() => {
		if (!isSshEnabled) return undefined;
		const config = selectedAgent
			? agentSshRemoteConfigs[selectedAgent]
			: agentSshRemoteConfigs['_pending_'];
		return config?.remoteId || undefined;
	}, [isSshEnabled, selectedAgent, agentSshRemoteConfigs]);

	// Where Browse looks: this disk (`undefined`), the chosen remote, or `null` for an SSH draft
	// with no remote resolved yet (a duplicate of such an agent). `isSshEnabled` is false for that
	// draft, so it cannot route Browse: it would open the native dialog on the wrong machine.
	const browseRemoteId = useMemo(
		() =>
			pathPickerRemoteId({
				sessionSshRemoteConfig: selectedAgent
					? agentSshRemoteConfigs[selectedAgent]
					: agentSshRemoteConfigs['_pending_'],
			}),
		[selectedAgent, agentSshRemoteConfigs]
	);

	// Browse is the same control in every mode: the native dialog for this disk, the remote
	// folder picker when the agent will run on an SSH remote.
	const handleSelectFolder = React.useCallback(async () => {
		const folder = await pickDirectory({
			sshRemoteId: browseRemoteId,
			title: 'Select Working Directory',
			startPath: workingDir.trim() || undefined,
		});
		if (folder) {
			handleWorkingDirChange(folder);
		}
	}, [browseRemoteId, workingDir, handleWorkingDirChange]);

	// Debounced git repo detection - checks if the selected working dir is
	// already a git repo so we can offer to `git init` it if not.
	useEffect(() => {
		const trimmed = workingDir.trim();
		// Reset stale state from a previous directory before the async check
		// resolves - otherwise the previous "not-repo" panel keeps rendering
		// (with a clickable Init button) against the new, unvalidated path
		// during the 500ms debounce window.
		setGitRepoStatus('unknown');
		setInitRepoError(null);
		if (!trimmed || isStationTarget) {
			return;
		}

		// For SSH, wait until the remote path validates as a directory.
		if (isSshEnabled && !remotePathValidation.valid) {
			return;
		}

		let cancelled = false;
		const timeoutId = setTimeout(async () => {
			const expanded = expandTilde(trimmed);
			const isRepo = await gitService.isRepo(expanded, effectiveSshRemoteId);
			if (!cancelled) {
				setGitRepoStatus(isRepo ? 'is-repo' : 'not-repo');
			}
		}, 500);

		return () => {
			cancelled = true;
			clearTimeout(timeoutId);
		};
	}, [
		workingDir,
		isStationTarget,
		isSshEnabled,
		remotePathValidation.valid,
		effectiveSshRemoteId,
		expandTilde,
	]);

	const handleInitRepo = React.useCallback(async () => {
		const trimmed = workingDir.trim();
		if (!trimmed || isInitializingRepo) return;
		setIsInitializingRepo(true);
		setInitRepoError(null);
		try {
			const expanded = expandTilde(trimmed);
			const result = await gitService.init(expanded, effectiveSshRemoteId);
			if (!result.success) {
				setInitRepoError(result.error || 'Failed to initialize git repository');
				return;
			}
			setGitRepoStatus('is-repo');
		} finally {
			setIsInitializingRepo(false);
		}
	}, [workingDir, isInitializingRepo, expandTilde, effectiveSshRemoteId]);

	const handleRefreshAgent = React.useCallback(
		async (agentId: string) => {
			const sequence = ++agentLoadSequence.current;
			const isCurrentLocalLoad = () =>
				sequence === agentLoadSequence.current && !targetStationRef.current;
			if (!isCurrentLocalLoad()) return;
			setRefreshingAgent(agentId);
			setDebugInfo(null);
			try {
				const result = await window.maestro.agents.refresh(agentId, effectiveSshRemoteId);
				if (!isCurrentLocalLoad()) return;
				setAgents(result.agents);
				setDetectedSshRemoteId(effectiveSshRemoteId ?? null);
				if (result.debugInfo && !result.debugInfo.available) {
					setDebugInfo(result.debugInfo);
				}
			} catch (error) {
				logger.error('Failed to refresh agent:', undefined, error);
			} finally {
				if (isCurrentLocalLoad()) setRefreshingAgent(null);
			}
		},
		[effectiveSshRemoteId]
	);

	const [grokRefresh, setGrokRefresh] = useState(0);
	const grokRequest = useMemo<AgentDiscoveryRequest | undefined>(() => {
		void grokRefresh; // A completed explicit refresh invalidates the shared hook's context.
		if (
			!isOpen ||
			loading ||
			readyDraftSource !== (sourceSession?.id ?? null) ||
			expandedAgent !== 'grok' ||
			selectedAgent !== 'grok'
		)
			return;
		const ssh = agentSshRemoteConfigs.grok;
		const cwd = ssh?.enabled ? workingDir.trim() : expandTilde(workingDir.trim());
		return {
			providerId: 'grok',
			context: {
				kind: 'draft',
				cwd,
				customPath: customAgentPaths.grok?.trim() || undefined,
				// Match onCreate: absence inherits, an empty map replaces provider env.
				customEnvVars: customAgentEnvVars.grok,
				model: agentConfigs.grok?.model?.trim() || undefined,
				effort: readEffortFromConfig(agentConfigs.grok),
				sshRemoteId: ssh?.enabled ? ssh.remoteId || undefined : undefined,
				sessionSshRemoteConfig: ssh?.enabled
					? { ...ssh, workingDirOverride: cwd || undefined }
					: { enabled: false, remoteId: null },
			},
		};
	}, [
		isOpen,
		loading,
		readyDraftSource,
		sourceSession?.id,
		expandedAgent,
		selectedAgent,
		workingDir,
		expandTilde,
		customAgentPaths.grok,
		customAgentEnvVars.grok,
		agentConfigs.grok,
		agentSshRemoteConfigs.grok,
		grokRefresh,
	]);
	const currentGrokRequest = useRef(grokRequest);
	currentGrokRequest.current = grokRequest;
	useEffect(() => {
		currentGrokRequest.current = grokRequest;
		return () => {
			currentGrokRequest.current = undefined;
		};
	}, [grokRequest]);
	const grokOptions = useAgentModelEffortOptions(grokRequest?.providerId, grokRequest?.context);

	// Load available models for an agent that supports model selection
	const loadModelsForAgent = React.useCallback(
		async (agentId: string, forceRefresh = false) => {
			if (agentId === 'grok') {
				if (!forceRefresh || !grokRequest) return;
				try {
					await window.maestro.agents.getModels({ ...grokRequest, forceRefresh: true });
				} catch {
					// The shared hook exposes unavailable status and retains manual values.
				} finally {
					if (currentGrokRequest.current === grokRequest) setGrokRefresh((value) => value + 1);
				}
				return;
			}
			// Check if agent supports model selection
			const agent = agents.find((a) => a.id === agentId);
			if (!agent?.capabilities?.supportsModelSelection) return;

			// Skip if already loaded and not forcing refresh
			if (!forceRefresh && availableModels[agentId]?.length > 0) return;

			setLoadingModels((prev) => ({ ...prev, [agentId]: true }));
			try {
				const models = await window.maestro.agents.getModels(agentId, forceRefresh);
				setAvailableModels((prev) => ({ ...prev, [agentId]: models }));
			} catch (error) {
				logger.error(`Failed to load models for ${agentId}:`, undefined, error);
			} finally {
				setLoadingModels((prev) => ({ ...prev, [agentId]: false }));
			}
		},
		[agents, availableModels, grokRequest]
	);

	// Load dynamic config options for an agent (e.g., effort levels, reasoning levels)
	const loadDynamicOptionsForAgent = React.useCallback(
		async (agentId: string) => {
			if (agentId === 'grok') return; // The shared hook owns scoped effort discovery.
			const agent = agents.find((a) => a.id === agentId);
			if (!agent?.configOptions) return;

			const dynamicSelects = agent.configOptions.filter(
				(opt: any) => opt.type === 'select' && opt.dynamic
			);
			if (dynamicSelects.length === 0) return;

			// Skip if already loaded
			if (dynamicOptions[agentId] && Object.keys(dynamicOptions[agentId]).length > 0) return;

			setLoadingDynamicOptions((prev) => ({ ...prev, [agentId]: true }));
			try {
				const results: Record<string, string[]> = {};
				await Promise.all(
					dynamicSelects.map(async (opt: any) => {
						try {
							const options = await window.maestro.agents.getConfigOptions(agentId, opt.key);
							results[opt.key] = options;
						} catch {
							// Fall back to static options
						}
					})
				);
				setDynamicOptions((prev) => ({ ...prev, [agentId]: results }));
			} finally {
				setLoadingDynamicOptions((prev) => ({ ...prev, [agentId]: false }));
			}
		},
		[agents, dynamicOptions]
	);

	// Check if form is valid for submission
	const isFormValid = useMemo(() => {
		const hasWarningThatNeedsAck = validation.warning && !directoryWarningAcknowledged;
		const agent = agents.find((a) => a.id === selectedAgent);
		// An explicit custom path permits saving a draft; the canonical launch
		// path must still validate that executable before it can run.
		const hasCustomPath = customAgentPaths[selectedAgent]?.trim();
		const isAgentUsable = agent?.available || !!hasCustomPath;
		// Remote path validation is informational only - don't block creation
		// Users may want to set up agent for a remote before the path exists
		return (
			isOpen &&
			!loading &&
			!refreshingAgent &&
			!sshConnectionError &&
			readyDraftSource === (sourceSession?.id ?? null) &&
			detectedSshRemoteId === (effectiveSshRemoteId ?? null) &&
			selectedAgent &&
			SUPPORTED_AGENTS.includes(selectedAgent) &&
			agent &&
			!agent.hidden &&
			isAgentUsable &&
			workingDir.trim() &&
			instanceName.trim() &&
			validation.valid &&
			!hasWarningThatNeedsAck
		);
	}, [
		isOpen,
		loading,
		refreshingAgent,
		sshConnectionError,
		readyDraftSource,
		sourceSession?.id,
		detectedSshRemoteId,
		effectiveSshRemoteId,
		selectedAgent,
		agents,
		workingDir,
		instanceName,
		validation.valid,
		validation.warning,
		directoryWarningAcknowledged,
		customAgentPaths,
	]);

	const handleCreate = React.useCallback(() => {
		if (!isFormValid) return;
		const name = instanceName.trim();
		if (!name) return; // Name is required

		const sshConfig = agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'];
		const sshRemoteId = sshConfig?.enabled ? sshConfig?.remoteId : null;
		// With SSH enabled the field holds a REMOTE path, so a leading `~` is the
		// remote user's home and only the remote shell can expand it: every
		// remote `cd`/`ls`/`stat` renders it as `"$HOME/..."`. Expanding locally
		// turned `~/git-projects` into `/Users/<local>/git-projects`, a path that
		// validated green here (the validator statted the raw text) and then did
		// not exist on the host the agent started on.
		const effectiveWorkingDir = sshRemoteId ? workingDir.trim() : expandTilde(workingDir.trim());

		// Validate before creating
		const result = validateNewSession(
			name,
			effectiveWorkingDir,
			selectedAgent as ToolType,
			existingSessions,
			sshRemoteId
		);
		if (!result.valid) return;

		// Get per-agent config values
		const agentCustomPath = customAgentPaths[selectedAgent]?.trim() || undefined;
		const agentCustomArgs = customAgentArgs[selectedAgent]?.trim() || undefined;
		const agentCustomEnvVars = customAgentEnvVars[selectedAgent];
		// Get model from agent config - this will become per-session
		const agentCustomModel = agentConfigs[selectedAgent]?.model?.trim() || undefined;
		// Get contextWindow and providerPath from agent config
		const agentCustomContextWindow = agentConfigs[selectedAgent]?.contextWindow || undefined;
		const agentCustomProviderPath = agentConfigs[selectedAgent]?.providerPath?.trim() || undefined;
		// Effort/reasoningEffort: agents use one or the other key (e.g. Codex stores
		// it under `reasoningEffort`, Claude Code uses `effort`).
		const agentCustomEffort = readEffortFromConfig(agentConfigs[selectedAgent]);

		// Get SSH remote configuration for this session (stored per-session, not per-agent)
		const sshRemoteConfig = agentSshRemoteConfigs[selectedAgent];
		// Convert to session-level format: ALWAYS pass explicitly to override any agent-level config
		// For new sessions, this ensures consistent behavior with the UI selection.
		// `shareHistoryToProjectDir` persists regardless of SSH enablement so it also
		// applies to agents that run locally but are controlled from another Maestro.
		const sessionSshRemoteConfig =
			sshRemoteConfig?.enabled && sshRemoteConfig?.remoteId
				? {
						enabled: true,
						remoteId: sshRemoteConfig.remoteId,
						// When SSH is enabled, the Working Directory field contains a remote path.
						// Use it as workingDirOverride so SSH terminals cd to the right place.
						// Always the directory TYPED here, never a value carried over from
						// the agent being duplicated: that carry-over pinned every terminal,
						// git call and file tree of the new agent to the OLD agent's remote
						// directory while the agent itself started in the new one.
						workingDirOverride: effectiveWorkingDir || undefined,
						syncHistory: sshRemoteConfig.syncHistory,
						shareHistoryToProjectDir: sshRemoteConfig.shareHistoryToProjectDir,
					}
				: {
						enabled: false,
						remoteId: null,
						shareHistoryToProjectDir: sshRemoteConfig?.shareHistoryToProjectDir,
					};

		// The dropdown's selected value wins - it was seeded from the source
		// session's group (when duplicating) or the caller's preset (e.g. "New
		// Agent in Group" from the group context menu), so explicit user
		// selection naturally overrides those defaults.
		const targetGroupId = selectedGroupId || undefined;

		// New agents default Adaptive Mode on for Claude Code (isAdaptiveModeDefaultOn);
		// an explicit toggle in the form (true/false) always wins over the default.
		// The explicit choice must NOT be collapsed by `|| undefined` - an explicit
		// `false` (API) has to survive, or over SSH it reverts to the TUI default
		// and spawns maestro-p on a remote that may not have it (exit 127). Only the
		// unset->default path keeps the `|| undefined` collapse (a falsy default
		// stays "unconfigured").
		const explicitMaestroP = enableMaestroPByAgent[selectedAgent];
		const agentEnableMaestroP =
			explicitMaestroP ?? (isAdaptiveModeDefaultOn(selectedAgent) || undefined);
		const agentMaestroPPath =
			agentEnableMaestroP && maestroPPathByAgent[selectedAgent]?.trim()
				? maestroPPathByAgent[selectedAgent].trim()
				: undefined;
		// Token-source refinement only travels with the opt-in (defaults to dynamic).
		const agentMaestroPMode = agentEnableMaestroP
			? (maestroPModeByAgent[selectedAgent] ?? 'dynamic')
			: undefined;
		// Copy the source tab's effective choice, including legacy read-only state.
		// The creation consumer refuses unsupported modes for the selected provider.
		const permissionMode = sourceSession
			? resolveTabPermissionMode(
					sourceSession.aiTabs?.find((tab) => tab.id === sourceSession.activeTabId)
				)
			: undefined;

		// Trailing optional arguments: only the ones that are set, so an ordinary
		// create keeps its argument list.
		const nativeControl: HarnessControlMode | undefined =
			harnessControlModeByAgent[selectedAgent] === 'native' ? 'native' : undefined;
		const cyberAccessProgram: CodexCyberAccessProgram | undefined =
			cyberAccessProgramByAgent[selectedAgent] || undefined;
		const trailingArgs: [
			HarnessControlMode?,
			AITab['permissionMode']?,
			CodexCyberAccessProgram?,
			AcpPresetId?,
		] = [
			nativeControl,
			permissionMode,
			cyberAccessProgram,
			acpPresetIdFor(selectedAgent, acpPresetId),
		];
		while (trailingArgs.length > 0 && trailingArgs[trailingArgs.length - 1] === undefined) {
			trailingArgs.pop();
		}
		onCreate(
			selectedAgent,
			effectiveWorkingDir,
			name,
			nudgeMessage.trim() || undefined,
			newSessionMessage.trim() || undefined,
			agentCustomPath,
			agentCustomArgs,
			agentCustomEnvVars,
			agentCustomModel,
			agentCustomContextWindow,
			agentCustomProviderPath,
			sessionSshRemoteConfig,
			agentCustomEffort,
			targetGroupId ?? undefined,
			agentEnableMaestroP,
			agentMaestroPPath,
			agentMaestroPMode,
			retryAvailabilityByAgent[selectedAgent] ?? true,
			retryTokenByAgent[selectedAgent] ?? true,
			normalizeAdditionalDirectories(additionalDirectories, homeDir),
			codexAutoResetByAgent[selectedAgent] ?? false,
			codexTransportByAgent[selectedAgent],
			...trailingArgs
		);
		onClose();

		// Reset
		setInstanceName('');
		handleWorkingDirChange('');
		setAdditionalDirectories([]);
		setNudgeMessage('');
		setNewSessionMessage('');
		// Reset per-agent config for selected agent
		setCustomAgentPaths((prev) => ({ ...prev, [selectedAgent]: '' }));
		setCustomAgentArgs((prev) => ({ ...prev, [selectedAgent]: '' }));
		setCustomAgentEnvVars((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		// Clear the explicit override (rather than forcing false) so the agent's
		// default (on for Claude Code) applies again on the next open.
		setEnableMaestroPByAgent((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		// Clear the explicit mode override too so the default (dynamic) applies again.
		setMaestroPModeByAgent((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		setMaestroPPathByAgent((prev) => ({ ...prev, [selectedAgent]: '' }));
		// Clear the resilience overrides so the default (both ON) applies next open.
		setRetryAvailabilityByAgent((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		setRetryTokenByAgent((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		setCyberAccessProgramByAgent((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		setAcpPresetId(undefined);
		setAgentSshRemoteConfigs((prev) => {
			const newConfigs = { ...prev };
			delete newConfigs[selectedAgent];
			return newConfigs;
		});
	}, [
		isFormValid,
		instanceName,
		selectedAgent,
		workingDir,
		additionalDirectories,
		homeDir,
		nudgeMessage,
		newSessionMessage,
		customAgentPaths,
		customAgentArgs,
		customAgentEnvVars,
		enableMaestroPByAgent,
		maestroPModeByAgent,
		maestroPPathByAgent,
		agentConfigs,
		agentSshRemoteConfigs,
		cyberAccessProgramByAgent,
		acpPresetId,
		onCreate,
		onClose,
		expandTilde,
		handleWorkingDirChange,
		existingSessions,
		selectedGroupId,
		retryAvailabilityByAgent,
		retryTokenByAgent,
		codexAutoResetByAgent,
		harnessControlModeByAgent,
		codexTransportByAgent,
		sourceSession,
	]);

	const resetDraftOnTargetChange = React.useCallback(() => {
		setWorkingDir('');
		setDirectoryWarningAcknowledged(false);
		setAdditionalDirectories([]);
		setSelectedAgent('');
		setExpandedAgent(null);
		setAgentConfigs({});
		setAvailableModels({});
		setLoadingModels({});
		setCustomAgentPaths({});
		setCustomAgentArgs({});
		setCustomAgentEnvVars({});
		setEnableMaestroPByAgent({});
		setMaestroPModeByAgent({});
		setMaestroPPathByAgent({});
		setRetryAvailabilityByAgent({});
		setRetryTokenByAgent({});
		setAcpPresetId(undefined);
		setAgentSshRemoteConfigs({});
		setSshConnectionError(null);
		setGitRepoStatus('unknown');
		setInitRepoError(null);
		setRefreshingAgent(null);
		setStationProviders([]);
		setStationProvidersLoading(false);
		setStationProvidersError(null);
		setStationModels({});
		setStationLoadingModels({});
		setStationModel('');
		setStationCreateError(null);
	}, []);

	const loadStationProviders = React.useCallback(async (remoteId: string) => {
		const seq = ++stationProvidersSeqRef.current;
		const isCurrent = () =>
			seq === stationProvidersSeqRef.current && targetStationRef.current === remoteId;
		const api = getStationFederationBridge();
		if (!api?.listProviders) {
			if (!isCurrent()) return;
			setStationProviders([]);
			setStationProvidersError('Station provider discovery is unavailable.');
			setStationProvidersLoading(false);
			return;
		}
		if (!isCurrent()) return;
		setStationProvidersLoading(true);
		setStationProvidersError(null);
		try {
			const res = await api.listProviders({ remoteId });
			if (!isCurrent()) return;
			if (res.ok) {
				const list = res.providers.filter((provider) => provider.id !== 'terminal');
				setStationProviders(list);
				const firstAvailable =
					list.find((provider) => provider.available && SUPPORTED_AGENTS.includes(provider.id)) ??
					list.find((provider) => provider.available);
				setSelectedAgent(firstAvailable?.id ?? '');
			} else {
				setStationProviders([]);
				setStationProvidersError(res.error || 'Could not load providers from station.');
			}
		} catch (error) {
			if (!isCurrent()) return;
			setStationProviders([]);
			setStationProvidersError(
				error instanceof Error ? error.message : 'Could not load providers from station.'
			);
		} finally {
			if (isCurrent()) {
				setStationProvidersLoading(false);
			}
		}
	}, []);

	const loadStationModels = React.useCallback(
		async (remoteId: string, providerId: string, refresh = false) => {
			const seq = ++stationModelsSeqRef.current;
			const isCurrent = () =>
				seq === stationModelsSeqRef.current && targetStationRef.current === remoteId;
			const api = getStationFederationBridge();
			if (!api?.listModels || !providerId) return;
			if (!refresh && stationModels[providerId]?.length) {
				if (isCurrent()) setStationLoadingModels({});
				return;
			}
			if (!isCurrent()) return;
			setStationLoadingModels({ [providerId]: true });
			try {
				const res = await api.listModels({ remoteId }, providerId, refresh);
				if (!isCurrent()) return;
				if (res.ok) {
					setStationModels((prev) => ({ ...prev, [providerId]: res.models }));
				}
			} catch (error) {
				if (!isCurrent()) return;
				logger.warn(
					`Failed to load models on station ${remoteId} for ${providerId}:`,
					undefined,
					error
				);
			} finally {
				if (isCurrent()) {
					setStationLoadingModels((prev) => ({ ...prev, [providerId]: false }));
				}
			}
		},
		[stationModels]
	);

	const handleTargetMachineChange = React.useCallback(
		(nextRemoteId: string) => {
			if (nextRemoteId === selectedStationRemoteId) return;
			agentLoadSequence.current++;
			stationProvidersSeqRef.current++;
			stationModelsSeqRef.current++;
			targetStationRef.current = nextRemoteId;
			resetDraftOnTargetChange();
			setSelectedStationRemoteId(nextRemoteId);
			if (!nextRemoteId) {
				void loadAgents(undefined, undefined);
			} else {
				initialSeedPending.current = false;
				setLoading(false);
			}
		},
		[selectedStationRemoteId, resetDraftOnTargetChange]
	);

	const isStationFormValid = useMemo(() => {
		if (!isOpen || !isStationTarget || !targetStation) return false;
		if (stationProvidersLoading || stationCreating) return false;
		const provider = stationProviders.find((candidate) => candidate.id === selectedAgent);
		return Boolean(
			selectedAgent && provider?.available && workingDir.trim() && instanceName.trim()
		);
	}, [
		isOpen,
		isStationTarget,
		targetStation,
		stationProvidersLoading,
		stationCreating,
		stationProviders,
		selectedAgent,
		workingDir,
		instanceName,
	]);

	const handleCreateOnStation = React.useCallback(async () => {
		if (!isStationFormValid || !selectedStationRemoteId) return;
		const api = getStationFederationBridge();
		if (!api?.createAgent) {
			const message = 'Creating agents on a station is unavailable.';
			setStationCreateError(message);
			notifyToast({ color: 'red', title: 'Could not create agent', message });
			return;
		}
		const targetId = selectedStationRemoteId;
		setStationCreating(true);
		setStationCreateError(null);
		try {
			const input: AgentCreateInput = {
				name: instanceName.trim(),
				provider: selectedAgent,
				cwd: workingDir.trim(),
				...(stationModel.trim() ? { model: stationModel.trim() } : {}),
				...(nudgeMessage.trim() ? { nudgeMessage: nudgeMessage.trim() } : {}),
				...(newSessionMessage.trim() ? { newSessionMessage: newSessionMessage.trim() } : {}),
			};
			const res = await api.createAgent({ remoteId: targetId }, input);
			if (targetStationRef.current !== targetId) return;
			if (res.ok) {
				resetDraftOnTargetChange();
				setInstanceName('');
				setNudgeMessage('');
				setNewSessionMessage('');
				onClose();
			} else {
				const message = res.error || 'Could not create agent on station.';
				setStationCreateError(message);
				notifyToast({ color: 'red', title: 'Could not create agent', message });
			}
		} catch (error) {
			if (targetStationRef.current !== targetId) return;
			const message = error instanceof Error ? error.message : 'Could not create agent on station.';
			setStationCreateError(message);
			notifyToast({ color: 'red', title: 'Could not create agent', message });
		} finally {
			setStationCreating(false);
		}
	}, [
		isStationFormValid,
		selectedStationRemoteId,
		instanceName,
		selectedAgent,
		workingDir,
		stationModel,
		nudgeMessage,
		newSessionMessage,
		resetDraftOnTargetChange,
		onClose,
	]);

	// Handle keyboard shortcuts via window listener (Modal stops propagation on its backdrop)
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			// The folder picker sits above this modal and owns the keyboard while it is open.
			if (usePathPickerStore.getState().request) return;
			// Handle Cmd+O for folder picker (local / SSH only - never for remote stations)
			if ((e.key === 'o' || e.key === 'O') && (e.metaKey || e.ctrlKey)) {
				if (isStationTarget) return;
				e.preventDefault();
				void handleSelectFolder();
				return;
			}
			// Handle Cmd+Enter or Cmd+S for creating agent
			if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key === 's') && !e.shiftKey) {
				if (isImeComposing(e)) return;
				e.preventDefault();
				if (isStationTarget) {
					if (isStationFormValid) {
						void handleCreateOnStation();
					}
				} else if (isFormValid) {
					handleCreate();
				}
			}
		},
		{ enabled: isOpen, capture: true }
	);

	// Sort agents: supported first, then coming soon at the bottom. Each bucket is
	// alphabetical by the name the row renders, matching the wizard's tile strip
	// and the Group Chat moderator dropdown.
	const sortedAgents = useMemo(() => {
		const byName = (a: AgentConfig, b: AgentConfig) => a.name.localeCompare(b.name);
		const visible = agents.filter((a) => !a.hidden);
		const supported = visible.filter((a) => SUPPORTED_AGENTS.includes(a.id)).sort(byName);
		const comingSoon = visible.filter((a) => !SUPPORTED_AGENTS.includes(a.id)).sort(byName);
		return [...supported, ...comingSoon];
	}, [agents]);

	// The rows the picker draws. Same rule as the wizard's tile strip: hide what
	// this machine cannot run, unless asked, and never filter down to nothing.
	const visibleAgents = useMemo(
		() =>
			filterToAvailableProviders(
				sortedAgents,
				(agent) => SUPPORTED_AGENTS.includes(agent.id) && canStartProvider(agent),
				showAllProviders,
				(agent) => agent.id === selectedAgent
			),
		[sortedAgents, showAllProviders, selectedAgent]
	);

	// Counted over ALL supported providers, not the filtered rows - a count that
	// shrank with the list would read "4 of 4" and answer nothing.
	const providerCounts = useMemo(() => {
		const supported = sortedAgents.filter((agent) => SUPPORTED_AGENTS.includes(agent.id));
		return {
			total: supported.length,
			available: supported.filter(canStartProvider).length,
		};
	}, [sortedAgents]);

	// The counts describe whichever machine detection probed, so name that machine
	// rather than claiming "locally" while an SSH remote is selected.
	const providerLocation = useMemo(() => providerLocationLabel(sshRemoteHost), [sshRemoteHost]);

	// Effects - load agents and optionally pre-fill from source session
	// Dependency uses sourceSession?.id (not the full object) so unrelated
	// `sessions` store updates don't re-fire pre-fill and clobber what the
	// user has typed (issue #827).
	useEffect(() => {
		if (isOpen) {
			const initialStationRemoteId = !sourceSession
				? (targetStationRemoteIdProp ??
					modalTargetStationRemoteId ??
					// Beside a headless host, this computer's agents are the host's.
					(attachedToHost ? LOCAL_HOST_STATION_ID : ''))
				: '';
			stationProvidersSeqRef.current++;
			stationModelsSeqRef.current++;
			targetStationRef.current = initialStationRemoteId;
			setSelectedStationRemoteId(initialStationRemoteId);
			if (initialStationRemoteId) {
				agentLoadSequence.current++;
				resetDraftOnTargetChange();
				setSelectedGroupId('');
				initialSeedPending.current = false;
				setLoading(false);
				return () => {
					agentLoadSequence.current++;
					stationProvidersSeqRef.current++;
					stationModelsSeqRef.current++;
				};
			}
			// A folder on an SSH remote ("New Agent Here" in an SSH or hosted agent's
			// Files panel) seeds an agent on that remote, as a local folder seeds a
			// local one. Set before detection so the providers are probed there.
			const seedSshRemoteId = !sourceSession && presetSshRemoteId ? presetSshRemoteId : undefined;
			if (seedSshRemoteId) {
				setAgentSshRemoteConfigs({ _pending_: { enabled: true, remoteId: seedSshRemoteId } });
			}
			// Pass sourceSession to loadAgents to handle pre-fill AFTER agents are loaded
			// This prevents the race condition where loadAgents would overwrite pre-filled values
			loadAgents(sourceSession, seedSshRemoteId);
			// Keep all agents collapsed by default, or expand when duplicating to show custom config
			if (sourceSession) {
				setExpandedAgent(sourceSession.toolType);
			} else {
				setExpandedAgent(null);
			}
			// Reset warning acknowledgment when modal opens
			setDirectoryWarningAcknowledged(false);
			// Seed group selection: duplicate inherits source's group; otherwise
			// honor any presetGroupId from the caller.
			setSelectedGroupId(sourceSession?.groupId ?? presetGroupId ?? '');
			// Seed the working directory from the caller (e.g. "New Agent Here" on a
			// folder in the Files panel). Skipped when duplicating - loadAgents fills
			// the working dir from the source session instead. The folder's basename
			// is a sensible default name, and both fields stay editable.
			if (!sourceSession && presetWorkingDir) {
				handleWorkingDirChange(presetWorkingDir);
				setInstanceName(getBasename(presetWorkingDir));
			}
		} else {
			setReadyDraftSource(undefined);
			targetStationRef.current = '';
			setSelectedStationRemoteId('');
			setStationCreateError(null);
		}
		return () => {
			agentLoadSequence.current++;
			stationProvidersSeqRef.current++;
			stationModelsSeqRef.current++;
		};
	}, [
		isOpen,
		sourceSession?.id,
		presetGroupId,
		presetWorkingDir,
		presetSshRemoteId,
		targetStationRemoteIdProp,
		modalTargetStationRemoteId,
		attachedToHost,
		handleWorkingDirChange,
		resetDraftOnTargetChange,
	]);

	// Fetch remote providers whenever a connected Station is targeted.
	useEffect(() => {
		if (!isOpen || !isStationTarget || !selectedStationRemoteId) return;
		void loadStationProviders(selectedStationRemoteId);
	}, [isOpen, isStationTarget, selectedStationRemoteId, loadStationProviders]);

	// Fetch models for the chosen provider on the targeted Station.
	useEffect(() => {
		if (!isOpen || !isStationTarget || !selectedStationRemoteId || !selectedAgent) return;
		setStationModel('');
		void loadStationModels(selectedStationRemoteId, selectedAgent, false);
	}, [isOpen, isStationTarget, selectedStationRemoteId, selectedAgent]);

	// Load SSH remote configurations independently of agent detection
	// This ensures SSH remotes are available even if agent detection fails
	useEffect(() => {
		if (isOpen) {
			const loadSshConfigs = async () => {
				try {
					const sshConfigsResult = await window.maestro.sshRemote.getConfigs();
					if (sshConfigsResult.success && sshConfigsResult.configs) {
						setSshRemotes(sshConfigsResult.configs);
					}
				} catch (sshError) {
					logger.error('Failed to load SSH remote configs:', undefined, sshError);
				}
			};
			loadSshConfigs();
		}
	}, [isOpen]);

	// Transfer pending SSH config to selected agent automatically
	// This ensures SSH config is preserved when agent is auto-selected or manually clicked
	useEffect(() => {
		if (
			selectedAgent &&
			agentSshRemoteConfigs['_pending_'] &&
			!agentSshRemoteConfigs[selectedAgent]
		) {
			setAgentSshRemoteConfigs((prev) => ({
				...prev,
				[selectedAgent]: prev['_pending_'],
			}));
		}
	}, [selectedAgent, agentSshRemoteConfigs]);

	// Track the current SSH remote ID for re-detection
	// Uses _pending_ key when no agent is selected, which is the shared SSH config
	const currentSshRemoteId = useMemo(() => {
		const config = agentSshRemoteConfigs['_pending_'] || agentSshRemoteConfigs[selectedAgent];
		return config?.enabled ? config.remoteId : null;
	}, [agentSshRemoteConfigs, selectedAgent]);

	// Track initial load to avoid re-running on first mount
	const initialLoadDoneRef = useRef(false);
	const lastSshRemoteIdRef = useRef<string | null | undefined>(undefined);

	// Re-detect agents when SSH remote selection changes
	// This allows users to see which agents are available on remote vs local
	useEffect(() => {
		// Skip if modal not open or creating directly on a Federation Station
		if (!isOpen || isStationTarget) {
			initialLoadDoneRef.current = false;
			lastSshRemoteIdRef.current = undefined;
			return;
		}

		// Skip the initial load (handled by the isOpen effect above)
		if (!initialLoadDoneRef.current) {
			initialLoadDoneRef.current = true;
			lastSshRemoteIdRef.current = currentSshRemoteId;
			return;
		}

		// Initial seeding may reset a previous draft's SSH choice; let that load finish
		// before re-detecting, otherwise it cancels its own getConfig responses.
		if (initialSeedPending.current) return;

		// Only re-detect if the SSH remote ID actually changed
		if (lastSshRemoteIdRef.current === currentSshRemoteId) {
			return;
		}

		lastSshRemoteIdRef.current = currentSshRemoteId;

		// Re-run agent detection with the new SSH remote ID
		loadAgents(undefined, currentSshRemoteId ?? undefined, true);
	}, [isOpen, isStationTarget, currentSshRemoteId, loading]);

	if (!isOpen) return null;

	const showTargetMachineSelector =
		!sourceSession && (connectedStations.length > 0 || isStationTarget);
	const stationModelList = selectedAgent ? (stationModels[selectedAgent] ?? []) : [];
	const stationModelsBusy = selectedAgent ? !!stationLoadingModels[selectedAgent] : false;

	return (
		<Modal
			theme={theme}
			title="Create New Agent"
			subtitle={isStationTarget && targetStation ? `on ${targetStation.name}` : undefined}
			priority={MODAL_PRIORITIES.NEW_INSTANCE}
			onClose={onClose}
			width={600}
			initialFocusRef={nameInputRef}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={isStationTarget ? () => void handleCreateOnStation() : handleCreate}
					confirmLabel={
						isStationTarget && stationCreating
							? `Creating agent on ${targetStation?.name ?? 'Station'}...`
							: 'Create Agent'
					}
					confirmDisabled={isStationTarget ? !isStationFormValid : !isFormValid}
				/>
			}
		>
			<div className="space-y-5">
				{/* Target Machine Selector - shown when at least one connected Station exists */}
				{showTargetMachineSelector && (
					<div className="w-full">
						<label
							htmlFor="target-machine-select"
							className="flex items-center gap-1.5 text-xs font-bold opacity-70 uppercase mb-2"
							style={{ color: theme.colors.textMain }}
						>
							<Network className="w-3.5 h-3.5" />
							<span>Target Machine</span>
						</label>
						<ThemedSelect
							id="target-machine-select"
							theme={theme}
							aria-label="Target Machine"
							disabled={stationCreating}
							value={selectedStationRemoteId}
							onChange={handleTargetMachineChange}
							options={[
								...(attachedToHost ? [] : [{ value: '', label: 'This Computer' }]),
								...connectedStations.map((peer) => ({
									value: peer.remoteId,
									label: `${peer.name} (${stationTransportBadge(peer)})`,
								})),
								...(isStationTarget && !targetStation
									? [
											{
												value: selectedStationRemoteId,
												label: `${selectedStationRemoteId} (Offline)`,
											},
										]
									: []),
							]}
						/>
						{isStationTarget && !targetStation && (
							<p className="text-xs mt-1.5" style={{ color: theme.colors.warning }}>
								This station is currently offline. Reconnect or choose another machine.
							</p>
						)}
					</div>
				)}

				{/* Agent Name */}
				<FormInput
					ref={nameInputRef}
					id="agent-name-input"
					theme={theme}
					label="Agent Name"
					value={instanceName}
					onChange={setInstanceName}
					placeholder=""
					error={
						!isStationTarget && validation.errorField === 'name' ? validation.error : undefined
					}
					heightClass="p-2"
				/>

				{/* Agent Group - local computer only */}
				{!isStationTarget && groups.length > 0 && (
					<div className="w-full">
						<label
							htmlFor="agent-group-select"
							className="block text-xs font-bold opacity-70 uppercase mb-2"
							style={{ color: theme.colors.textMain }}
						>
							Agent Group
						</label>
						<ThemedSelect
							id="agent-group-select"
							theme={theme}
							value={selectedGroupId}
							onChange={setSelectedGroupId}
							aria-label="Agent Group"
							options={[
								{ value: '', label: 'No Group (Ungrouped)' },
								...groups.map((g) => ({
									value: g.id,
									label: `${g.emoji} ${g.name}`.trim(),
								})),
							]}
						/>
					</div>
				)}

				{/* Agent Selection: Station remote providers OR local AgentPickerGrid */}
				{isStationTarget ? (
					<div className="space-y-4">
						<div className="space-y-2">
							<div className="flex items-center justify-between gap-2">
								<label
									className="block text-xs font-bold opacity-70 uppercase"
									style={{ color: theme.colors.textMain }}
								>
									Provider on {targetStation?.name ?? 'Station'}
								</label>
								<button
									type="button"
									disabled={stationProvidersLoading || !targetStation}
									onClick={() => void loadStationProviders(selectedStationRemoteId)}
									className="px-2 py-1 rounded border text-xs flex items-center gap-1 hover:bg-white/5 transition-colors disabled:opacity-50"
									style={{
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									{stationProvidersLoading ? (
										<Spinner icon={RefreshCw} size={12} decorative />
									) : (
										<RefreshCw className="w-3 h-3" />
									)}
									<span>Refresh</span>
								</button>
							</div>

							{stationProvidersLoading ? (
								<div
									className="flex items-center gap-2 p-3 rounded border text-sm"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
								>
									<Spinner size={16} decorative />
									<span>Loading providers from {targetStation?.name ?? 'station'}...</span>
								</div>
							) : stationProvidersError ? (
								<div
									className="p-3 rounded border text-xs"
									style={{
										backgroundColor: `${theme.colors.error}15`,
										borderColor: `${theme.colors.error}50`,
										color: theme.colors.error,
									}}
								>
									{stationProvidersError}
								</div>
							) : stationProviders.length === 0 ? (
								<p className="text-xs" style={{ color: theme.colors.textDim }}>
									No providers reported by this station.
								</p>
							) : (
								<div className="grid grid-cols-2 gap-2">
									{stationProviders.map((provider) => {
										const isSelected = selectedAgent === provider.id;
										return (
											<button
												key={provider.id}
												type="button"
												disabled={!provider.available}
												onClick={() => setSelectedAgent(provider.id)}
												className="px-3 py-2 rounded border text-left transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
												style={{
													backgroundColor: isSelected
														? `${theme.colors.accent}20`
														: theme.colors.bgMain,
													borderColor: isSelected ? theme.colors.accent : theme.colors.border,
													color: theme.colors.textMain,
												}}
											>
												<div className="flex items-center justify-between gap-2">
													<span className="text-sm font-medium truncate">{provider.name}</span>
													<span
														className="text-2xs shrink-0"
														style={{
															color: provider.available
																? theme.colors.success
																: theme.colors.textDim,
														}}
													>
														{provider.available ? 'Available' : 'Unavailable'}
													</span>
												</div>
												{(provider.version || provider.unavailableReason) && (
													<div
														className="text-2xs truncate mt-0.5"
														style={{ color: theme.colors.textDim }}
													>
														{provider.available ? provider.version : provider.unavailableReason}
													</div>
												)}
											</button>
										);
									})}
								</div>
							)}
						</div>

						{selectedAgent && (
							<div className="space-y-1.5">
								<div className="flex items-center justify-between gap-2">
									<label
										htmlFor="station-model-input"
										className="block text-xs font-bold opacity-70 uppercase"
										style={{ color: theme.colors.textMain }}
									>
										Model (Optional)
									</label>
									<button
										type="button"
										disabled={stationModelsBusy || !targetStation}
										onClick={() =>
											void loadStationModels(selectedStationRemoteId, selectedAgent, true)
										}
										className="px-2 py-0.5 rounded border text-2xs flex items-center gap-1 hover:bg-white/5 transition-colors disabled:opacity-50"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
									>
										{stationModelsBusy ? (
											<Spinner icon={RefreshCw} size={12} decorative />
										) : (
											<RefreshCw className="w-3 h-3" />
										)}
										<span>Refresh models</span>
									</button>
								</div>
								{stationModelList.length > 0 ? (
									<ThemedSelect
										id="station-model-input"
										theme={theme}
										aria-label="Station Model"
										value={stationModel}
										onChange={setStationModel}
										options={[
											{ value: '', label: 'Station default' },
											...stationModelList.map((m) => ({ value: m, label: m })),
										]}
									/>
								) : (
									<FormInput
										id="station-model-input"
										theme={theme}
										value={stationModel}
										onChange={setStationModel}
										placeholder={
											stationModelsBusy
												? 'Loading models from station...'
												: 'Leave blank for station default'
										}
										monospace
										heightClass="p-2"
									/>
								)}
							</div>
						)}

						{/* Remote Working Directory (text input only - never opens local hub OS folder picker) */}
						<FormInput
							id="station-working-dir-input"
							theme={theme}
							label={`Working Directory on ${targetStation?.name ?? 'Station'}`}
							value={workingDir}
							onChange={handleWorkingDirChange}
							placeholder="/path/to/project"
							monospace
							heightClass="p-2"
						/>

						{stationCreating && (
							<div
								className="flex items-center gap-2 p-2.5 rounded border text-xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								<Spinner size={14} color={theme.colors.accent} decorative />
								<span>Creating agent on {targetStation?.name ?? 'Station'}...</span>
							</div>
						)}

						{stationCreateError && (
							<div
								className="p-2.5 rounded border text-xs"
								style={{
									backgroundColor: `${theme.colors.error}15`,
									borderColor: `${theme.colors.error}50`,
									color: theme.colors.error,
								}}
							>
								{stationCreateError}
							</div>
						)}
					</div>
				) : (
					<>
						<AgentPickerGrid
							theme={theme}
							loading={loading}
							sshConnectionError={sshConnectionError}
							visibleAgents={visibleAgents}
							availableProviderCount={providerCounts.available}
							totalProviderCount={providerCounts.total}
							providerLocationLabel={providerLocation}
							showAllProviders={showAllProviders}
							onShowAllProvidersChange={setShowAllProviders}
							selectedAgent={selectedAgent}
							expandedAgent={expandedAgent}
							refreshingAgent={refreshingAgent}
							debugInfo={debugInfo}
							customAgentPaths={customAgentPaths}
							customAgentArgs={customAgentArgs}
							customAgentEnvVars={customAgentEnvVars}
							enableMaestroPByAgent={enableMaestroPByAgent}
							maestroPModeByAgent={maestroPModeByAgent}
							maestroPPathByAgent={maestroPPathByAgent}
							detectedMaestroPPath={detectedMaestroPPath}
							agentConfigs={agentConfigs}
							availableModels={{ ...availableModels, grok: grokOptions.models }}
							loadingModels={{ ...loadingModels, grok: !!grokRequest && !grokOptions.loaded }}
							onAgentSelect={(agentId) => setSelectedAgent(agentId)}
							onAgentExpand={(agentId) => setExpandedAgent(agentId)}
							onRefreshAgent={handleRefreshAgent}
							onDismissDebug={() => setDebugInfo(null)}
							onCustomPathChange={(agentId, value) => {
								setCustomAgentPaths((prev) => ({ ...prev, [agentId]: value }));
							}}
							onCustomArgsChange={(agentId, value) => {
								setCustomAgentArgs((prev) => ({ ...prev, [agentId]: value }));
							}}
							onEnableMaestroPChange={(agentId, value) => {
								setEnableMaestroPByAgent((prev) => ({ ...prev, [agentId]: value }));
							}}
							onMaestroPModeChange={(agentId, value) => {
								setMaestroPModeByAgent((prev) => ({ ...prev, [agentId]: value }));
							}}
							onMaestroPPathChange={(agentId, value) => {
								setMaestroPPathByAgent((prev) => ({ ...prev, [agentId]: value }));
							}}
							onEnvVarKeyChange={(agentId, oldKey, newKey, value) => {
								const currentVars = { ...customAgentEnvVars[agentId] };
								delete currentVars[oldKey];
								currentVars[newKey] = value;
								setCustomAgentEnvVars((prev) => ({
									...prev,
									[agentId]: currentVars,
								}));
							}}
							onEnvVarValueChange={(agentId, key, value) => {
								setCustomAgentEnvVars((prev) => ({
									...prev,
									[agentId]: {
										...prev[agentId],
										[key]: value,
									},
								}));
							}}
							onEnvVarRemove={(agentId, key) => {
								const currentVars = { ...customAgentEnvVars[agentId] };
								delete currentVars[key];
								setCustomAgentEnvVars((prev) => ({ ...prev, [agentId]: currentVars }));
							}}
							onEnvVarAdd={(agentId) => {
								setCustomAgentEnvVars((prev) => ({
									...prev,
									[agentId]: withBlankEnvVarRow(prev[agentId] ?? {}),
								}));
							}}
							onEnvVarsReplace={(agentId, vars) => {
								setCustomAgentEnvVars((prev) => {
									const newVars = { ...prev };
									if (Object.keys(vars).length > 0) {
										newVars[agentId] = vars;
									} else {
										delete newVars[agentId];
									}
									return newVars;
								});
							}}
							onConfigChange={(agentId, key, value) => {
								setAgentConfigs((prev) => ({
									...prev,
									[agentId]: {
										...prev[agentId],
										[key]: value,
									},
								}));
							}}
							onConfigBlur={() => {
								// Draft edits belong to onCreate, never the provider's shared defaults.
							}}
							onRefreshModels={(agentId) => loadModelsForAgent(agentId, true)}
							onTransferPendingSshConfig={(agentId) => {
								setAgentSshRemoteConfigs((prev) => {
									const pendingConfig = prev['_pending_'];
									if (pendingConfig && !prev[agentId]) {
										return {
											...prev,
											[agentId]: pendingConfig,
										};
									}
									return prev;
								});
							}}
							onLoadModelsForAgent={(agentId) => loadModelsForAgent(agentId)}
							dynamicOptions={{
								...dynamicOptions,
								grok: {
									[getEffortConfigKey(agents.find((a) => a.id === 'grok'))]: grokOptions.efforts,
								},
							}}
							loadingDynamicOptions={{
								...loadingDynamicOptions,
								grok: !!grokRequest && !grokOptions.loaded,
							}}
							onLoadDynamicOptionsForAgent={loadDynamicOptionsForAgent}
							codexAutoResetByAgent={codexAutoResetByAgent}
							onCodexAutoResetChange={(agentId, value) =>
								setCodexAutoResetByAgent((prev) => ({ ...prev, [agentId]: value }))
							}
							codexTransportByAgent={codexTransportByAgent}
							onCodexTransportChange={(agentId, value) =>
								setCodexTransportByAgent((prev) => ({ ...prev, [agentId]: value }))
							}
							harnessControlModeByAgent={harnessControlModeByAgent}
							onHarnessControlModeChange={(agentId, value) =>
								setHarnessControlModeByAgent((prev) => ({ ...prev, [agentId]: value }))
							}
							cyberAccessProgramByAgent={cyberAccessProgramByAgent}
							onCyberAccessProgramChange={(agentId, value) =>
								setCyberAccessProgramByAgent((prev) => ({ ...prev, [agentId]: value }))
							}
							codexModelAccess={codexModelAccess}
							acpPresetId={acpPresetId}
							onAcpPresetChange={setAcpPresetId}
							commandRemoteId={browseRemoteId}
						/>

						{expandedAgent === 'grok' && (
							<p className="text-xs" style={{ color: theme.colors.textDim }}>
								{grokOptions.modelStatus !== 'discovered' &&
									'Model discovery unavailable for this configuration; enter a model manually. '}
								{grokOptions.effortStatus !== 'discovered' &&
									'Effort discovery unavailable; enter an effort manually. '}
								Configured values are preserved.
							</p>
						)}

						{/* Agent Resilience: auto-retry toggles (default ON). Sits directly
						    under the agent provider per design. */}
						{selectedAgent && (
							<AgentResilienceSection
								theme={theme}
								retryOnAvailabilityErrors={retryAvailabilityByAgent[selectedAgent] ?? true}
								retryOnTokenExhaustion={retryTokenByAgent[selectedAgent] ?? true}
								onChangeAvailability={(value) =>
									setRetryAvailabilityByAgent((prev) => ({ ...prev, [selectedAgent]: value }))
								}
								onChangeTokenExhaustion={(value) =>
									setRetryTokenByAgent((prev) => ({ ...prev, [selectedAgent]: value }))
								}
							/>
						)}

						{/* Working Directory */}
						<FormInput
							theme={theme}
							label="Working Directory"
							value={workingDir}
							onChange={handleWorkingDirChange}
							placeholder="Select directory..."
							error={validation.errorField === 'directory' ? validation.error : undefined}
							monospace
							heightClass="p-2"
							addon={
								<button
									onClick={handleSelectFolder}
									className="p-2 rounded border transition-colors row-hover"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									title={`Browse folders (${formatShortcutKeys(['Meta', 'o'])})`}
								>
									<Folder className="w-5 h-5" />
								</button>
							}
						/>

						{/* Path status, drawn the same way for a local and a remote directory */}
						{workingDir.trim() && (
							<RemotePathStatus
								theme={theme}
								validation={isSshRemoteUnresolved ? UNRESOLVED_PATH_STATUS : remotePathValidation}
							/>
						)}

						{/* Git repo hint - offer to `git init` when the selected dir isn't a repo */}
						{workingDir.trim() && gitRepoStatus === 'not-repo' && (
							<div
								className="flex items-center gap-3 p-3 rounded border"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
								}}
							>
								<div className="flex-1">
									<p className="text-sm" style={{ color: theme.colors.textMain }}>
										Not a Git repository
									</p>
									{initRepoError && (
										<p className="text-xs mt-1" style={{ color: theme.colors.error }}>
											{initRepoError}
										</p>
									)}
								</div>
								<button
									type="button"
									onClick={handleInitRepo}
									disabled={isInitializingRepo}
									className="text-xs px-3 py-1.5 rounded border transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2"
									style={{
										backgroundColor: 'transparent',
										borderColor: theme.colors.accent,
										color: theme.colors.accent,
										opacity: isInitializingRepo ? 0.6 : 1,
										cursor: isInitializingRepo ? 'wait' : 'pointer',
										['--tw-ring-color' as any]: theme.colors.accent,
										['--tw-ring-offset-color' as any]: theme.colors.bgMain,
									}}
								>
									{isInitializingRepo ? 'Initializing…' : 'Initialize as Git Repository'}
								</button>
							</div>
						)}

						{/* Directory Warning with Acknowledgment */}
						{validation.warning && validation.warningField === 'directory' && (
							<div
								className="p-3 rounded border"
								style={{
									backgroundColor: theme.colors.warning + '15',
									borderColor: theme.colors.warning + '50',
								}}
							>
								<div className="flex items-start gap-2">
									<AlertTriangle
										className="w-4 h-4 flex-shrink-0 mt-0.5"
										style={{ color: theme.colors.warning }}
									/>
									<div className="flex-1">
										<p className="text-sm" style={{ color: theme.colors.textMain }}>
											{validation.warning}
										</p>
										<p className="text-xs mt-2" style={{ color: theme.colors.textDim }}>
											We recommend using a unique directory for each managed agent.
										</p>
										<label className="flex items-center gap-2 mt-3 cursor-pointer">
											<Checkbox
												theme={theme}
												checked={directoryWarningAcknowledged}
												onChange={setDirectoryWarningAcknowledged}
												color={theme.colors.warning}
											/>
											<span className="text-sm" style={{ color: theme.colors.textMain }}>
												I understand the risk and want to proceed
											</span>
										</label>
									</div>
								</div>
							</div>
						)}

						{/* Additional Directories: extra read/write grants beyond the working dir */}
						<AdditionalDirectoriesSection
							theme={theme}
							directories={additionalDirectories}
							onChange={setAdditionalDirectories}
							sshRemoteId={browseRemoteId}
							nativelyEnforced={
								!!agents.find((a) => a.id === selectedAgent)?.capabilities
									?.supportsAdditionalDirectories
							}
							wholeDirectoryOnly={isNativeOnlyProvider(selectedAgent)}
						/>

						{/* SSH Remote Execution - Top Level.
						    Always rendered, even when no remotes are configured, so the
						    "remote-controlled" toggle is reachable - it mirrors history
						    to the local project dir for a Maestro SSH'd into this
						    machine, independent of local SSH remote setup.
						    Uses '_pending_' key when no agent selected, transfers to
						    agent when selected. */}
						<SshRemoteSelector
							theme={theme}
							sshRemotes={sshRemotes}
							sshRemoteConfig={
								agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_']
							}
							onSshRemoteConfigChange={(config) => {
								setAgentSshRemoteConfigs((prev) => {
									const newConfigs: Record<string, AgentSshRemoteConfig> = {
										...prev,
										_pending_: config,
									};
									if (selectedAgent) {
										newConfigs[selectedAgent] = config;
									}
									return newConfigs;
								});
							}}
						/>
					</>
				)}

				{/* New Session Message */}
				<NudgeMessageField
					theme={theme}
					value={newSessionMessage}
					onChange={setNewSessionMessage}
					maxLength={NEW_SESSION_MESSAGE_MAX_LENGTH}
					label="New Session Message"
					description="This text is prefixed to your first message whenever a new session is created (not visible in chat)."
					placeholder="Instructions sent with the first message of every new session..."
					sizeKey="new-session-message"
				/>

				{/* Nudge Message */}
				<NudgeMessageField theme={theme} value={nudgeMessage} onChange={setNudgeMessage} />
			</div>
		</Modal>
	);
}
