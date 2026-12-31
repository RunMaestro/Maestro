import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Folder, AlertTriangle } from 'lucide-react';
import type {
	AdditionalDirectory,
	AgentConfig,
	Group,
	GroupAgentDefaults,
	PeerAccess,
	PeerAgent,
	ToolType,
	AITab,
} from '../../types';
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
import { isPairedStationRemoteId } from '../../../shared/executionTarget';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	pathPickerRemoteId,
	pickDirectory,
	UNRESOLVED_REMOTE_MESSAGE,
	usePathPickerStore,
} from '../../services/pathPicker';
import { validateNewSession } from '../../utils/sessionValidation';
import { isAdaptiveModeDefaultOn, resilienceEnabled } from '../../../shared/agentConstants';
import { normalizeAdditionalDirectories } from '../../../shared/additionalDirectories';
import {
	normalizePeerAgents,
	peerGrantAccessMap,
	withPeerGrant,
	type PeerGrantAccessMap,
	type PeerGrantField,
} from '../../../shared/peerAgents';
import {
	groupDefaultLabel,
	groupDefaultsCreateExtras,
	resolveGroupDefaultsSeed,
	type GroupDefaultKey,
	type GroupDefaultsSeed,
} from '../../../shared/groupAgentDefaults';
import { getBasename } from '../../../shared/formatters';
import { FormInput } from '../ui/FormInput';
import { Modal, ModalFooter } from '../ui/Modal';
import { ModalTabStrip, useModalTabs } from '../ui/ModalTabStrip';
import { ThemedSelect } from '../shared/ThemedSelect';
import { GatewayUrlField } from '../shared/GatewayUrlField';
import {
	AGENT_FORM_TAB_IDS,
	AgentModelSection,
	buildAgentSettingsTabs,
	ProviderEnvironmentSection,
	firstTabWithError,
	GeneralTab,
	ModelsTab,
	PeersTab,
	ProviderTab,
	RunsOnChip,
	SshTab,
} from '../AgentSettings';
import { parseGatewayUrlEdit } from '../../../shared/local-models/gateway';
import {
	agentRunOnSupport,
	isRunOnSourceTarget,
	parseRunOnTarget,
	RUN_ON_GATEWAY_SKIPPED_REASON,
	type RunOnSourceTarget,
	type RunOnTarget,
} from '../../../shared/local-models/run-on';
import { TOKEN_PROXY_NAME } from '../../../shared/local-models/token-proxy';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { getModalActions, selectModalData, useModalStore } from '../../stores/modalStore';
import { notifyToast } from '../../stores/notificationStore';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { addHostedAgent } from '../../services/hostedAgents';
import type { HostedAgentListing } from '../../../shared/federationCommands';
import { useAddableHostedAgents, useReachPeerOnPick } from '../../hooks/federation/useAgentLift';
import { withSshRemoteChoice } from '../shared/SshRemoteSelector';
import { HostAgentPicker } from './HostAgentPicker';
import { StationAgentForm, TargetMachineSelect } from './StationAgentForm';
import { Spinner } from '../ui/Spinner';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { isImeComposing } from '../../utils/ime';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type { AgentDebugInfo, AgentSeed, NewInstanceModalProps } from './types';
import { SUPPORTED_AGENTS } from './types';
import { useRemotePathValidation } from '../../hooks/agent/useRemotePathValidation';
import { usePeerFleet } from '../../hooks/agent/usePeerFleet';
import { RemotePathStatus } from './RemotePathStatus';
import type { RemotePathValidationState } from './types';
import { AgentPickerGrid } from './AgentPickerGrid';
import { GroupSeedBanner } from './GroupSeedBanner';
import { sshRemoteConfigToForm } from '../GroupSettingsModal/groupDefaultsForm';
import {
	filterToAvailableProviders,
	providerLocationLabel,
} from '../../utils/providerAvailability';
import { logger } from '../../utils/logger';
import { isCodexTransport, type CodexTransport } from '../../../shared/codexTransport';
import type { HarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { getEffortConfigKey, readEffortFromConfig } from '../../utils/agentEffort';
import { gitService } from '../../services/git';
import { withBlankEnvVarRow } from '../../../shared/envVarCatalog';
import { buildDuplicateAgentInput } from '../../../shared/newAgentRecord';
import { useAgentModelEffortOptions } from '../../hooks/agent/useAgentModelEffortOptions';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import {
	EMPTY_AUTO_DRIVE,
	parseAutoDriveSettings,
	type AutoDriveSettings,
} from '../../../shared/autoDrive';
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

/**
 * NewInstanceModal - the New Agent form.
 *
 * The form is tabbed (General, Provider, Models, Peers, SSH; see
 * `AgentSettings/`). Every piece of state stays here: the panels only draw it.
 * Only the active panel is rendered, so Tab never walks into a hidden one. It
 * always opens on General, where the name is the first thing to type.
 *
 * The form can open pre-filled from one of two seeds: an agent being duplicated
 * (`sourceSession`), or the defaults of the group the agent is created in
 * (`presetGroupId`). A group's defaults are copy-at-create: they are read once,
 * as the modal opens, and the banner above the tabs says where the values came
 * from.
 *
 * Target Machine moves the whole creation to a connected Federation station: the host makes and
 * owns the agent, so `StationAgentForm` replaces the tabs, and nothing local is detected or checked.
 */
export function FullNewInstanceModal({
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
	// Peer Agents: the explicit rows and the two grants. An absent grant is off.
	const [peerAgents, setPeerAgents] = useState<PeerAgent[]>([]);
	const [peerDescription, setPeerDescription] = useState('');
	const [peerGrantMap, setPeerGrantMap] = useState<PeerGrantAccessMap>({});
	const setPeerGrant = useCallback(
		(field: PeerGrantField, access: PeerAccess | undefined) =>
			setPeerGrantMap((prev) => withPeerGrant(prev, field, access)),
		[]
	);
	const [instanceName, setInstanceName] = useState('');
	const [nudgeMessage, setNudgeMessage] = useState('');
	const [autoDrive, setAutoDrive] = useState<AutoDriveSettings>(EMPTY_AUTO_DRIVE);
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
	// Codex login keep-alive, per provider. Absent means the default (on).
	const [codexKeepAliveByAgent, setCodexKeepAliveByAgent] = useState<Record<string, boolean>>({});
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
	// Local Models gateway, per provider like the rest of the provider settings:
	// a URL typed for one provider is not carried onto another, whose base-URL
	// variable and route differ. Validated against the provider on create.
	const [gatewayUrlByAgent, setGatewayUrlByAgent] = useState<Record<string, string>>({});
	const [gatewayUrlError, setGatewayUrlError] = useState<string | undefined>(undefined);
	// Where the new agent's model runs. One value for the form, not one per
	// provider: a target names a source and a model, which every harness with a
	// recipe can use. A provider with none reads as Provider (`effectiveRunOn`).
	const [runOn, setRunOn] = useState<RunOnTarget>({ type: 'provider' });
	const [runOnError, setRunOnError] = useState<string | undefined>(undefined);
	// Set by a create attempt the form refused. From then on a required field
	// left empty shows its error, and its tab shows the dot.
	const [createAttempted, setCreateAttempted] = useState(false);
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
	// The group whose defaults filled this form, with the seed as it was resolved
	// when the modal opened. `null` for a blank form and for a duplicate.
	const [groupSeed, setGroupSeed] = useState<(GroupDefaultsSeed & { group: Group }) | null>(null);
	const seededFromGroup = groupSeed?.group ?? null;
	const localModelEndpoints = useSettingsStore((s) => s.localModelEndpoints);
	// The Peers tab counts the group selected here, so choosing a group on General
	// is what enables its group grant.
	const peerGroupId = selectedGroupId || undefined;
	const peerFleet = usePeerFleet(peerGroupId);

	// Federation: when "Runs on" is a host that runs agents the Left Bar does not
	// show yet, the form can add one of them ('host') instead of creating a new
	// agent there ('new'). Adding is `addHostedAgent()`, as for `maestro-cli
	// federation add`. With Federation off there are no listings, so none of
	// this shows.
	const addableHostAgents = useAddableHostedAgents();
	const presetSource = useModalStore(selectModalData('newInstance'))?.presetSource;
	const [hostSource, setHostSource] = useState<'host' | 'new'>('new');
	const [hostAgentRef, setHostAgentRef] = useState<string | null>(null);
	const [addingHostAgent, setAddingHostAgent] = useState(false);
	// Opened on the host source: choose the first host once the form's own load
	// is done, since that load resets the SSH choice.
	const hostPresetPendingRef = useRef(false);
	// The remote just picked in "Runs on" whose host was still being reached: its list opens once
	// the host answers, as it would have had the host been reachable at the pick.
	const awaitingHostListRef = useRef<string | null>(null);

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
	const targetStationRef = useRef<string>('');
	const stationProvidersSeqRef = useRef(0);
	const stationModelsSeqRef = useRef(0);
	// The SSH remote a group seed just switched on. The re-detection that follows
	// is the seed's own doing, and is the one pass that keeps the form.
	const seedSshRemoteIdRef = useRef<string | null>(null);
	// Each detection pass takes a number; a pass a later one replaced drops its results.
	const agentLoadSequence = useRef(0);
	// The initial seeding pass is in flight, so SSH re-detection waits for it.
	const initialSeedPending = useRef(false);
	/**
	 * The open's seeding finished (configs loaded, the draft marked ready). A first load that stops
	 * early (its SSH remote is offline) leaves this false, so the redetect for the next remote the
	 * user picks finishes the seeding instead of only refreshing availability.
	 */
	const initialSeedDone = useRef(false);
	/**
	 * The seed the open's seeding was started with (a duplicate's source or a group's defaults),
	 * and its kind, for a redetect that finishes it.
	 */
	const seedSource = useRef<{ source?: AgentSeed; seedKind?: 'copy' | 'defaults' }>({});

	// The one piece of form state the tabs own. No `rememberKey`: create always
	// starts on General.
	const { activeTab, setActiveTab } = useModalTabs({
		tabs: AGENT_FORM_TAB_IDS,
		initialTab: 'general',
		enabled: isOpen,
	});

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
	const loadAgents = async (
		requestedSource?: AgentSeed,
		sshRemoteId?: string,
		options: {
			/**
			 * What kind of seed `source` is. A `copy` (an agent being duplicated) is
			 * the whole truth: a provider setting it lacks is cleared in the form. A
			 * group's `defaults` are sparse: an absent one is no opinion, and the
			 * form keeps what it loaded for the provider.
			 */
			seedKind?: 'copy' | 'defaults';
			/**
			 * Refresh which providers the host can run and nothing else. Set for the
			 * re-detection a seed's own SSH remote causes, which must not replace
			 * the values the seed just put in the form.
			 */
			keepForm?: boolean;
			/**
			 * A host change: refresh which providers it can run and leave every
			 * draft value alone.
			 */
			redetect?: boolean;
		} = {}
	) => {
		// The agent is being created on a station: nothing on this computer is loaded for it.
		if (targetStationRef.current) return;
		const redetect = options.redetect === true;
		if (!redetect) {
			initialSeedDone.current = false;
			seedSource.current = { source: requestedSource, seedKind: options.seedKind };
		}
		// A redetect before the seeding finished picks the seeding up where it stopped.
		const resumingSeed = redetect && !initialSeedDone.current;
		let source = resumingSeed ? seedSource.current.source : requestedSource;
		const sparse = (resumingSeed ? seedSource.current.seedKind : options.seedKind) === 'defaults';
		// The draft this pass seeds, matched by Create before it will submit.
		const draftSourceId = (source as unknown as { id?: string } | undefined)?.id ?? null;
		// A copy's raw env: absence inherits the provider set, a map (an empty one
		// included, which clears an inherited account such as GROK_HOME) overrides.
		const rawSourceEnvVars = source?.customEnvVars;
		// A copy detects on its source's host. A legacy session may carry only an
		// observed SSH id; an enabled config with no resolved remote stays remote.
		const legacySshRemoteId = (source as unknown as { sshRemoteId?: string } | undefined)
			?.sshRemoteId;
		const sourceSshConfig: AgentSshRemoteConfig | undefined = sparse
			? undefined
			: (source?.sessionSshRemoteConfig ??
				(legacySshRemoteId ? { enabled: true, remoteId: legacySshRemoteId } : undefined));
		// A redetect names the remote the user picked (none: this machine); only an open's seeding
		// falls back to the source's.
		const selectedSshRemoteId = redetect
			? sshRemoteId
			: (sshRemoteId ??
				(sourceSshConfig?.enabled ? (sourceSshConfig.remoteId ?? undefined) : undefined));
		const sequence = ++agentLoadSequence.current;
		const isCurrentLocalLoad = () =>
			sequence === agentLoadSequence.current && !targetStationRef.current;
		if (!redetect) {
			initialSeedPending.current = true;
			setReadyDraftSource(undefined);
		}
		setLoading(true);
		setRefreshingAgent(null);
		setSshConnectionError(null);
		// The provider the seed's provider settings belong to. A seed with none
		// (a group default that names no provider) fills the fields the form does
		// not keep per provider, and its env vars, resilience flags and SSH remote
		// for every provider, so they hold whichever one the user picks.
		if (source && !sparse && source.toolType && source.name && source.cwd) {
			source = {
				...source,
				...buildDuplicateAgentInput({
					...source,
					toolType: source.toolType,
					name: source.name,
					cwd: source.cwd,
				}),
				toolType: source.toolType,
			};
		}
		const seedProvider = source?.toolType;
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
				if (!selectedSshRemoteId) setAgentSshRemoteConfigs({});
				setGatewayUrlByAgent({});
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

			// If duplicating, merge source session config values into loaded configs
			if (source && seedProvider) {
				const sourceConfig: Record<string, any> = { ...configs[seedProvider] };
				if (!sparse) {
					// A copy preserves inheritance, not a snapshot of today's provider defaults.
					sourceConfig.model = source.customModel ?? '';
				} else if (source.customModel) {
					sourceConfig.model = source.customModel;
				}
				if (source.customContextWindow) {
					sourceConfig.contextWindow = source.customContextWindow;
				}
				if (source.customProviderPath) {
					sourceConfig.providerPath = source.customProviderPath;
				}
				// Agents use either `effort` (Claude Code) or `reasoningEffort` (Codex,
				// Copilot-CLI, Factory Droid). Pick whichever key the source agent
				// actually defines so the value round-trips through the modal. A copy
				// carries an unset effort as unset rather than today's provider default.
				const sourceAgent = detectedAgents.find((a: AgentConfig) => a.id === seedProvider);
				if (!sparse) {
					delete sourceConfig.effort;
					delete sourceConfig.reasoningEffort;
					sourceConfig[getEffortConfigKey(sourceAgent)] = source.customEffort ?? '';
				} else if (source.customEffort) {
					sourceConfig[getEffortConfigKey(sourceAgent)] = source.customEffort;
				}
				configs[seedProvider] = sourceConfig;
			}

			if (!options.keepForm) {
				setAgentConfigs(configs);
				setCustomAgentPaths(paths);
				setCustomAgentArgs(args);
				setCustomAgentEnvVars(envVars);
			}

			// Select first available non-hidden agent (or source agent if duplicating)
			// (hidden agents like 'terminal' should never be auto-selected)
			if (seedProvider) {
				setSelectedAgent(seedProvider);
			} else if (!selectedSshRemoteId) {
				// Only auto-select on initial load, not on SSH remote re-detection
				const firstAvailable = detectedAgents.find((a: AgentConfig) => a.available && !a.hidden);
				if (firstAvailable) {
					setSelectedAgent(firstAvailable.id);
				}
			}

			// Pre-fill form fields AFTER agents are loaded (ensures no race condition)
			if (source) {
				// For an SSH agent the field must show the REMOTE directory the agent
				// actually runs in. A CLI-created agent (`create-agent --ssh-cwd`) keeps
				// a local placeholder in `cwd` and the real path in the override, so the
				// override is what the copy should start from. The value on screen is
				// then the single source for the new agent's cwd AND its override.
				const seedWorkingDir =
					(source.sessionSshRemoteConfig?.enabled &&
						source.sessionSshRemoteConfig.workingDirOverride) ||
					(source.cwd ?? source.projectRoot);
				// A directory the caller named ("New Agent Here") outranks a group's
				// default one: it is the more specific of the two.
				if (seedWorkingDir !== undefined && !(sparse && presetWorkingDir)) {
					handleWorkingDirChange(seedWorkingDir);
				}
				// Clone the grants, don't alias them - the rows are edited in place and
				// would otherwise mutate the source agent's persisted array.
				setAdditionalDirectories((source.additionalDirectories ?? []).map((d) => ({ ...d })));
				// The copy starts with the source's peer grants, cloned for the same reason.
				setPeerAgents((source.peerAgents ?? []).map((peer) => ({ ...peer })));
				setPeerDescription(source.peerDescription ?? '');
				setPeerGrantMap(peerGrantAccessMap(source));
				if (source.name !== undefined) {
					setInstanceName(sparse ? `${source.name} (Copy)` : source.name);
				}
				setNudgeMessage(source.nudgeMessage || '');
				setAutoDrive(parseAutoDriveSettings(source.autoDrive) ?? EMPTY_AUTO_DRIVE);
				setNewSessionMessage(source.newSessionMessage || '');

				// The copy runs on the same model. A stored target that cannot be read is
				// not copied: the copy starts on its provider's model.
				const sourceRunOn = parseRunOnTarget(source.runOn);
				setRunOn(sourceRunOn.ok ? sourceRunOn.target : { type: 'provider' });

				if (sparse) {
					// A group's env vars, resilience flags and SSH remote are not tied to
					// a provider, and the form keeps all three per provider. So they are
					// filled for every provider: a default that names no provider still
					// applies, and one that names a provider survives the user picking
					// another.
					const everyProvider = detectedAgents.map((a: AgentConfig) => a.id);
					const forEveryProvider = <Value,>(value: Value): Record<string, Value> =>
						Object.fromEntries(everyProvider.map((id: string) => [id, value]));
					const seedEnvVars = source.customEnvVars;
					if (seedEnvVars && Object.keys(seedEnvVars).length > 0) {
						// These become the agent's own variables, which replace the
						// provider set at launch. Do not copy unrelated provider values
						// (including account selectors) into the group's environment.
						setCustomAgentEnvVars(
							Object.fromEntries(everyProvider.map((id: string) => [id, { ...seedEnvVars }]))
						);
					}
					if (source.retryOnAvailabilityErrors !== undefined) {
						setRetryAvailabilityByAgent(
							forEveryProvider(resilienceEnabled(source.retryOnAvailabilityErrors))
						);
					}
					if (source.retryOnTokenExhaustion !== undefined) {
						setRetryTokenByAgent(
							forEveryProvider(resilienceEnabled(source.retryOnTokenExhaustion))
						);
					}
					// Under `_pending_` too, the key the SSH tab writes: the config then
					// follows the provider selection the way one chosen by hand does.
					const seedSsh = sshRemoteConfigToForm(source.sessionSshRemoteConfig);
					if (seedSsh) {
						setAgentSshRemoteConfigs((prev) => ({
							...prev,
							_pending_: seedSsh,
							...(seedProvider ? { [seedProvider]: seedSsh } : {}),
						}));
						// Turning the remote on makes the form detect providers on it.
						// That pass must not undo this one.
						if (seedSsh.enabled && seedSsh.remoteId) {
							seedSshRemoteIdRef.current = seedSsh.remoteId;
						}
					}
				}

				if (seedProvider) {
					// Pre-fill custom agent configuration, kept per provider. A copy
					// takes each value from its source, so an absent one clears the
					// form's. A group default with no path or args has no opinion, and
					// the form keeps the provider's own.
					if (!sparse || source.customPath !== undefined) {
						setCustomAgentPaths((prev) => ({
							...prev,
							[seedProvider]: source.customPath || '',
						}));
					}
					if (!sparse || source.customArgs !== undefined) {
						setCustomAgentArgs((prev) => ({
							...prev,
							[seedProvider]: source.customArgs || '',
						}));
					}
					if (!sparse) {
						setCustomAgentEnvVars((prev) => {
							const next = { ...prev };
							if (rawSourceEnvVars === undefined) delete next[seedProvider];
							else next[seedProvider] = { ...rawSourceEnvVars };
							return next;
						});
					}
					// Mirror the source agent's EXPLICIT Adaptive Mode choice so a duplicate
					// inherits it. When the source never configured a token source, leave the
					// entry unset so the duplicate falls through to the same default path as a
					// fresh agent (see agentEnableMaestroP below) instead of pinning a falsy
					// default as if it were an explicit "API" choice.
					setEnableMaestroPByAgent((prev) => {
						const next = { ...prev };
						if (source.enableMaestroP === undefined) {
							delete next[seedProvider];
						} else {
							next[seedProvider] = source.enableMaestroP;
						}
						return next;
					});
					setMaestroPModeByAgent((prev) => ({
						...prev,
						[seedProvider]: source.maestroPMode ?? 'dynamic',
					}));
					setMaestroPPathByAgent((prev) => ({
						...prev,
						[seedProvider]: source.maestroPPath || '',
					}));
					// Mirror the source agent's Agent Resilience toggles (default ON).
					if (!sparse) {
						setRetryAvailabilityByAgent((prev) => ({
							...prev,
							[seedProvider]: resilienceEnabled(source.retryOnAvailabilityErrors),
						}));
						setRetryTokenByAgent((prev) => ({
							...prev,
							[seedProvider]: resilienceEnabled(source.retryOnTokenExhaustion),
						}));
					}
					// Duplicating an agent carries its automatic-reset preference too, so a
					// copy does not silently start spending credits the original never did
					// (and vice versa).
					setCodexAutoResetByAgent((prev) => ({
						...prev,
						[seedProvider]: source.codexAutoResetOnExhaustion === true,
					}));
					setCodexKeepAliveByAgent((prev) => ({
						...prev,
						[seedProvider]: source.codexKeepAlive !== false,
					}));
					// A copy runs its chat turns on the same transport as the original. An
					// unset transport stays unset: it means the default (app-server).
					setCodexTransportByAgent((prev) => ({
						...prev,
						[seedProvider]: isCodexTransport(source.codexTransport)
							? source.codexTransport
							: undefined,
					}));
					setHarnessControlModeByAgent((prev) => ({
						...prev,
						[seedProvider]: source.harnessControlMode ?? 'current',
					}));
					// A copy requests the same Codex Cyber Access program. A group's sparse
					// defaults carry none, so they leave the form's choice alone.
					if (!sparse || source.cyberAccessProgram !== undefined) {
						setCyberAccessProgramByAgent((prev) => ({
							...prev,
							[seedProvider]: source.cyberAccessProgram ?? '',
						}));
					}
					// And through the same gateway. Its token proxy mode is not copied:
					// absent reads as passthrough, so a copy never starts compressing.
					setGatewayUrlByAgent((prev) => ({
						...prev,
						[seedProvider]: source.gatewayUrl ?? '',
					}));

					// A copy's SSH comes from the source's resolved config: an enabled
					// config whose remote is unresolved stays remote (Create waits for a
					// remote) rather than silently running the copy locally. Explicit
					// disablement wins. The override is the copy's own directory, as in
					// buildDuplicateAgentInput().
					if (!sparse) {
						// Finishing a seeding the user moved to another remote keeps their pick.
						const draftSshConfig = resumingSeed
							? { enabled: !!selectedSshRemoteId, remoteId: selectedSshRemoteId ?? null }
							: sourceSshConfig;
						setAgentSshRemoteConfigs({
							[seedProvider]: draftSshConfig?.enabled
								? {
										enabled: true,
										remoteId: draftSshConfig.remoteId ?? null,
										workingDirOverride: source.cwd || undefined,
									}
								: { enabled: false, remoteId: null },
						});
					}
				}
			}
			setReadyDraftSource(draftSourceId);
			initialSeedDone.current = true;
		} catch (error) {
			logger.error('Failed to load agents:', undefined, error);
		} finally {
			if (isCurrentLocalLoad()) {
				initialSeedPending.current = false;
				setLoading(false);
			}
		}
	};

	// Fill the form from a group's defaults. A fresh form plus the group's
	// values: `loadAgents` runs with the seed as it does with a duplicate's source.
	const seedFromGroup = async (group: Group, defaults: GroupAgentDefaults) => {
		// Whether the defaults' SSH remote still exists decides the seed, so the
		// remotes are read before anything is filled. A read that fails judges no
		// remote gone: an unknown remote then fails the launch by name, where a
		// remote wrongly dropped would run the agent on this machine.
		let sshRemoteIds: string[] | undefined;
		if (defaults.sessionSshRemoteConfig?.enabled) {
			try {
				const result = await window.maestro.sshRemote.getConfigs();
				if (result.success && result.configs) {
					sshRemoteIds = result.configs.map((remote: SshRemoteConfig) => remote.id);
				}
			} catch (error) {
				logger.error('Failed to load SSH remote configs for a group seed:', undefined, error);
			}
		}
		// The user moved to a station while the remotes were read.
		if (targetStationRef.current) return;
		const resolved = resolveGroupDefaultsSeed(defaults, {
			sshRemoteIds,
			endpoints: useSettingsStore.getState().localModelEndpoints ?? [],
		});
		setGroupSeed({ ...resolved, group });
		await loadAgents(resolved.seed, undefined, { seedKind: 'defaults' });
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

	// A provider whose harness has no model source recipe runs on its own model, so a
	// target chosen under another provider is neither shown nor stored for it.
	const effectiveRunOn: RunOnTarget = useMemo(
		() => (agentRunOnSupport(selectedAgent).supported ? runOn : { type: 'provider' }),
		[selectedAgent, runOn]
	);
	// What the Auto model choice is judged against besides the provider: a new
	// agent has no tier targets of its own yet, so only where it runs.
	const autoModelFor = useMemo(() => ({ runOn: effectiveRunOn }), [effectiveRunOn]);

	// The selected provider, whose model options the Models tab draws.
	const selectedAgentConfig = useMemo(
		() =>
			selectedAgent && SUPPORTED_AGENTS.includes(selectedAgent)
				? (agents.find((a) => a.id === selectedAgent) ?? null)
				: null,
		[agents, selectedAgent]
	);
	// The provider card loads its model list when it expands; the Models tab can
	// be opened first, so it asks once per provider too. Both loaders skip a
	// provider already loaded. The ref keeps an empty list from asking again.
	const modelsTabLoadedRef = useRef(new Set<string>());
	useEffect(() => {
		if (activeTab !== 'models' || !selectedAgentConfig) return;
		if (modelsTabLoadedRef.current.has(selectedAgentConfig.id)) return;
		modelsTabLoadedRef.current.add(selectedAgentConfig.id);
		void loadModelsForAgent(selectedAgentConfig.id);
		void loadDynamicOptionsForAgent(selectedAgentConfig.id);
	}, [activeTab, selectedAgentConfig, loadModelsForAgent, loadDynamicOptionsForAgent]);

	// The group defaults this form has no control for (tiers, switched-off
	// variables, the token proxy, System One). They are stamped onto the agent
	// as it is created, judged against the form as it stands NOW: a provider, an
	// SSH remote or a gateway the user changed since the seed decides what the
	// new agent can take. The banner names them from the same value.
	const seedExtras = useMemo(() => {
		if (!groupSeed || !selectedAgent) return null;
		return groupDefaultsCreateExtras(
			groupSeed.seed,
			{
				toolType: selectedAgent as ToolType,
				customEnvVars: customAgentEnvVars[selectedAgent],
				gatewayUrl: gatewayUrlByAgent[selectedAgent]?.trim() || undefined,
				sessionSshRemoteConfig: effectiveSshRemoteId
					? { enabled: true, remoteId: effectiveSshRemoteId }
					: undefined,
			},
			{ endpoints: localModelEndpoints ?? [] }
		);
	}, [
		groupSeed,
		selectedAgent,
		customAgentEnvVars,
		gatewayUrlByAgent,
		effectiveSshRemoteId,
		localModelEndpoints,
	]);

	// One test turn on the target the picker shows, launched with the form as it
	// stands. No agent exists yet, so every launch setting comes from the form.
	const handleTestRunOn = useCallback(
		(target: RunOnSourceTarget) => {
			const sshConfig = agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'];
			const remoteId = sshConfig?.enabled ? sshConfig.remoteId : null;
			// A remote path keeps its `~`: only the remote shell can expand it.
			const cwd = remoteId ? workingDir.trim() : expandTilde(workingDir.trim());
			return window.maestro.localModels.runOn.test({
				target,
				subject: {
					toolType: selectedAgent,
					cwd,
					customPath: customAgentPaths[selectedAgent]?.trim() || undefined,
					customArgs: customAgentArgs[selectedAgent]?.trim() || undefined,
					customEnvVars: customAgentEnvVars[selectedAgent],
					sshRemoteConfig: remoteId
						? { enabled: true, remoteId, workingDirOverride: cwd }
						: { enabled: false, remoteId: null },
				},
			});
		},
		[
			agentSshRemoteConfigs,
			selectedAgent,
			workingDir,
			expandTilde,
			customAgentPaths,
			customAgentArgs,
			customAgentEnvVars,
		]
	);

	// Agent is considered available if:
	// 1. It was auto-detected (agent.available), OR
	// 2. User specified a custom path for it
	const isAgentUsable = useMemo(() => {
		const agent = agents.find((a) => a.id === selectedAgent);
		return !!agent?.available || !!customAgentPaths[selectedAgent]?.trim();
	}, [agents, selectedAgent, customAgentPaths]);
	const directoryWarningNeedsAck = !!validation.warning && !directoryWarningAcknowledged;

	// Check if form is valid for submission
	const isFormValid = useMemo(() => {
		const agent = agents.find((a) => a.id === selectedAgent);
		// Remote path validation is informational only - don't block creation
		// Users may want to set up agent for a remote before the path exists.
		// Detection must have finished for this draft and this host: a create
		// against a stale provider list or a half-seeded copy is refused.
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
			!directoryWarningNeedsAck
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
		agents,
		selectedAgent,
		isAgentUsable,
		workingDir,
		instanceName,
		validation.valid,
		directoryWarningNeedsAck,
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

		// The gateway is checked against the provider that will use it, with the
		// function the launch and the CLI use, so nothing is stored that the
		// launch would then refuse. A refusal shows on the Models tab.
		const gatewayEdit = parseGatewayUrlEdit(selectedAgent, gatewayUrlByAgent[selectedAgent] ?? '');
		if (!gatewayEdit.ok) {
			setGatewayUrlError(gatewayEdit.error);
			setActiveTab('models');
			return;
		}

		// The model source goes through the validator every writer shares. A
		// refusal shows on the Models tab.
		const runOnEdit = parseRunOnTarget(effectiveRunOn);
		if (!runOnEdit.ok) {
			setRunOnError(runOnEdit.error);
			setActiveTab('models');
			return;
		}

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
		const newAutoDrive = parseAutoDriveSettings(autoDrive);
		const trailingArgs: [
			HarnessControlMode?,
			AITab['permissionMode']?,
			CodexCyberAccessProgram?,
			AutoDriveSettings?,
			boolean?,
		] = [
			nativeControl,
			permissionMode,
			cyberAccessProgram,
			newAutoDrive,
			codexKeepAliveByAgent[selectedAgent] === false ? false : undefined,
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
			gatewayEdit.gatewayUrl ?? undefined,
			// Provider is the absence of a target on the agent record.
			isRunOnSourceTarget(runOnEdit.target) ? runOnEdit.target : undefined,
			{
				peerAgents: normalizePeerAgents(peerAgents),
				peerDescription: peerDescription.trim() || undefined,
				...peerGrantMap,
			},
			// The group defaults the form has no control for. Absent for a form that
			// was not seeded from a group, and for a seed that holds none.
			seedExtras && Object.keys(seedExtras.extras).length > 0 ? seedExtras.extras : undefined,
			...trailingArgs
		);
		onClose();

		// Reset
		setInstanceName('');
		handleWorkingDirChange('');
		setAdditionalDirectories([]);
		setPeerAgents([]);
		setPeerDescription('');
		setPeerGrantMap({});
		setNudgeMessage('');
		setAutoDrive(EMPTY_AUTO_DRIVE);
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
		setAgentSshRemoteConfigs((prev) => {
			const newConfigs = { ...prev };
			delete newConfigs[selectedAgent];
			return newConfigs;
		});
		setGatewayUrlByAgent((prev) => {
			const next = { ...prev };
			delete next[selectedAgent];
			return next;
		});
		setRunOn({ type: 'provider' });
		setRunOnError(undefined);
	}, [
		isFormValid,
		instanceName,
		selectedAgent,
		workingDir,
		additionalDirectories,
		peerAgents,
		peerDescription,
		peerGrantMap,
		homeDir,
		nudgeMessage,
		autoDrive,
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
		onCreate,
		onClose,
		expandTilde,
		handleWorkingDirChange,
		existingSessions,
		selectedGroupId,
		retryAvailabilityByAgent,
		retryTokenByAgent,
		codexAutoResetByAgent,
		codexKeepAliveByAgent,
		harnessControlModeByAgent,
		codexTransportByAgent,
		gatewayUrlByAgent,
		effectiveRunOn,
		seedExtras,
		setActiveTab,
		sourceSession,
	]);

	// The message under each field. An empty required field only says so once a
	// create attempt was refused, so a fresh form is not drawn in red.
	const nameError =
		validation.errorField === 'name'
			? validation.error
			: createAttempted && !instanceName.trim()
				? 'Enter a name for the agent'
				: undefined;
	const directoryError =
		validation.errorField === 'directory'
			? validation.error
			: createAttempted && !workingDir.trim()
				? 'Choose a working directory'
				: undefined;

	// Fields showing an error message: each puts a dot on its tab.
	const errorFields = useMemo(() => {
		const fields: string[] = [];
		if (nameError) fields.push('name');
		if (directoryError) fields.push('directory');
		if (gatewayUrlError) fields.push('gatewayUrl');
		if (runOnError) fields.push('runOn');
		return fields;
	}, [nameError, directoryError, gatewayUrlError, runOnError]);
	const tabs = useMemo(
		() => buildAgentSettingsTabs(AGENT_FORM_TAB_IDS, errorFields),
		[errorFields]
	);

	// Create from the footer button or the keyboard. A refused attempt goes to
	// the first field that blocks it, so a user on another tab is not left
	// facing a dead Create button. A provider that cannot run and an
	// unacknowledged shared directory block without a message, so they count
	// here too.
	const attemptCreate = useCallback(() => {
		if (isFormValid) {
			handleCreate();
			return;
		}
		setCreateAttempted(true);
		const blocking: string[] = [...errorFields];
		if (!instanceName.trim()) blocking.push('name');
		if (!workingDir.trim() || directoryWarningNeedsAck) blocking.push('directory');
		if (!selectedAgent || !isAgentUsable) blocking.push('provider');
		const tab = firstTabWithError(blocking, AGENT_FORM_TAB_IDS);
		if (tab) setActiveTab(tab);
	}, [
		isFormValid,
		handleCreate,
		errorFields,
		instanceName,
		workingDir,
		directoryWarningNeedsAck,
		selectedAgent,
		isAgentUsable,
		setActiveTab,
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
		// What only the local form holds: a group's seed, peers, the gateway, the model source, and
		// the host agent list.
		setGroupSeed(null);
		setPeerAgents([]);
		setPeerDescription('');
		setPeerGrantMap({});
		setGatewayUrlByAgent({});
		setGatewayUrlError(undefined);
		setRunOn({ type: 'provider' });
		setRunOnError(undefined);
		setCreateAttempted(false);
		setHostSource('new');
		setHostAgentRef(null);
		hostPresetPendingRef.current = false;
		awaitingHostListRef.current = null;
		seedSshRemoteIdRef.current = null;
		modelsTabLoadedRef.current.clear();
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
				(agent) => SUPPORTED_AGENTS.includes(agent.id) && !!agent.available,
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
			available: supported.filter((agent) => agent.available).length,
		};
	}, [sortedAgents]);

	// The counts describe whichever machine detection probed, so name that machine
	// rather than claiming "locally" while an SSH remote is selected.
	const providerLocation = useMemo(() => providerLocationLabel(sshRemoteHost), [sshRemoteHost]);

	// The remote's name, for the gateway field and the "Runs on" chip. The id
	// stands in until the remotes load: both must know the agent is remote.
	const sshRemoteName = useMemo(() => {
		if (!effectiveSshRemoteId) return undefined;
		return sshRemotes.find((r) => r.id === effectiveSshRemoteId)?.name ?? effectiveSshRemoteId;
	}, [effectiveSshRemoteId, sshRemotes]);

	// One set of env var handlers, keyed by provider. The picker's config panels
	// (which hide the rows) and the Provider environment section share it.
	const envVarHandlers = {
		onEnvVarKeyChange: (agentId: string, oldKey: string, newKey: string, value: string) => {
			setCustomAgentEnvVars((prev) => {
				const currentVars = { ...prev[agentId] };
				delete currentVars[oldKey];
				currentVars[newKey] = value;
				return { ...prev, [agentId]: currentVars };
			});
		},
		onEnvVarValueChange: (agentId: string, key: string, value: string) => {
			setCustomAgentEnvVars((prev) => ({
				...prev,
				[agentId]: {
					...prev[agentId],
					[key]: value,
				},
			}));
		},
		onEnvVarRemove: (agentId: string, key: string) => {
			setCustomAgentEnvVars((prev) => {
				// An emptied map stays: it is an explicit override of the provider env.
				const currentVars = { ...prev[agentId] };
				delete currentVars[key];
				return { ...prev, [agentId]: currentVars };
			});
		},
		onEnvVarAdd: (agentId: string) => {
			setCustomAgentEnvVars((prev) => ({
				...prev,
				[agentId]: withBlankEnvVarRow(prev[agentId] ?? {}),
			}));
		},
		onEnvVarsReplace: (agentId: string, vars: Record<string, string>) => {
			setCustomAgentEnvVars((prev) => {
				const next = { ...prev };
				if (Object.keys(vars).length > 0) next[agentId] = vars;
				else delete next[agentId];
				return next;
			});
		},
	};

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
				setActiveTab('general');
				initialSeedPending.current = false;
				setLoading(false);
				return () => {
					agentLoadSequence.current++;
					stationProvidersSeqRef.current++;
					stationModelsSeqRef.current++;
				};
			}
			// A group's defaults seed the form when the agent is created in that
			// group and is not a duplicate (a duplicate is its source's copy). Read
			// from the store here, once: the defaults are copy-at-create, so a later
			// edit to the group must not refill a form the user is typing in.
			const seedGroup =
				!sourceSession && presetGroupId
					? useSessionStore.getState().groups.find((g) => g.id === presetGroupId)
					: undefined;
			if (seedGroup?.defaults) {
				void seedFromGroup(seedGroup, seedGroup.defaults);
			} else {
				setGroupSeed(null);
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
			}
			// Keep all agents collapsed by default, or expand the seed's provider
			// (a duplicate's, or a group default's) to show its custom config.
			setExpandedAgent(sourceSession?.toolType ?? seedGroup?.defaults?.toolType ?? null);
			// Reset warning acknowledgment when modal opens
			setDirectoryWarningAcknowledged(false);
			// A fresh form: General first, no refused attempt, no gateway error.
			setActiveTab('general');
			setCreateAttempted(false);
			setGatewayUrlError(undefined);
			setHostSource('new');
			setHostAgentRef(null);
			hostPresetPendingRef.current = !sourceSession && presetSource === 'host';
			// Seed group selection: duplicate inherits source's group; otherwise
			// honor any presetGroupId from the caller. Choosing another group in the
			// picker afterwards moves the new agent and does NOT reseed the form:
			// a reseed would replace values the user has typed since it opened.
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
		presetSource,
		presetSshRemoteId,
		targetStationRemoteIdProp,
		modalTargetStationRemoteId,
		attachedToHost,
		handleWorkingDirChange,
		resetDraftOnTargetChange,
		setActiveTab,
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

	// The SSH config the SSH tab shows and edits. The "Runs on" dropdown writes
	// the same one, through the same handler.
	const activeSshRemoteConfig =
		agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'];
	const handleSshRemoteConfigChange = useCallback(
		(config: AgentSshRemoteConfig) => {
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
		},
		[selectedAgent]
	);

	// The host agents each remote can hand over, by remote id.
	const addableByRemote = useMemo(() => {
		const byRemote = new Map<string, HostedAgentListing[]>();
		for (const listing of addableHostAgents) {
			byRemote.set(listing.remoteId, [...(byRemote.get(listing.remoteId) ?? []), listing]);
		}
		return byRemote;
	}, [addableHostAgents]);
	// The host in view: the targeted station, or the remote "Runs on" names.
	const hostRemoteId = isStationTarget ? selectedStationRemoteId : currentSshRemoteId;
	const hostListings = (hostRemoteId && addableByRemote.get(hostRemoteId)) || [];
	// A duplicate is a new agent by definition, so it never offers the host's.
	const offersHostAgents = !sourceSession && hostListings.length > 0;
	// A host the mirror lost (a boot-time attach can fail) is reached again when picked here.
	const reachingHost = useReachPeerOnPick(
		currentSshRemoteId ?? null,
		isOpen && !sourceSession && hostListings.length === 0
	);
	const pullingFromHost = offersHostAgents && hostSource === 'host';

	// "Runs on": local, or a remote. A host with agents to hand over opens on its list.
	const chooseRunsOn = useCallback(
		(remoteId: string | null) => {
			handleSshRemoteConfigChange(withSshRemoteChoice(activeSshRemoteConfig, remoteId));
			setHostSource(remoteId && addableByRemote.has(remoteId) ? 'host' : 'new');
			setHostAgentRef(null);
			awaitingHostListRef.current = remoteId && !addableByRemote.has(remoteId) ? remoteId : null;
		},
		[handleSshRemoteConfigChange, activeSshRemoteConfig, addableByRemote]
	);

	useEffect(() => {
		if (!offersHostAgents || awaitingHostListRef.current !== currentSshRemoteId) return;
		awaitingHostListRef.current = null;
		setHostSource('host');
	}, [offersHostAgents, currentSshRemoteId]);

	useEffect(() => {
		if (!isOpen || loading || readyDraftSource === undefined) return;
		if (!hostPresetPendingRef.current) return;
		hostPresetPendingRef.current = false;
		const first = addableHostAgents[0];
		if (!first) return;
		// A paired station is no SSH remote: it is targeted, never written to the SSH config.
		if (isPairedStationRemoteId(first.remoteId)) {
			handleTargetMachineChange(first.remoteId);
			setHostSource('host');
		} else {
			chooseRunsOn(first.remoteId);
		}
	}, [
		isOpen,
		loading,
		readyDraftSource,
		addableHostAgents,
		chooseRunsOn,
		handleTargetMachineChange,
	]);

	const addHostAgent = useCallback(
		async (ref: string) => {
			if (addingHostAgent) return;
			setAddingHostAgent(true);
			const result = await addHostedAgent({
				agent: ref,
				...(selectedGroupId ? { group: selectedGroupId } : {}),
			});
			setAddingHostAgent(false);
			if (!result.ok) {
				notifyToast({
					color: 'red',
					title: 'Could not add the hosted agent',
					message: result.error,
				});
				return;
			}
			notifyToast({
				color: 'green',
				title: `Added "${result.added.name}"`,
				message: `It shows in your Left Bar and runs on its host (${result.added.ref}).`,
			});
			onClose();
		},
		[addingHostAgent, selectedGroupId, onClose]
	);

	// Handle keyboard shortcuts via window listener (Modal stops propagation on its backdrop)
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			// The folder picker sits above this modal and owns the keyboard while it is open.
			if (usePathPickerStore.getState().request) return;
			// Handle Cmd+O for folder picker
			// (local and SSH only: it cannot browse a station's disk)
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
				if (pullingFromHost) {
					if (hostAgentRef) void addHostAgent(hostAgentRef);
				} else if (isStationTarget) {
					if (isStationFormValid) void handleCreateOnStation();
				} else {
					attemptCreate();
				}
			}
		},
		{ enabled: isOpen, capture: true }
	);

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

		// A group seed that switched this remote on caused this pass itself. It
		// only needs to learn which providers the remote can run: reloading the
		// provider settings would replace the env vars, path and model the seed
		// put in the form a moment ago.
		const keepForm = !!currentSshRemoteId && seedSshRemoteIdRef.current === currentSshRemoteId;
		seedSshRemoteIdRef.current = null;

		// Re-run agent detection with the new SSH remote ID
		loadAgents(undefined, currentSshRemoteId ?? undefined, { keepForm, redetect: true });
	}, [isOpen, isStationTarget, currentSshRemoteId, loading]);

	if (!isOpen) return null;

	const backToHostLink = offersHostAgents && (
		<div className="px-6 pt-4">
			<button
				type="button"
				onClick={() => setHostSource('host')}
				className="text-xs hover:underline"
				style={{ color: theme.colors.accent }}
				data-testid="new-agent-back-to-host"
			>
				← Or add one of {hostListings[0].peerName}'s {hostListings.length} agents
			</button>
		</div>
	);

	const targetMachineSelector = !sourceSession &&
		(isStationTarget || (connectedStations.length > 0 && !pullingFromHost)) && (
			<div className="px-6 pt-4">
				<TargetMachineSelect
					theme={theme}
					stations={connectedStations}
					value={selectedStationRemoteId}
					onChange={handleTargetMachineChange}
					disabled={stationCreating}
					attachedToHost={attachedToHost}
				/>
			</div>
		);

	// Where the row goes in the Left Bar, for a new agent and for one added from
	// a host alike. Shown only when at least one group exists.
	const groupPicker =
		groups.length > 0 ? (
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
		) : undefined;

	return (
		<Modal
			theme={theme}
			title={pullingFromHost ? 'Add Agent' : 'Create New Agent'}
			subtitle={isStationTarget && targetStation ? `on ${targetStation.name}` : undefined}
			priority={MODAL_PRIORITIES.NEW_INSTANCE}
			onClose={onClose}
			resizable
			resizeKey="new-agent"
			defaultSize={{ width: 720, height: 640 }}
			minSize={{ width: 560, height: 420 }}
			contentClassName="flex flex-col flex-1 min-h-0"
			initialFocusRef={pullingFromHost ? undefined : nameInputRef}
			headerActions={
				// Target Machine already names the machine of a station's agent.
				isStationTarget ? undefined : (
					<RunsOnChip
						theme={theme}
						sshRemoteHost={sshRemoteName}
						idPrefix="new-agent"
						choice={{
							value: currentSshRemoteId,
							onChange: chooseRunsOn,
							remotes: sshRemotes
								.filter((remote) => remote.enabled)
								.map((remote) => {
									const addable = addableByRemote.get(remote.id)?.length ?? 0;
									return {
										id: remote.id,
										name: remote.name,
										rightContent: addable ? (
											<span className="text-2xs" style={{ color: theme.colors.textDim }}>
												{addable} to add
											</span>
										) : undefined,
									};
								}),
						}}
					/>
				)
			}
			footer={
				pullingFromHost ? (
					<ModalFooter
						theme={theme}
						onCancel={onClose}
						onConfirm={() => hostAgentRef && void addHostAgent(hostAgentRef)}
						confirmLabel={addingHostAgent ? 'Adding...' : 'Add Agent'}
						confirmDisabled={!hostAgentRef || addingHostAgent}
					/>
				) : isStationTarget ? (
					<ModalFooter
						theme={theme}
						onCancel={onClose}
						onConfirm={() => void handleCreateOnStation()}
						confirmLabel={
							stationCreating
								? `Creating agent on ${targetStation?.name ?? 'Station'}...`
								: 'Create Agent'
						}
						confirmDisabled={!isStationFormValid}
					/>
				) : (
					<ModalFooter
						theme={theme}
						onCancel={onClose}
						onConfirm={attemptCreate}
						confirmLabel="Create Agent"
						confirmDisabled={!isFormValid}
					/>
				)
			}
		>
			{targetMachineSelector}
			{reachingHost && !offersHostAgents && (
				<div
					className="px-6 pt-4 flex items-center gap-2 text-xs"
					style={{ color: theme.colors.textDim }}
					data-testid="new-agent-reaching-host"
				>
					<Spinner size={12} />
					Looking for agents on {sshRemoteName} to add...
				</div>
			)}
			{pullingFromHost ? (
				<div className="flex-1 min-h-0 overflow-y-auto p-6">
					<HostAgentPicker
						// A fresh filter and selection for each host.
						key={hostRemoteId}
						theme={theme}
						listings={hostListings}
						hostName={hostListings[0].peerName}
						selectedRef={hostAgentRef}
						onSelectedRefChange={setHostAgentRef}
						onAdd={(ref) => void addHostAgent(ref)}
						onCreateNew={() => setHostSource('new')}
						groupPicker={groupPicker}
					/>
				</div>
			) : isStationTarget ? (
				<>
					{backToHostLink}
					<div className="flex-1 min-h-0 overflow-y-auto p-6">
						<StationAgentForm
							theme={theme}
							station={targetStation}
							name={instanceName}
							onNameChange={setInstanceName}
							nameInputRef={nameInputRef}
							providers={stationProviders}
							providersLoading={stationProvidersLoading}
							providersError={stationProvidersError}
							onRefreshProviders={() => void loadStationProviders(selectedStationRemoteId)}
							selectedProvider={selectedAgent}
							onProviderSelect={setSelectedAgent}
							models={stationModels[selectedAgent] ?? []}
							modelsLoading={!!stationLoadingModels[selectedAgent]}
							onRefreshModels={() =>
								void loadStationModels(selectedStationRemoteId, selectedAgent, true)
							}
							model={stationModel}
							onModelChange={setStationModel}
							workingDir={workingDir}
							onWorkingDirChange={handleWorkingDirChange}
							newSessionMessage={newSessionMessage}
							onNewSessionMessageChange={setNewSessionMessage}
							nudgeMessage={nudgeMessage}
							onNudgeMessageChange={setNudgeMessage}
							creating={stationCreating}
							createError={stationCreateError}
						/>
					</div>
				</>
			) : (
				<>
					{backToHostLink}
					{seededFromGroup && groupSeed && (
						<GroupSeedBanner
							theme={theme}
							group={seededFromGroup}
							sshRemoteMissing={groupSeed.sshRemoteMissing}
							appliedOnCreate={(Object.keys(seedExtras?.extras ?? {}) as GroupDefaultKey[]).map(
								groupDefaultLabel
							)}
							skipped={[...groupSeed.skipped, ...(seedExtras?.skipped ?? [])]}
							onOpenGroupSettings={() => {
								// One modal at a time: Group Settings takes the window, and this
								// form is closed without creating an agent.
								onClose();
								getModalActions().openGroupSettings(seededFromGroup.id);
							}}
							className="mx-6 mt-4"
						/>
					)}
					<ModalTabStrip
						theme={theme}
						tabs={tabs}
						activeTab={activeTab}
						onChange={setActiveTab}
						label="Agent settings"
						idPrefix="new-agent"
						className="px-6 pt-4"
					/>
					<div className="flex-1 min-h-0 overflow-y-auto p-6" data-testid="new-agent-tab-body">
						{activeTab === 'general' && (
							<GeneralTab
								theme={theme}
								idPrefix="new-agent"
								name={instanceName}
								onNameChange={setInstanceName}
								nameError={nameError}
								nameInputRef={nameInputRef}
								nameInputId="agent-name-input"
								groupPicker={groupPicker}
								workingDirectory={
									// The input, then what it learned about the directory: remote
									// path status, the git-repo hint, and the shared-directory warning.
									<div className="space-y-5">
										<FormInput
											theme={theme}
											label="Working Directory"
											value={workingDir}
											onChange={handleWorkingDirChange}
											placeholder="Select directory..."
											error={directoryError}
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
												validation={
													isSshRemoteUnresolved ? UNRESOLVED_PATH_STATUS : remotePathValidation
												}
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
									</div>
								}
								additionalDirectories={{
									directories: additionalDirectories,
									onChange: setAdditionalDirectories,
									sshRemoteId: browseRemoteId,
									nativelyEnforced: !!agents.find((a) => a.id === selectedAgent)?.capabilities
										?.supportsAdditionalDirectories,
								}}
								newSessionMessage={newSessionMessage}
								onNewSessionMessageChange={setNewSessionMessage}
								nudgeMessage={nudgeMessage}
								onNudgeMessageChange={setNudgeMessage}
								autoDrive={autoDrive}
								onAutoDriveChange={setAutoDrive}
							/>
						)}

						{activeTab === 'provider' && (
							<ProviderTab
								theme={theme}
								idPrefix="new-agent"
								picker={
									// Each provider's settings (path, args, model, ...) expand in its
									// card. The selected provider's environment follows the picker.
									<>
										<AgentPickerGrid
											theme={theme}
											hideEnvVars
											hideModelOptions
											autoModelFor={autoModelFor}
											loading={loading}
											sshConnectionError={sshConnectionError}
											visibleAgents={visibleAgents}
											availableProviderCount={providerCounts.available}
											totalProviderCount={providerCounts.total}
											providerLocationLabel={providerLocation}
											harnessControlModeByAgent={harnessControlModeByAgent}
											onHarnessControlModeChange={(id, value) =>
												setHarnessControlModeByAgent((prev) => ({ ...prev, [id]: value }))
											}
											cyberAccessProgramByAgent={cyberAccessProgramByAgent}
											onCyberAccessProgramChange={(id, value) =>
												setCyberAccessProgramByAgent((prev) => ({ ...prev, [id]: value }))
											}
											codexModelAccess={codexModelAccess}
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
											loadingModels={{
												...loadingModels,
												grok: !!grokRequest && !grokOptions.loaded,
											}}
											onAgentSelect={(agentId) => {
												setSelectedAgent(agentId);
												// A refusal was about the previous provider's gateway.
												setGatewayUrlError(undefined);
											}}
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
											onEnvVarKeyChange={envVarHandlers.onEnvVarKeyChange}
											onEnvVarValueChange={envVarHandlers.onEnvVarValueChange}
											onEnvVarRemove={envVarHandlers.onEnvVarRemove}
											onEnvVarAdd={envVarHandlers.onEnvVarAdd}
											onEnvVarsReplace={envVarHandlers.onEnvVarsReplace}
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
													[getEffortConfigKey(agents.find((a) => a.id === 'grok'))]:
														grokOptions.efforts,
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
											codexKeepAliveByAgent={codexKeepAliveByAgent}
											onCodexKeepAliveChange={(agentId, value) =>
												setCodexKeepAliveByAgent((prev) => ({ ...prev, [agentId]: value }))
											}
											codexTransportByAgent={codexTransportByAgent}
											onCodexTransportChange={(agentId, value) =>
												setCodexTransportByAgent((prev) => ({ ...prev, [agentId]: value }))
											}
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
									</>
								}
								environment={
									selectedAgent ? (
										<ProviderEnvironmentSection
											theme={theme}
											providerName={getAgentDisplayName(selectedAgent)}
											toolType={selectedAgent}
											isSshEnabled={!!isSshEnabled}
											customEnvVars={customAgentEnvVars[selectedAgent] ?? {}}
											onEnvVarKeyChange={(oldKey, newKey, value) =>
												envVarHandlers.onEnvVarKeyChange(selectedAgent, oldKey, newKey, value)
											}
											onEnvVarValueChange={(key, value) =>
												envVarHandlers.onEnvVarValueChange(selectedAgent, key, value)
											}
											onEnvVarRemove={(key) => envVarHandlers.onEnvVarRemove(selectedAgent, key)}
											onEnvVarAdd={() => envVarHandlers.onEnvVarAdd(selectedAgent)}
											onEnvVarsReplace={(vars) =>
												envVarHandlers.onEnvVarsReplace(selectedAgent, vars)
											}
											onEnvVarsBlur={() => {
												/* Saved on agent create */
											}}
										/>
									) : undefined
								}
								// Agent Resilience: auto-retry toggles (default ON).
								resilience={
									selectedAgent
										? {
												retryOnAvailabilityErrors: retryAvailabilityByAgent[selectedAgent] ?? true,
												retryOnTokenExhaustion: retryTokenByAgent[selectedAgent] ?? true,
												onChangeAvailability: (value) =>
													setRetryAvailabilityByAgent((prev) => ({
														...prev,
														[selectedAgent]: value,
													})),
												onChangeTokenExhaustion: (value) =>
													setRetryTokenByAgent((prev) => ({ ...prev, [selectedAgent]: value })),
											}
										: undefined
								}
							/>
						)}

						{activeTab === 'models' && (
							<ModelsTab
								theme={theme}
								idPrefix="new-agent"
								model={
									selectedAgentConfig ? (
										<div data-testid="new-agent-model">
											<AgentModelSection
												theme={theme}
												agent={selectedAgentConfig}
												autoModelFor={autoModelFor}
												agentConfig={agentConfigs[selectedAgentConfig.id] || {}}
												onConfigChange={(key, value) => {
													setAgentConfigs((prev) => ({
														...prev,
														[selectedAgentConfig.id]: {
															...prev[selectedAgentConfig.id],
															[key]: value,
														},
													}));
												}}
												onConfigBlur={() => {
													// Draft edits belong to onCreate, never the provider's shared defaults.
												}}
												// Codex: offer only what the Cyber Access program can run.
												cyberAccessProgram={cyberAccessProgramByAgent[selectedAgentConfig.id] ?? ''}
												codexModelAccess={
													selectedAgentConfig.id === 'codex' ? codexModelAccess : null
												}
												availableModels={
													selectedAgentConfig.id === 'grok'
														? grokOptions.models
														: availableModels[selectedAgentConfig.id] || []
												}
												loadingModels={
													selectedAgentConfig.id === 'grok'
														? !!grokRequest && !grokOptions.loaded
														: loadingModels[selectedAgentConfig.id] || false
												}
												onRefreshModels={() => loadModelsForAgent(selectedAgentConfig.id, true)}
												dynamicOptions={
													selectedAgentConfig.id === 'grok'
														? { [getEffortConfigKey(selectedAgentConfig)]: grokOptions.efforts }
														: dynamicOptions[selectedAgentConfig.id] || {}
												}
												loadingDynamicOptions={
													selectedAgentConfig.id === 'grok'
														? !!grokRequest && !grokOptions.loaded
														: loadingDynamicOptions[selectedAgentConfig.id] || false
												}
												modelSource={{
													value: effectiveRunOn,
													onChange: (target) => {
														setRunOn(target);
														setRunOnError(undefined);
													},
													userEnvVars: customAgentEnvVars[selectedAgentConfig.id],
													sshRemoteName,
													error: runOnError,
													onTest: handleTestRunOn,
													testBlockedReason:
														workingDir.trim() === ''
															? 'Choose a working directory on the General tab first.'
															: undefined,
													testId: 'new-agent-model-source',
												}}
											/>
										</div>
									) : undefined
								}
								gateway={
									selectedAgent ? (
										// Local Models gateway, for the selected provider. Rendered for
										// every provider: one that cannot use a gateway shows the field
										// disabled with the reason.
										<div data-testid="new-agent-gateway" className="space-y-2">
											<GatewayUrlField
												theme={theme}
												label="Local Models Gateway"
												toolType={selectedAgent}
												value={gatewayUrlByAgent[selectedAgent] ?? ''}
												onChange={(value) => {
													setGatewayUrlByAgent((prev) => ({ ...prev, [selectedAgent]: value }));
													setGatewayUrlError(undefined);
												}}
												// Seeded from the provider-level set, and saved as the agent's own.
												userEnvVars={customAgentEnvVars[selectedAgent]}
												sshRemoteName={sshRemoteName}
												error={gatewayUrlError}
												disabledReason={
													isRunOnSourceTarget(effectiveRunOn)
														? RUN_ON_GATEWAY_SKIPPED_REASON
														: undefined
												}
												testId="new-agent-gateway-url"
											/>
											<p className="text-xs" style={{ color: theme.colors.textDim }}>
												The {TOKEN_PROXY_NAME} mode is chosen in Edit Agent once the agent exists.
											</p>
										</div>
									) : undefined
								}
							/>
						)}

						{activeTab === 'peers' && (
							// No `selfSessionId`: the agent has no id until it is created, so the
							// picker offers the whole fleet.
							<PeersTab
								theme={theme}
								idPrefix="new-agent"
								peers={peerAgents}
								peerDescription={peerDescription}
								onPeerDescriptionChange={setPeerDescription}
								onChange={setPeerAgents}
								grants={peerGrantMap}
								onGrantChange={setPeerGrant}
								{...peerFleet}
								groupId={peerGroupId}
							/>
						)}

						{activeTab === 'ssh' && (
							// Always rendered, even when no remotes are configured, so the
							// "remote-controlled" toggle is reachable - it mirrors history
							// to the local project dir for a Maestro SSH'd into this
							// machine, independent of local SSH remote setup.
							// Uses '_pending_' key when no agent selected, transfers to
							// agent when selected.
							<SshTab
								theme={theme}
								idPrefix="new-agent"
								sshRemotes={sshRemotes}
								sshRemoteConfig={activeSshRemoteConfig}
								// Chosen here, a host is where the new agent runs: the form stays.
								onSshRemoteConfigChange={handleSshRemoteConfigChange}
							/>
						)}
					</div>
				</>
			)}
		</Modal>
	);
}
