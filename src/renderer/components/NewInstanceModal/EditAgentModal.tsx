import { requestProviderTranslation } from '../../services/providerTranslation';
import type { TranslationPlan } from '../../../shared/maestro-lib/translation/types';
import { getDeclaredTranslationDirection } from '../../../shared/maestro-lib/translation/support';
import { providerOverridesFor } from '../../../shared/maestro-lib/agents/providerSwap';
import { canonicalJson } from '../../../shared/canonicalJson';
import { hasCapabilityCached } from '../../hooks/agent/useAgentCapabilities';
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Info, Copy, Check, X, Folder } from 'lucide-react';
import { GhostIconButton } from '../ui/GhostIconButton';
import { Spinner } from '../ui/Spinner';
import { MiniBadge } from '../ui/MiniBadge';
import { ThemedSelect } from '../shared/ThemedSelect';
import { AgentResilienceSection } from './AgentResilienceSection';
import { AgentCotExportSection } from './AgentCotExportSection';
import { resilienceEnabled } from '../../../shared/agentConstants';
import { claudeTurnMayUseTui } from '../../../shared/claudeTokenMode';
import { normalizeAdditionalDirectories } from '../../../shared/additionalDirectories';
import { formatTokensCompact } from '../../../shared/formatters';
import { getActiveTab } from '../../utils/tabHelpers';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import {
	resolveContextWindow,
	isStoredContextWindowOverridden,
} from '../../utils/contextWindowPrecedence';
import type { AdditionalDirectory, AgentConfig, ToolType } from '../../types';
import type {
	SshRemoteConfig,
	AgentSshRemoteConfig,
	AgentDiscoveryRequest,
} from '../../../shared/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { pickDirectory, usePathPickerStore } from '../../services/pathPicker';
import { validateEditSession } from '../../utils/sessionValidation';
import { sharesHistoryInProject } from '../../../shared/historySharing';
import { FormInput } from '../ui/FormInput';
import { Modal, ModalFooter } from '../ui/Modal';
import { AdditionalDirectoriesSection } from '../shared/AdditionalDirectoriesSection';
import { AgentConfigPanel } from '../shared/AgentConfigPanel';
import { useHomeDir } from '../../hooks/utils/useHomeDir';
import { useAgentModelEffortOptions } from '../../hooks/agent/useAgentModelEffortOptions';
import { useAgentPianola } from '../../hooks/agent/useAgentPianola';
import { SshRemoteSelector } from '../shared/SshRemoteSelector';
import { HostedAgentSection } from './HostedAgentSection';
import { BrowserTunnelSection } from './BrowserTunnelSection';
import { isRemoteBrowserTunnelOn, runsOnAnotherMachine } from '../../../shared/browserTunnel';
import { getEffortConfigKey } from '../../utils/agentEffort';
import { safeClipboardWrite } from '../../utils/clipboard';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useRemotePathValidation } from '../../hooks/agent/useRemotePathValidation';
import { NudgeMessageField } from './NudgeMessageField';
import { PianolaField } from './PianolaField';
import { RemotePathStatus } from './RemotePathStatus';
import type { EditAgentModalProps } from './types';
import { SUPPORTED_AGENTS, NEW_SESSION_MESSAGE_MAX_LENGTH } from './types';
import { logger } from '../../utils/logger';
import { isAbsolutePath } from '../../../shared/formatters';
import { hostedPointer, isStationPointer } from '../../../shared/maestro-lib/agents/lift-pointer';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePickableProviderIds } from '../../hooks/agent/usePickableProviderIds';
import { sessionNoun } from '../../utils/sessionNoun';
import { workingDirectoryChangeBlocker } from '../../utils/agentWorkingDirectory';
import { isSameDirectory } from '../../../shared/sameDirectory';
import { BLANK_ENV_VAR_KEY, withBlankEnvVarRow } from '../../../shared/envVarCatalog';
import {
	agentEnvVarDraft,
	diffAgentEnvVarDraft,
	refreshOwnEnvVars,
	withoutHeldEnvValues,
	type AgentEnvVarEntry,
} from '../../../shared/agentEnvVarEdit';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isImeComposing } from '../../utils/ime';
import {
	isCodexTransport,
	resolveCodexTransport,
	type CodexTransport,
} from '../../../shared/codexTransport';
import type { AcpPresetId } from '../../../shared/acp/presets';
import {
	isNativeOnlyProvider,
	type HarnessControlMode,
} from '../../../shared/maestro-lib/providers/native-control';
import {
	extractCodexCyberAccessFromArgs,
	type CodexCyberAccessProgram,
} from '../../../shared/codexCyberAccess';
import { useCodexModelAccess } from '../../hooks/agent/useCodexModelAccess';
import { Checkbox } from '../ui/Checkbox';

/**
 * EditAgentModal - Modal for editing an existing agent's settings
 *
 * Allows editing the agent's name, provider, working directory (refused while
 * the agent is running), messages, provider settings, and SSH configuration.
 */
export function EditAgentModal({
	isOpen,
	onClose,
	onSave,
	theme,
	session: openedSession,
	existingSessions,
}: EditAgentModalProps) {
	// The opener's copy of the agent can be stale. The Left Bar subscribes with
	// `sidebarSessionEquality`, which ignores fields it does not draw, so after a
	// save its copy still holds the old Additional Directories, nudge and New
	// Session Message. Seeding the form from that copy shows the old values, and
	// saving writes them back over the new ones (#2068). Read the store's copy
	// once per open instead; the modal unmounts on close, so this never moves
	// the fields under someone mid-edit.
	const session = useMemo(
		() =>
			openedSession
				? (selectSessionById(openedSession.id)(useSessionStore.getState()) ?? openedSession)
				: null,
		[openedSession]
	);
	const [instanceName, setInstanceName] = useState('');
	const [workingDir, setWorkingDir] = useState('');
	const [nudgeMessage, setNudgeMessage] = useState('');
	const [newSessionMessage, setNewSessionMessage] = useState('');
	const pianola = useAgentPianola(session, isOpen);
	const savePianola = pianola.save;
	const [additionalDirectories, setAdditionalDirectories] = useState<AdditionalDirectory[]>([]);
	const homeDir = useHomeDir();
	const [agent, setAgent] = useState<AgentConfig | null>(null);
	const [agentConfig, setAgentConfig] = useState<Record<string, any>>({});
	const [loadedConfigFor, setLoadedConfigFor] = useState<{
		session: typeof session;
		toolType: ToolType;
	}>();
	const [grokRefreshVersion, setGrokRefreshVersion] = useState(0);
	/**
	 * The context window the config panel was SEEDED with, so save can tell a
	 * deliberate edit from an untouched round-trip (finding AD1). A ref, not
	 * state: nothing renders from it and it must not retrigger the seeding
	 * effect that writes it.
	 */
	const seededContextWindowRef = useRef<number | undefined>(undefined);
	const [availableModels, setAvailableModels] = useState<string[]>([]);
	const [loadingModels, setLoadingModels] = useState(false);
	const [customPath, setCustomPath] = useState('');
	const [customArgs, setCustomArgs] = useState('');
	const [customEnvVars, setCustomEnvVars] = useState<Record<string, string>>({});
	// Vars the user switched off: listed and editable, never passed to the agent.
	const [customEnvVarsDisabled, setCustomEnvVarsDisabled] = useState<Record<string, string>>({});
	/**
	 * A browser never holds an agent's env vars, so there the host lists them by
	 * name and Save sends the changes back to it (#2432). This is the list the
	 * draft was seeded from.
	 */
	const hostManagesEnv = isWebDesktop();
	/** The host's list the edit is compared with. Null until it loads, which an empty list is not. */
	const [hostEnvVars, setHostEnvVars] = useState<AgentEnvVarEntry[] | null>(null);
	const [hostEnvError, setHostEnvError] = useState('');
	const [hostEnvAttempt, setHostEnvAttempt] = useState(0);
	// Tri-state, NOT coerced to a boolean: undefined = never configured (so the
	// SSH default - TUI - applies), false = explicit API, true = explicit
	// maestro-p. Coercing undefined->false here (or false->undefined on save)
	// erases the distinction, and over SSH that silently reverts an explicit API
	// choice to the TUI default (which spawns maestro-p on the remote and exits
	// 127 when it isn't installed there).
	const [enableMaestroP, setEnableMaestroP] = useState<boolean | undefined>(undefined);
	const [maestroPMode, setMaestroPMode] = useState<'interactive' | 'dynamic'>('dynamic');
	const [maestroPPath, setMaestroPPath] = useState('');
	const [detectedMaestroPPath, setDetectedMaestroPPath] = useState<string | undefined>(undefined);
	// Agent Resilience (auto-retry) toggles. Both default ON; read with `?? true`.
	const [retryOnAvailabilityErrors, setRetryOnAvailabilityErrors] = useState(true);
	const [retryOnTokenExhaustion, setRetryOnTokenExhaustion] = useState(true);
	// Codex automatic usage resets. Defaults OFF - see `codexAutoResetOnExhaustion`
	// on Session for why this one does NOT follow the resilience flags' default-on
	// rule: reset credits are finite and irreversible.
	const [codexAutoReset, setCodexAutoReset] = useState(false);
	// Codex transport. `exec` is the default; app-server is an experimental opt-in.
	const [codexTransport, setCodexTransport] = useState<CodexTransport | undefined>(undefined);
	const [harnessControlMode, setHarnessControlMode] = useState<HarnessControlMode>('current');
	// Codex Daybreak program. '' is Off.
	const [cyberAccessProgram, setCyberAccessProgram] = useState<CodexCyberAccessProgram | ''>('');
	const [acpPresetId, setAcpPresetId] = useState<AcpPresetId | undefined>(undefined);
	// Browser tabs through the machine the agent runs on. Unset until the user touches the switch.
	const [browserTunnelDraft, setBrowserTunnelDraft] = useState<boolean>();
	const [editDynamicOptions, setEditDynamicOptions] = useState<Record<string, string[]>>({});
	const [editLoadingDynamicOptions, setEditLoadingDynamicOptions] = useState(false);
	const [refreshingAgent, setRefreshingAgent] = useState(false);
	const [copiedId, setCopiedId] = useState(false);
	// Provider change state
	const [selectedToolType, setSelectedToolType] = useState<ToolType>(
		session?.toolType ?? 'claude-code'
	);
	const selectedToolTypeRef = useRef<ToolType | undefined>(selectedToolType);
	selectedToolTypeRef.current = isOpen ? selectedToolType : undefined;
	// SSH Remote configuration
	const [sshRemotes, setSshRemotes] = useState<SshRemoteConfig[]>([]);
	const [sshRemoteConfig, setSshRemoteConfig] = useState<AgentSshRemoteConfig | undefined>(
		undefined
	);
	const nameInputRef = useRef<HTMLInputElement>(null);
	const copyTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	// Agent-level config as loaded, before the session's per-session overrides are
	// merged in for display. Blur-saves of agent-level options rebuild from this so
	// they never write (or erase) the per-session model/contextWindow/effort.
	const globalConfigRef = useRef<Record<string, any>>({});

	// Clear copy timeout and reset copied state on unmount, close, or session change
	useEffect(() => {
		if (!isOpen) {
			if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
			setCopiedId(false);
		}
		return () => {
			if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		};
	}, [isOpen, session?.id]);

	// Copy session ID to clipboard
	const handleCopySessionId = useCallback(async () => {
		if (!session) return;
		const ok = await safeClipboardWrite(session.id);
		if (ok) {
			if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
			setCopiedId(true);
			copyTimeoutRef.current = setTimeout(() => setCopiedId(false), 2000);
		}
	}, [session]);

	// Track whether provider has been changed from the original
	const providerChanged = session ? selectedToolType !== session.toolType : false;
	/** Live store entry for this agent; the form's session prop is an opening snapshot. */
	const liveSession = useSessionStore(selectSessionById(session?.id ?? ''));
	/** Two agents of one provider can differ (ACP), so ask the agent too, not only its provider. */
	const nativeDirectoryGrants =
		!!agent?.capabilities?.supportsAdditionalDirectories ||
		(!!session &&
			!providerChanged &&
			hasCapabilityCached(session, 'supportsAdditionalDirectories'));
	const [migrationPlan, setMigrationPlan] = useState<TranslationPlan | null>(null);
	const [migrationError, setMigrationError] = useState('');
	const [migrationLoading, setMigrationLoading] = useState(false);
	const [migrationSaving, setMigrationSaving] = useState(false);
	const [selectedUserResources, setSelectedUserResources] = useState<string[]>(['']);
	const [selectionRevision, setSelectionRevision] = useState(0);
	// Converting memory and session history is opt-in. Off, a provider change is
	// a plain switch: tabs and transcripts stay, and each tab starts a fresh
	// conversation on the new provider.
	const [convertProviderHistory, setConvertProviderHistory] = useState(false);
	const canConvertProvider =
		providerChanged && !!getDeclaredTranslationDirection(session?.toolType ?? '', selectedToolType);
	const convertingProvider = canConvertProvider && convertProviderHistory;
	/** What the incoming provider parked when the agent last left it; the form is seeded from it. */
	const parkedOverrides = useMemo(
		() => (session && providerChanged ? providerOverridesFor(session, selectedToolType) : {}),
		[session, providerChanged, selectedToolType]
	);
	const carryOverBadge = useMemo(
		() => (
			<MiniBadge
				label="Carry Over"
				theme={theme}
				className="inline-flex align-middle whitespace-nowrap"
				style={{ textTransform: 'none', borderRadius: '9999px' }}
			/>
		),
		[theme]
	);
	const pickableIds = usePickableProviderIds();
	const providerOptions = useMemo(() => {
		// An agent keeps its own provider in the list while that provider's Encore Feature is off.
		const current = SUPPORTED_AGENTS.find((id) => id === session?.toolType);
		const listed: readonly string[] =
			current && !(pickableIds as string[]).includes(current)
				? [current, ...pickableIds]
				: pickableIds;
		return listed.map((provider) => ({
			value: provider,
			label: getAgentDisplayName(provider),
			rightContent: getDeclaredTranslationDirection(session?.toolType ?? '', provider)
				? carryOverBadge
				: undefined,
		}));
	}, [session?.toolType, pickableIds, carryOverBadge]);
	const currentMigration = (liveSession ?? session)?.providerMigration;
	const migrationState =
		currentMigration?.operationId === migrationPlan?.id
			? currentMigration?.state
			: migrationPlan?.status;
	const migrationActivity = !convertingProvider
		? null
		: migrationSaving
			? migrationState === 'deferred'
				? 'Waiting for the current turn to finish...'
				: migrationState === 'staged' || migrationState === 'committing'
					? 'Finishing provider switch...'
					: 'Translating memory and session history...'
			: migrationLoading
				? 'Reading memory and session history...'
				: null;
	useEffect(() => {
		if (!isOpen || !session || !convertingProvider) {
			setMigrationPlan(null);
			setMigrationError('');
			return;
		}
		let disposed = false;
		setMigrationLoading(true);
		setMigrationError('');
		void requestProviderTranslation({
			agentId: session.id,
			destination: selectedToolType,
			action: 'plan',
			selectedUserResources: selectedUserResources.map((p) => p.trim()).filter(Boolean),
		})
			.then((report) => {
				if (disposed) return;
				setMigrationPlan(report.plan ?? null);
				setMigrationError(report.error ?? '');
				setMigrationLoading(false);
			})
			.catch((error) => {
				if (disposed) return;
				setMigrationPlan(null);
				setMigrationError(error instanceof Error ? error.message : String(error));
				setMigrationLoading(false);
			});
		return () => {
			disposed = true;
		};
		// Resource edits are reviewed explicitly, so typing does not repeatedly scan native history.
	}, [isOpen, session?.id, convertingProvider, selectedToolType, selectionRevision]);

	// Resolve the auto-detected maestro-p path so the Batch Mode toggle can show
	// it as helper text in the path-override input.
	useEffect(() => {
		void window.maestro.agents
			.getMaestroPDetectedPath()
			.then((p) => setDetectedMaestroPPath(p ?? undefined))
			.catch(() => setDetectedMaestroPPath(undefined));
	}, []);

	// Load agent info, config, custom settings, and models when modal opens or provider changes
	useEffect(() => {
		setLoadedConfigFor(undefined);
		setRefreshingAgent(false);
		if (!isOpen || !session) return;

		let stale = false;
		const activeToolType = selectedToolType;
		const isProviderSwitch = activeToolType !== session.toolType;
		// On a provider switch the form edits what the incoming provider parked
		// when the agent last left it (blank if it never ran there), so saving
		// keeps the configuration a switch back would restore.
		const overrides = isProviderSwitch ? providerOverridesFor(session, activeToolType) : session;

		// Load agent definition (for configOptions) and the agent-level config together:
		// seeding the config panel needs the agent's effort key, which only the
		// definition knows, so resolving them in two independent chains would race.
		Promise.all([
			window.maestro.agents.detect(),
			window.maestro.agents.getConfig(activeToolType).catch((err) => {
				logger.error('Failed to load agent config:', undefined, err);
				return {} as Record<string, any>;
			}),
		])
			.then(([agents, globalConfig]: [AgentConfig[], Record<string, any>]) => {
				if (stale) return;
				const foundAgent = agents.find((a) => a.id === activeToolType);
				setAgent(foundAgent || null);

				// Load models if agent supports model selection
				if (activeToolType !== 'grok' && foundAgent?.capabilities?.supportsModelSelection) {
					setLoadingModels(true);
					window.maestro.agents
						.getModels(activeToolType)
						.then((models) => {
							if (!stale) setAvailableModels(models);
						})
						.catch((err) => logger.error('Failed to load models:', undefined, err))
						.finally(() => {
							if (!stale) setLoadingModels(false);
						});
				} else {
					setAvailableModels([]);
				}

				// Load dynamic config options
				const dynamicSelects = foundAgent?.configOptions?.filter(
					(opt: any) => opt.type === 'select' && opt.dynamic
				);
				if (activeToolType !== 'grok' && dynamicSelects && dynamicSelects.length > 0) {
					setEditLoadingDynamicOptions(true);
					Promise.all(
						dynamicSelects.map(async (opt: any) => {
							try {
								return {
									key: opt.key,
									options: await window.maestro.agents.getConfigOptions(activeToolType, opt.key),
								};
							} catch {
								return { key: opt.key, options: [] as string[] };
							}
						})
					)
						.then((results) => {
							if (stale) return;
							const opts: Record<string, string[]> = {};
							for (const r of results) opts[r.key] = r.options;
							setEditDynamicOptions(opts);
						})
						.finally(() => {
							if (!stale) setEditLoadingDynamicOptions(false);
						});
				} else {
					setEditDynamicOptions({});
				}

				// Keep the pristine agent-level config so blur-saves of agent-level
				// options can be written back without dropping the values this modal
				// manages per-session (agents:setConfig replaces the whole object).
				globalConfigRef.current = globalConfig;

				// Seed the panel from the agent-level config, then let the session's own
				// overrides win. Model, contextWindow and effort are per-session: showing
				// the agent-level effort here while the session override silently drove
				// the spawn is what made "Effort: high" run at max.
				// Empty string means explicitly cleared, undefined means never set (use agent-level default)
				const effortKey = getEffortConfigKey(foundAgent);
				const modelValue =
					overrides.customModel !== undefined ? overrides.customModel : (globalConfig.model ?? '');
				const contextWindowValue = overrides.customContextWindow ?? globalConfig.contextWindow;
				// Remember what the control was SEEDED with so save can tell an
				// actual edit from an untouched round-trip. Seeding from
				// `globalConfig.contextWindow` when the session has no override is
				// exactly how the agent-level default gets materialized into a
				// per-session value just by opening this modal and pressing Save
				// (finding P1); without this the write would be indistinguishable
				// from a deliberate choice (finding AD1).
				seededContextWindowRef.current = contextWindowValue;
				const effortValue =
					overrides.customEffort !== undefined
						? overrides.customEffort
						: (globalConfig[effortKey] ?? '');
				setAgentConfig({
					...globalConfig,
					model: modelValue,
					contextWindow: contextWindowValue,
					[effortKey]: effortValue,
				});
				setLoadedConfigFor({ session, toolType: activeToolType });
			})
			.catch((err) => {
				logger.error('Failed to detect agents:', undefined, err);
				if (!stale) {
					setAgent(null);
					setAvailableModels([]);
					setLoadingModels(false);
				}
			});

		// Load SSH remote config from session (per-session, not global).
		// Always surface the `shareHistoryToProjectDir` flag even when SSH is
		// disabled, so the checkbox can stay toggled on for locally-executed
		// agents that are controlled by another Maestro instance over SSH.
		const persisted = session.sessionSshRemoteConfig;
		// An unresolved enabled target must stay remote, never fall back to a local account.
		if (persisted?.enabled) {
			setSshRemoteConfig({
				enabled: true,
				remoteId: persisted.remoteId,
				workingDirOverride: persisted.workingDirOverride,
				syncHistory: persisted.syncHistory,
				shareHistoryToProjectDir: persisted.shareHistoryToProjectDir,
			});
		} else if (sharesHistoryInProject(persisted)) {
			setSshRemoteConfig({
				enabled: false,
				remoteId: null,
				shareHistoryToProjectDir: true,
			});
		} else {
			setSshRemoteConfig(undefined);
		}

		// Load SSH remote configurations
		window.maestro.sshRemote
			.getConfigs()
			.then((result) => {
				if (stale) return;
				if (result.success && result.configs) {
					setSshRemotes(result.configs);
				}
			})
			.catch((err) => logger.error('Failed to load SSH remotes:', undefined, err));

		// Load per-session config (stored on the session/agent instance). The
		// provider-specific overrides come from `overrides` above.
		setCustomPath(overrides.customPath ?? '');
		// An agent set up before the typed field enabled Daybreak with
		// `--cyber-access-program` in Custom Arguments, where it is invisible
		// and unvalidated. Move it into the field; Save makes it stick. A
		// provider switch starts the new provider with no program.
		const legacy =
			!isProviderSwitch && session.toolType === 'codex' && !session.cyberAccessProgram
				? extractCodexCyberAccessFromArgs(overrides.customArgs ?? '')
				: null;
		setCustomArgs(legacy?.found ? legacy.rest : (overrides.customArgs ?? ''));
		setCyberAccessProgram(
			isProviderSwitch ? '' : (session.cyberAccessProgram ?? legacy?.program ?? '')
		);
		if (!hostManagesEnv) {
			setCustomEnvVars(overrides.customEnvVars ?? {});
			setCustomEnvVarsDisabled(overrides.customEnvVarsDisabled ?? {});
		}
		// Preserve the tri-state (undefined stays undefined) so an unconfigured
		// SSH agent keeps its "unset" signal instead of looking like explicit API.
		setEnableMaestroP(overrides.enableMaestroP);
		setMaestroPMode(overrides.maestroPMode ?? 'dynamic');
		setMaestroPPath(overrides.maestroPPath ?? '');
		// Provider-agnostic: a switch keeps them. Both default ON; `undefined`
		// (never configured) reads as enabled.
		setRetryOnAvailabilityErrors(resilienceEnabled(session.retryOnAvailabilityErrors));
		setRetryOnTokenExhaustion(resilienceEnabled(session.retryOnTokenExhaustion));
		setCodexAutoReset(session.codexAutoResetOnExhaustion === true);
		// When Codex is selected (including switching a non-Codex agent to Codex),
		// resolve an unset value to the Codex default (`app-server`). For other
		// providers, keep any stored Codex preference intact and leave unset as
		// undefined so saving a non-Codex agent does not stamp a Codex transport.
		setCodexTransport(
			selectedToolType === 'codex'
				? resolveCodexTransport({ toolType: 'codex', codexTransport: session.codexTransport })
				: isCodexTransport(session.codexTransport)
					? session.codexTransport
					: undefined
		);
		setHarnessControlMode(session.harnessControlMode === 'native' ? 'native' : 'current');
		setAcpPresetId(overrides.acpPresetId);

		return () => {
			stale = true;
		};
	}, [isOpen, session, selectedToolType]);

	// Seed the env var editor from the host's list (browser only). The reset is its
	// own effect so that a retry keeps the rows the user typed after a failed load.
	const sessionId = session?.id;
	const sessionToolType = session?.toolType;
	// From the live agent: `session` is the one the modal opened on, and every save writes the field.
	const browserTunnel =
		browserTunnelDraft ??
		isRemoteBrowserTunnelOn(
			existingSessions.find((agent) => agent.id === sessionId) ?? session ?? {}
		);
	useEffect(() => setBrowserTunnelDraft(undefined), [isOpen, sessionId]);
	useEffect(() => {
		if (!hostManagesEnv || !isOpen || !sessionId) return;
		setCustomEnvVars({});
		setCustomEnvVarsDisabled({});
	}, [hostManagesEnv, isOpen, sessionId]);
	useEffect(() => {
		if (!hostManagesEnv || !isOpen || !sessionId || !sessionToolType) return;
		let stale = false;
		setHostEnvVars(null);
		setHostEnvError('');
		window.maestro.sessions
			.getEnvVars(sessionId, sessionToolType)
			.then((entries) => {
				if (stale) return;
				const draft = agentEnvVarDraft(entries);
				setHostEnvVars(entries);
				setHostEnvError('');
				// A row the user added while this loaded stays.
				setCustomEnvVars((prev) => ({ ...draft.enabled, ...prev }));
				setCustomEnvVarsDisabled((prev) => ({ ...draft.disabled, ...prev }));
			})
			.catch((err: unknown) => {
				if (stale) return;
				logger.error('Failed to load agent environment variables:', undefined, err);
				setHostEnvError(`Could not load the saved environment variables: ${ipcErrorMessage(err)}`);
			});
		return () => {
			stale = true;
		};
	}, [hostManagesEnv, isOpen, sessionId, sessionToolType, hostEnvAttempt]);

	// Populate form when session changes or modal opens
	useEffect(() => {
		if (isOpen && session) {
			setInstanceName(session.name);
			setWorkingDir(session.projectRoot);
			setNudgeMessage(session.nudgeMessage || '');
			setNewSessionMessage(session.newSessionMessage || '');
			// Clone the grants so editing a row doesn't mutate the persisted array
			// in the session store before the user hits Save.
			setAdditionalDirectories((session.additionalDirectories ?? []).map((d) => ({ ...d })));
			// Only reset if different to avoid re-triggering the config loading effect
			setSelectedToolType((prev) => (prev === session.toolType ? prev : session.toolType));
			setSelectedUserResources(['']);
			setConvertProviderHistory(false);
			setSelectionRevision((v) => v + 1);
		}
	}, [isOpen, session?.id]);

	// Validate session name uniqueness (excluding current session)
	const validation = useMemo(() => {
		const name = instanceName.trim();
		if (!name || !session) {
			return { valid: true }; // Don't show errors until fields are filled
		}
		return validateEditSession(name, session.id, existingSessions);
	}, [instanceName, session, existingSessions]);

	// A missing remote ID does not make an enabled SSH draft local. The existing
	// path validator withholds checks until its remote is known.
	const isSshEnabled = useMemo(() => {
		return sshRemoteConfig?.enabled;
	}, [sshRemoteConfig]);

	const trimmedWorkingDir = workingDir.trim();
	// Compared as directories, so a trailing slash is not a move.
	const workingDirChanged =
		!!session &&
		trimmedWorkingDir !== '' &&
		!isSameDirectory(trimmedWorkingDir, session.projectRoot);
	// Discovery must never receive the placeholder of a value the host held back.
	const knownEnvVars = useMemo(
		() => (hostManagesEnv ? withoutHeldEnvValues(customEnvVars) : customEnvVars),
		[hostManagesEnv, customEnvVars]
	);
	// Match save semantics while retaining an existing explicit empty override.
	const draftEnvVars =
		Object.keys(knownEnvVars).length > 0 ||
		(selectedToolType === 'grok' && !providerChanged && session?.customEnvVars !== undefined)
			? knownEnvVars
			: undefined;
	const grokDiscoveryContext = useMemo<AgentDiscoveryRequest['context'] | undefined>(() => {
		// A completed refresh invalidates this context so the shared hook reloads it.
		void grokRefreshVersion;
		return isOpen &&
			selectedToolType === 'grok' &&
			loadedConfigFor?.session === session &&
			loadedConfigFor?.toolType === selectedToolType
			? {
					kind: 'draft',
					cwd: trimmedWorkingDir,
					customPath: customPath.trim() || undefined,
					customEnvVars: draftEnvVars,
					model: agentConfig.model?.trim(),
					effort: agentConfig[getEffortConfigKey(agent)]?.trim(),
					sshRemoteId: session?.sshRemoteId,
					sessionSshRemoteConfig: sshRemoteConfig?.enabled
						? {
								...sshRemoteConfig,
								workingDirOverride: workingDirChanged
									? trimmedWorkingDir
									: sshRemoteConfig.workingDirOverride || session?.projectRoot,
							}
						: { enabled: false, remoteId: null },
				}
			: undefined;
	}, [
		isOpen,
		selectedToolType,
		loadedConfigFor,
		session,
		trimmedWorkingDir,
		customPath,
		draftEnvVars,
		agentConfig,
		agent,
		sshRemoteConfig,
		workingDirChanged,
		grokRefreshVersion,
	]);
	const grokOptions = useAgentModelEffortOptions(
		grokDiscoveryContext ? 'grok' : undefined,
		grokDiscoveryContext
	);
	const currentGrokContext = useRef(grokDiscoveryContext);
	currentGrokContext.current = grokDiscoveryContext;
	useEffect(() => {
		currentGrokContext.current = grokDiscoveryContext;
		selectedToolTypeRef.current = isOpen ? selectedToolType : undefined;
		return () => {
			currentGrokContext.current = undefined;
			selectedToolTypeRef.current = undefined;
		};
	}, [grokDiscoveryContext, isOpen, selectedToolType]);
	const stationOwned = isStationPointer(session?.liftedTo);
	const hostingOn = useSettingsStore((s) => s.federationHostedAgents === true);
	const runsOnHost = !!session && hostedPointer(session, hostingOn) !== undefined;
	const workingDirBlocker = session ? workingDirectoryChangeBlocker(session) : null;
	// A local path is typed as well as picked, so it is checked for shape here
	// and for existence below. A remote path may start with `~`, which only the
	// remote shell can expand, so its shape is left to the remote check.
	const localWorkingDirRelative =
		workingDirChanged && !isSshEnabled && !isAbsolutePath(trimmedWorkingDir);

	// Validate the path (debounced): on the remote when SSH is enabled, locally
	// when a new local directory was typed. Prefer a newly entered directory,
	// then workingDirOverride (user-specified remote path), then session.projectRoot.
	const remotePathValidation = useRemotePathValidation({
		isSshEnabled: !!isSshEnabled,
		validateLocal: !isSshEnabled && !localWorkingDirRelative,
		path: workingDirChanged
			? trimmedWorkingDir
			: (sshRemoteConfig?.workingDirOverride ?? session?.projectRoot ?? ''),
		sshRemoteId: sshRemoteConfig?.remoteId,
	});
	// A NEW directory must be confirmed to exist before it is saved: it becomes
	// the spawn cwd, and a typo would strand every later launch. The existing
	// path is not gated, so an agent whose remote is offline can still have its
	// other settings edited.
	const newWorkingDirUnverified =
		workingDirChanged && (remotePathValidation.checking || !remotePathValidation.isDirectory);

	const workingDirError = useMemo(() => {
		if (!session) return undefined;
		if (!trimmedWorkingDir) return 'Working directory is required';
		if (localWorkingDirRelative) return 'Enter an absolute path';
		// The path status line below the field reports a missing directory, in every mode.
		return undefined;
	}, [session, trimmedWorkingDir, localWorkingDirRelative, workingDirChanged, isSshEnabled]);

	// Where Browse lists folders: this disk, the agent's remote, or `null` for an SSH draft whose
	// remote is not resolved yet (the picker says so rather than browse the wrong disk).
	const pickerRemoteId = isSshEnabled ? sshRemoteConfig?.remoteId || null : undefined;
	const handleSelectFolder = useCallback(async () => {
		const folder = await pickDirectory({
			sshRemoteId: pickerRemoteId,
			title: 'Select Working Directory',
			startPath: workingDir.trim() || undefined,
		});
		if (folder) setWorkingDir(folder);
	}, [pickerRemoteId, workingDir]);

	// The agent's own account's model access list (Daybreak compatibility).
	const codexModelAccess = useCodexModelAccess(selectedToolType, knownEnvVars, !!isSshEnabled);

	/**
	 * Advisory note for the context-window control when the stored value is NOT
	 * the one in use (#1370, following finding AD1).
	 *
	 * Only this surface can compute it: the decision needs the session AND its
	 * live usage stats, which `AgentConfigPanel` does not receive. The ranking
	 * itself is deliberately NOT re-derived here - `resolveContextWindow` is the
	 * same helper the header gauge resolves through, so the note and the gauge
	 * cannot disagree about which window won.
	 */
	const configOptionNotes = useMemo(() => {
		// The `session` prop is a snapshot taken when the modal opened
		// (`openModal('editAgent', { session })`), which is right for the form
		// fields - they must not change under someone mid-edit. The note describes
		// what the gauge is doing RIGHT NOW though, and a turn completing while
		// this is open changes that, so it reads the live store entry instead
		// (review of #1371).
		const current = liveSession ?? session;
		if (!current) return undefined;
		// Mid provider switch the panel already shows the NEW provider's config
		// while this would still describe the OLD provider's window, captioning
		// the wrong control. The switch clears the stored window anyway.
		if (providerChanged) return undefined;
		const activeTab = getActiveTab(current);
		const resolved = resolveContextWindow({
			customModel: current.customModel,
			customContextWindow: current.customContextWindow,
			contextWindowSource: current.contextWindowSource,
			reportedWindow: activeTab?.usageStats?.contextWindow,
			reportedResolved: activeTab?.usageStats?.contextWindowResolved,
			// Deliberately omitted: the agent-level configured window ranks BELOW
			// the stored value, so it can never be what overrides it. Leaving it
			// out keeps this from waiting on the async lookup the panel does not do.
		});
		// Nothing stored means nothing to override, and a value that won needs no
		// explaining.
		if (!current.customContextWindow || !isStoredContextWindowOverridden(resolved)) {
			return undefined;
		}
		const winner =
			resolved.source === 'model-marker'
				? `the selected model (${formatTokensCompact(resolved.window)})`
				: `the provider, which reports ${formatTokensCompact(resolved.window)}`;
		return {
			contextWindow: `Currently overridden by ${winner}. Edit this field to use your own value instead.`,
		};
	}, [liveSession, session, providerChanged]);

	// The opted-in conversion was refused or failed. Saving is never blocked on
	// it: the notice says so, and the save switches providers without converting.
	const conversionFailed =
		convertingProvider &&
		!migrationLoading &&
		!migrationSaving &&
		(!!migrationError || migrationPlan?.status === 'blocked');
	const conversionRunnable =
		convertingProvider && !!migrationPlan && migrationPlan.status !== 'blocked' && !migrationError;

	const handleSave = useCallback(async () => {
		if (!session || migrationSaving) return;
		// Wait for the plan being read; anything but a runnable plan saves plainly.
		if (convertingProvider && migrationLoading) return;
		const converting = conversionRunnable;
		const name = instanceName.trim();
		if (!name) return;

		// Validate before saving
		const result = validateEditSession(name, session.id, existingSessions);
		if (!result.valid || workingDirError || newWorkingDirUnverified) return;

		// Get model, contextWindow and effort from agentConfig (updated via onConfigChange).
		// Pass empty string to explicitly clear (distinguishes from undefined = never set)
		const modelValue = agentConfig.model?.trim() ?? undefined;
		const contextWindowValue =
			typeof agentConfig.contextWindow === 'number' && agentConfig.contextWindow > 0
				? agentConfig.contextWindow
				: undefined;
		// Provenance for that number (finding AD1). Only a value the user actually
		// moved off the seed counts as intent; an untouched round-trip keeps
		// whatever provenance the session already had, which for everything stored
		// before AD1 is none - so P1's "provider report wins" stands for it.
		const contextWindowSource =
			contextWindowValue === undefined
				? // Clearing the control clears the value, so its provenance goes with
					// it - keeping a stale 'user-edited' would let the NEXT value
					// inherit precedence nobody asked for.
					undefined
				: contextWindowValue !== seededContextWindowRef.current
					? ('user-edited' as const)
					: providerChanged
						? parkedOverrides.contextWindowSource
						: session.contextWindowSource;
		const effortValue = agentConfig[getEffortConfigKey(agent)]?.trim() ?? undefined;

		// Build per-session SSH remote config: ALWAYS pass explicitly to override any agent-level config.
		// Only an explicitly disabled/unconfigured draft is local. Keep enabled targets
		// without a remote ID unresolved so the host can refuse them instead of running locally.
		// `shareHistoryToProjectDir` is preserved independently of SSH enablement so a
		// locally-executed agent can still be flagged as remote-controlled.
		const sessionSshRemoteConfig = sshRemoteConfig?.enabled
			? {
					enabled: true,
					remoteId: sshRemoteConfig.remoteId,
					// Ensure workingDirOverride is set: a newly entered directory wins, then
					// the explicit override, then session's projectRoot (which is the remote
					// path the user originally configured).
					workingDirOverride: workingDirChanged
						? trimmedWorkingDir
						: sshRemoteConfig.workingDirOverride || session?.projectRoot || undefined,
					syncHistory: sshRemoteConfig.syncHistory,
					shareHistoryToProjectDir: sshRemoteConfig.shareHistoryToProjectDir,
				}
			: {
					enabled: false,
					remoteId: null,
					shareHistoryToProjectDir: sshRemoteConfig?.shareHistoryToProjectDir,
				};

		const formCustomPath = customPath.trim() || undefined;
		const formCustomArgs = customArgs.trim() || undefined;
		// A conversion owns the binary, arguments and account environment, so
		// only a value the user actually changed from the parked seed is sent
		// (and refused by the save, which asks for it in a separate edit).
		const editedFromParked = <T,>(value: T | undefined, parked: T | undefined) =>
			converting && canonicalJson(value ?? null) === canonicalJson(parked ?? null)
				? undefined
				: value;

		// Without the host's list there is nothing to compare an edit with: a variable
		// the host has switched off would look new. Other fields can still be saved.
		if (
			hostManagesEnv &&
			!hostEnvVars &&
			[...Object.keys(customEnvVars), ...Object.keys(customEnvVarsDisabled)].some(
				(key) => key !== BLANK_ENV_VAR_KEY
			)
		) {
			setHostEnvError(
				'The saved environment variables are not loaded, so your changes to them cannot be saved yet.'
			);
			return;
		}

		// Save with per-session config fields including model, contextWindow, and SSH config
		setMigrationSaving(true);
		setMigrationError('');
		try {
			let savedEnvVars = editedFromParked(draftEnvVars, parkedOverrides.customEnvVars);
			let savedEnvVarsDisabled =
				Object.keys(customEnvVarsDisabled).length > 0 ? customEnvVarsDisabled : undefined;
			if (hostManagesEnv) {
				const changes = hostEnvVars
					? diffAgentEnvVarDraft(hostEnvVars, customEnvVars, customEnvVarsDisabled)
					: [];
				if (changes.length > 0) {
					if (converting)
						throw new Error(
							'Save provider migration separately from binary, arguments or account environment edits'
						);
					// The rows are the current provider's. The switch parks them, so an
					// edit saved with it would not reach the provider the user picked.
					if (providerChanged)
						throw new Error(
							'Save the environment variable edits and the provider change separately'
						);
					setHostEnvVars(
						await window.maestro.sessions.editEnvVars(session.id, session.toolType, changes)
					);
				}
				const edited = changes.length > 0;
				// This client's own copy. After a switch it is what the incoming
				// provider parked, never the outgoing provider's live record.
				const own = providerChanged ? parkedOverrides : session;
				const ownEnvVars = edited
					? refreshOwnEnvVars(own.customEnvVars, customEnvVars, selectedToolType === 'grok')
					: own.customEnvVars;
				savedEnvVars = converting ? undefined : ownEnvVars;
				savedEnvVarsDisabled = edited
					? refreshOwnEnvVars(own.customEnvVarsDisabled, customEnvVarsDisabled)
					: own.customEnvVarsDisabled;
			}
			const saveArguments: Parameters<typeof onSave> = [
				session.id,
				name,
				providerChanged ? selectedToolType : undefined,
				nudgeMessage.trim() || undefined,
				newSessionMessage.trim() || undefined,
				editedFromParked(formCustomPath, parkedOverrides.customPath),
				editedFromParked(formCustomArgs, parkedOverrides.customArgs),
				savedEnvVars,
				modelValue,
				effortValue,
				contextWindowValue,
				sessionSshRemoteConfig,
				// Preserve the explicit tri-state: an explicit `false` (API) must NOT
				// collapse to `undefined`, or over SSH it reverts to the TUI default.
				enableMaestroP,
				enableMaestroP && maestroPPath.trim() ? maestroPPath.trim() : undefined,
				enableMaestroP ? maestroPMode : undefined,
				retryOnAvailabilityErrors,
				retryOnTokenExhaustion,
				normalizeAdditionalDirectories(additionalDirectories, homeDir),
				contextWindowSource,
				savedEnvVarsDisabled,
				workingDirChanged ? trimmedWorkingDir : undefined,
				codexAutoReset,
				codexTransport,
			];
			if (harnessControlMode === 'native') saveArguments[23] = 'native';
			if (converting) {
				// Limitations are shown as a notice; opting in and saving accepts them.
				saveArguments[24] = true;
				saveArguments[25] = selectedUserResources.map((p) => p.trim()).filter(Boolean);
				saveArguments[26] = migrationPlan?.id;
				saveArguments[27] = true;
			}
			if (cyberAccessProgram) saveArguments[28] = cyberAccessProgram;
			if (!browserTunnel) saveArguments[29] = false;
			if (acpPresetId) saveArguments[30] = acpPresetId;
			const saved = onSave(...saveArguments);
			if (saved) await saved;
			// Last, with its own message: everything else is saved by now.
			if (!(await savePianola())) return;
			onClose();
		} catch (error) {
			setMigrationError(error instanceof Error ? error.message : String(error));
		} finally {
			setMigrationSaving(false);
		}
	}, [
		migrationSaving,
		savePianola,
		convertingProvider,
		conversionRunnable,
		parkedOverrides,
		migrationPlan,
		migrationLoading,
		selectedUserResources,
		session,
		instanceName,
		workingDirChanged,
		trimmedWorkingDir,
		workingDirError,
		newWorkingDirUnverified,
		nudgeMessage,
		newSessionMessage,
		additionalDirectories,
		homeDir,
		customPath,
		customArgs,
		draftEnvVars,
		hostManagesEnv,
		hostEnvVars,
		customEnvVars,
		customEnvVarsDisabled,
		enableMaestroP,
		maestroPMode,
		maestroPPath,
		retryOnAvailabilityErrors,
		retryOnTokenExhaustion,
		codexAutoReset,
		codexTransport,
		harnessControlMode,
		cyberAccessProgram,
		browserTunnel,
		acpPresetId,
		agent,
		agentConfig,
		sshRemoteConfig,
		selectedToolType,
		providerChanged,
		onSave,
		onClose,
		existingSessions,
	]);

	// Refresh available models
	const refreshModels = useCallback(async () => {
		if (!agent?.capabilities?.supportsModelSelection) return;
		if (selectedToolType === 'grok') {
			if (!grokDiscoveryContext) return;
			// Refresh the host cache; only the shared hook may publish scoped results.
			await window.maestro.agents
				.getModels({
					providerId: 'grok',
					context: grokDiscoveryContext,
					forceRefresh: true,
				})
				.catch(() => undefined);
			if (currentGrokContext.current === grokDiscoveryContext) {
				setGrokRefreshVersion((value) => value + 1);
			}
			return;
		}
		setLoadingModels(true);
		try {
			const models = await window.maestro.agents.getModels(selectedToolType, true);
			if (selectedToolTypeRef.current === selectedToolType) setAvailableModels(models);
		} catch (err) {
			logger.error('Failed to refresh models:', undefined, err);
		} finally {
			if (selectedToolTypeRef.current === selectedToolType) setLoadingModels(false);
		}
	}, [selectedToolType, agent, grokDiscoveryContext]);

	// Refresh agent detection
	const handleRefreshAgent = useCallback(async () => {
		setRefreshingAgent(true);
		try {
			const result = await window.maestro.agents.refresh(selectedToolType);
			if (selectedToolTypeRef.current !== selectedToolType) return;
			const foundAgent = result.agents.find((a: AgentConfig) => a.id === selectedToolType);
			setAgent(foundAgent || null);
		} catch (error) {
			logger.error('Failed to refresh agent:', undefined, error);
		} finally {
			if (selectedToolTypeRef.current === selectedToolType) setRefreshingAgent(false);
		}
	}, [selectedToolType]);

	// Check if form is valid for submission
	// Path validation only blocks a NEW directory (newWorkingDirUnverified).
	// The existing path stays informational so an agent whose remote is offline
	// can still be edited.
	const baseFormValid =
		!!instanceName.trim() &&
		validation.valid &&
		!workingDirError &&
		!newWorkingDirUnverified &&
		!migrationSaving;
	const isFormValid = baseFormValid && !(convertingProvider && migrationLoading);

	// Handle keyboard shortcuts via window listener (Modal stops propagation on its backdrop)
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			// The folder picker sits above this modal and owns the keyboard while it is open.
			if (usePathPickerStore.getState().request) return;
			if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key === 's') && !e.shiftKey) {
				if (isImeComposing(e)) return;
				e.preventDefault();
				if (isFormValid) {
					handleSave();
				}
			}
		},
		{ enabled: isOpen, capture: true }
	);

	if (!isOpen || !session) return null;

	const noun = sessionNoun(session);
	const agentName = getAgentDisplayName(selectedToolType);
	// Whether a turn of this agent can run through the claude TUI, as the form
	// stands now, by the spawn's own rule (`claudeTurnMayUseTui()`): the same
	// answer for every agent that runs that way. A hosted agent's host runs it
	// as a local agent of its own.
	const usesInteractiveTokenSource =
		selectedToolType === 'claude-code' &&
		claudeTurnMayUseTui(
			{ enableMaestroP, maestroPMode, customPath: customPath.trim() || undefined },
			{ sshEnabled: !!isSshEnabled && !runsOnHost }
		);

	return (
		<Modal
			theme={theme}
			title={`Edit ${noun}: ${session.name}`}
			priority={MODAL_PRIORITIES.NEW_INSTANCE}
			onClose={onClose}
			width={600}
			initialFocusRef={nameInputRef}
			customHeader={
				<div
					className="p-4 border-b flex items-center justify-between shrink-0"
					style={{ borderColor: theme.colors.border }}
				>
					<h2 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
						Edit {noun}: {session.name}
					</h2>
					<div className="flex items-center gap-2">
						<button
							type="button"
							onClick={handleCopySessionId}
							className="flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-mono font-bold uppercase transition-colors hover:opacity-80"
							style={{
								backgroundColor: copiedId
									? theme.colors.success + '20'
									: theme.colors.accent + '20',
								color: copiedId ? theme.colors.success : theme.colors.accent,
								border: `1px solid ${copiedId ? theme.colors.success : theme.colors.accent}40`,
							}}
							title={copiedId ? 'Copied!' : `Click to copy: ${session.id}`}
						>
							{copiedId ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
							<span>{session.id.slice(0, 8)}</span>
						</button>
						<GhostIconButton onClick={onClose} ariaLabel="Close modal" color={theme.colors.textDim}>
							<X className="w-4 h-4" />
						</GhostIconButton>
					</div>
				</div>
			}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={() => void handleSave()}
					confirmLabel={
						migrationSaving && convertingProvider
							? migrationState === 'deferred'
								? 'Waiting for current turn'
								: 'Translating provider'
							: 'Save Changes'
					}
					confirmDisabled={!isFormValid}
				/>
			}
		>
			<div className="space-y-5">
				{/* Agent Name */}
				<FormInput
					ref={nameInputRef}
					id="edit-agent-name-input"
					theme={theme}
					label={`${noun} Name`}
					value={instanceName}
					onChange={setInstanceName}
					placeholder=""
					error={validation.errorField === 'name' ? validation.error : undefined}
					heightClass="p-2"
				/>

				{/* Agent Provider */}
				<div>
					<div
						className="block text-xs font-bold opacity-70 uppercase mb-2"
						style={{ color: theme.colors.textMain }}
					>
						Agent Provider
					</div>
					<ThemedSelect
						aria-label="Agent Provider"
						value={selectedToolType}
						options={providerOptions}
						theme={theme}
						disabled={migrationSaving}
						onChange={(value) => setSelectedToolType(value as ToolType)}
					/>
					<div className="mt-2 text-xs" style={{ color: theme.colors.textDim }}>
						Some providers support the ability to transfer sessions, memories, subagents, etc
						between them. They are denoted as {carryOverBadge} in the list.
					</div>
					{providerChanged && migrationActivity && (
						<div role="status" aria-live="polite" className="mt-2 flex items-center gap-2 text-xs">
							<Spinner size={14} color={theme.colors.accent} decorative />
							<span>{migrationActivity}</span>
						</div>
					)}
					{providerChanged && (
						<div
							className="mt-2 p-2 rounded border text-xs space-y-2"
							style={{
								borderColor: theme.colors.accent + '60',
								backgroundColor: theme.colors.accent + '10',
								color: theme.colors.textMain,
							}}
						>
							<div className="flex items-start gap-2">
								<Info className="w-3.5 h-3.5 mt-0.5 shrink-0" />
								<span>
									{convertingProvider
										? 'Tabs, transcripts, drafts, queue and file previews are preserved.'
										: `Tabs, transcripts, drafts, queue and file previews are kept. Each tab starts a new ${agentName} conversation; switching back to ${getAgentDisplayName(session.toolType)} resumes where it left off.`}
								</span>
							</div>
							{canConvertProvider && (
								<label
									className="flex items-start gap-2 px-2 py-1.5 rounded cursor-pointer transition-colors hover:bg-white/5"
									style={{ backgroundColor: theme.colors.bgActivity }}
								>
									<Checkbox
										theme={theme}
										checked={convertProviderHistory}
										disabled={migrationSaving}
										onChange={setConvertProviderHistory}
										className="mt-0.5"
										aria-label="Convert memory and session history"
									/>
									<div className="flex flex-col min-w-0">
										<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
											Convert memory and session history
										</span>
										<span className="text-2xs" style={{ color: theme.colors.textDim }}>
											Carry conversations, project memory and selected resources into {agentName} so
											tabs resume where they left off.
										</span>
									</div>
								</label>
							)}
							{convertingProvider && (
								<>
									{selectedUserResources.map((resource, index) => (
										<FormInput
											key={index}
											theme={theme}
											label={`Selected user resource ${index + 1} (optional)`}
											value={resource}
											onChange={(value) => {
												setSelectedUserResources((paths) =>
													paths.map((p, i) => (i === index ? value : p))
												);
												setMigrationPlan(null);
											}}
											placeholder="Absolute path to a selected skill, memory, instruction or subagent"
											disabled={migrationSaving}
										/>
									))}
									<div className="flex gap-3">
										<button
											type="button"
											disabled={migrationSaving}
											onClick={() => setSelectedUserResources((paths) => [...paths, ''])}
										>
											Add resource
										</button>
										<button
											type="button"
											disabled={migrationLoading || migrationSaving}
											onClick={() => setSelectionRevision((v) => v + 1)}
										>
											Review selection
										</button>
									</div>
									{migrationPlan && (
										<div>
											{migrationPlan.tabs.length} conversations, {migrationPlan.counts.records}{' '}
											native records, {migrationPlan.counts.artifacts} artifacts.{' '}
											{migrationPlan.status === 'deferred'
												? 'Migration waits for the current turn to finish.'
												: ''}
										</div>
									)}
									{migrationPlan?.limitations.map((limit, index) => (
										<div
											key={`${limit.code}-${index}`}
											style={{
												color:
													limit.severity === 'block' ? theme.colors.error : theme.colors.textDim,
											}}
										>
											{limit.message}
										</div>
									))}
								</>
							)}
						</div>
					)}
					{hostEnvError && (
						<div role="alert" className="mt-2 text-xs" style={{ color: theme.colors.error }}>
							{hostEnvError}{' '}
							<button
								type="button"
								className="underline"
								onClick={() => setHostEnvAttempt((attempt) => attempt + 1)}
							>
								Load again
							</button>
						</div>
					)}
					{migrationError && (
						<div role="alert" className="mt-2 text-xs" style={{ color: theme.colors.error }}>
							{migrationError}
						</div>
					)}
					{conversionFailed && (
						<div className="mt-2 text-xs" style={{ color: theme.colors.textDim }}>
							The conversion cannot run, so saving switches providers without converting.
						</div>
					)}
				</div>

				{/* Agent Resilience: auto-retry toggles (default ON), editable post-creation. */}
				<AgentResilienceSection
					theme={theme}
					retryOnAvailabilityErrors={retryOnAvailabilityErrors}
					retryOnTokenExhaustion={retryOnTokenExhaustion}
					onChangeAvailability={setRetryOnAvailabilityErrors}
					onChangeTokenExhaustion={setRetryOnTokenExhaustion}
				/>

				{/* Chain of thought export. The section saves its own changes the
				    moment they are made, into the feature's own store. It hands this
				    dialog no state on purpose: nothing of it may reach `onSave`, and
				    through that the Session object. */}
				<AgentCotExportSection
					theme={theme}
					agentId={session.id}
					agentName={session.name}
					supportsReasoning={agent?.capabilities?.supportsThinkingDisplay !== false}
					usesInteractiveTokenSource={usesInteractiveTokenSource}
				/>

				{/* Working Directory */}
				<div>
					<FormInput
						id="edit-agent-working-dir-input"
						theme={theme}
						label="Working Directory"
						value={workingDir}
						onChange={setWorkingDir}
						placeholder="Select directory..."
						error={workingDirError}
						helperText={
							workingDirBlocker ??
							(workingDirChanged
								? 'On save, the Files panel, Auto Run folder, and git follow the new directory. Conversations the provider stored under the old path may not resume.'
								: undefined)
						}
						disabled={!!workingDirBlocker}
						monospace
						heightClass="p-2"
						addon={
							<button
								type="button"
								onClick={handleSelectFolder}
								disabled={!!workingDirBlocker}
								className={`p-2 rounded border transition-colors ${workingDirBlocker ? 'opacity-40 cursor-not-allowed' : 'row-hover'}`}
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								title="Browse folders"
								aria-label="Browse folders"
							>
								<Folder className="w-5 h-5" />
							</button>
						}
					/>
					{/* Path status, drawn the same way for a local and a remote directory */}
					<RemotePathStatus theme={theme} validation={remotePathValidation} />
				</div>

				{/* Additional Directories: extra read/write grants beyond the working dir */}
				<AdditionalDirectoriesSection
					theme={theme}
					directories={additionalDirectories}
					onChange={setAdditionalDirectories}
					sshRemoteId={pickerRemoteId}
					nativelyEnforced={nativeDirectoryGrants}
					wholeDirectoryOnly={isNativeOnlyProvider(selectedToolType)}
				/>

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

				{pianola.offered && (
					<PianolaField
						theme={theme}
						value={pianola.value}
						onChange={pianola.setValue}
						error={pianola.error}
					/>
				)}

				{/* Agent Configuration (custom path, args, env vars, agent-specific settings) */}
				{/* Per-session config (path, args, env vars) saved on modal save, not on blur */}
				{agent && (
					<div>
						<div
							className="block text-xs font-bold opacity-70 uppercase mb-2"
							style={{ color: theme.colors.textMain }}
						>
							{agentName} Settings
						</div>
						<AgentConfigPanel
							theme={theme}
							agent={agent}
							configOptionNotes={
								selectedToolType === 'grok'
									? {
											...configOptionNotes,
											model:
												grokOptions.modelStatus === 'discovered'
													? undefined
													: 'Model discovery unavailable. Keep or enter a model manually.',
											[getEffortConfigKey(agent)]:
												grokOptions.effortStatus === 'discovered'
													? undefined
													: 'Effort discovery unavailable. Keep or enter an effort manually.',
										}
									: configOptionNotes
							}
							customPath={customPath}
							onCustomPathChange={setCustomPath}
							onCustomPathBlur={() => {
								/* Saved on modal save */
							}}
							customArgs={customArgs}
							onCustomArgsChange={setCustomArgs}
							onCustomArgsBlur={() => {
								/* Saved on modal save */
							}}
							customEnvVars={customEnvVars}
							customEnvVarsDisabled={customEnvVarsDisabled}
							onEnvVarToggle={(key, nextEnabled) => {
								// Move the var between the two records, value intact.
								const from = nextEnabled ? customEnvVarsDisabled : customEnvVars;
								const setFrom = nextEnabled ? setCustomEnvVarsDisabled : setCustomEnvVars;
								const setTo = nextEnabled ? setCustomEnvVars : setCustomEnvVarsDisabled;
								const value = from[key] ?? '';
								const remaining = { ...from };
								delete remaining[key];
								setFrom(remaining);
								setTo((prev) => ({ ...prev, [key]: value }));
							}}
							onEnvVarKeyChange={(oldKey, newKey, value, enabled) => {
								const setVars = enabled === false ? setCustomEnvVarsDisabled : setCustomEnvVars;
								setVars((prev) => {
									const newVars = { ...prev };
									delete newVars[oldKey];
									newVars[newKey] = value;
									return newVars;
								});
							}}
							onEnvVarValueChange={(key, value, enabled) => {
								const setVars = enabled === false ? setCustomEnvVarsDisabled : setCustomEnvVars;
								setVars((prev) => ({ ...prev, [key]: value }));
							}}
							onEnvVarRemove={(key, enabled) => {
								const setVars = enabled === false ? setCustomEnvVarsDisabled : setCustomEnvVars;
								setVars((prev) => {
									const newVars = { ...prev };
									delete newVars[key];
									return newVars;
								});
							}}
							onEnvVarAdd={() => {
								setCustomEnvVars((prev) => withBlankEnvVarRow(prev));
							}}
							onEnvVarsReplace={(vars, disabledVars) => {
								setCustomEnvVars(vars);
								setCustomEnvVarsDisabled(disabledVars);
							}}
							onEnvVarsBlur={() => {
								/* Saved on modal save */
							}}
							agentConfig={agentConfig}
							onConfigChange={(key, value) => {
								setAgentConfig((prev) => ({ ...prev, [key]: value }));
							}}
							onConfigBlur={(key, value) => {
								// model, contextWindow and effort are per-session: they are saved on
								// modal save and must never leak into the agent-level config, which
								// only supplies the defaults for newly created agents.
								const effortKey = getEffortConfigKey(agent);
								if (key === 'model' || key === 'contextWindow' || key === effortKey) return;

								// agents:setConfig replaces the whole object, so rebuild from the
								// agent-level config we loaded: dropping the per-session keys from
								// `agentConfig` alone would erase the agent-level model/effort
								// defaults every time an unrelated option was edited.
								const {
									model: _model,
									contextWindow: _contextWindow,
									[effortKey]: _effort,
									...otherConfig
								} = { ...agentConfig, [key]: value };
								void window.maestro.agents
									.setConfig(selectedToolType, { ...globalConfigRef.current, ...otherConfig })
									.catch((error) => {
										logger.error(
											`Failed to persist config for ${selectedToolType}:`,
											undefined,
											error
										);
									});
							}}
							availableModels={selectedToolType === 'grok' ? grokOptions.models : availableModels}
							loadingModels={
								selectedToolType === 'grok'
									? !!grokDiscoveryContext && !grokOptions.loaded
									: loadingModels
							}
							onRefreshModels={refreshModels}
							dynamicOptions={
								selectedToolType === 'grok'
									? { [getEffortConfigKey(agent)]: grokOptions.efforts }
									: editDynamicOptions
							}
							loadingDynamicOptions={
								selectedToolType === 'grok'
									? !!grokDiscoveryContext && !grokOptions.loaded
									: editLoadingDynamicOptions
							}
							onRefreshAgent={handleRefreshAgent}
							refreshingAgent={refreshingAgent}
							showBuiltInEnvVars
							isSshEnabled={isSshEnabled}
							sshRemoteId={sshRemoteConfig?.remoteId ?? undefined}
							runsOnHost={runsOnHost}
							enableMaestroP={enableMaestroP}
							onEnableMaestroPChange={setEnableMaestroP}
							maestroPMode={maestroPMode}
							onMaestroPModeChange={setMaestroPMode}
							maestroPPath={maestroPPath}
							onMaestroPPathChange={setMaestroPPath}
							onMaestroPPathBlur={() => {
								/* Saved on modal save */
							}}
							detectedMaestroPPath={detectedMaestroPPath}
							codexAutoResetOnExhaustion={codexAutoReset}
							onCodexAutoResetChange={setCodexAutoReset}
							codexTransport={codexTransport}
							onCodexTransportChange={setCodexTransport}
							harnessControlMode={harnessControlMode}
							onHarnessControlModeChange={setHarnessControlMode}
							cyberAccessProgram={cyberAccessProgram}
							onCyberAccessProgramChange={setCyberAccessProgram}
							codexModelAccess={codexModelAccess}
							acpPresetId={acpPresetId}
							onAcpPresetChange={setAcpPresetId}
						/>
					</div>
				)}

				{/* Independently managed agents can share mirrored history even if no
				    SSH hosts are configured, so keep their selector in that case. */}
				{stationOwned ? (
					<p className="text-sm" style={{ color: theme.colors.textDim }}>
						This agent runs on its Federation station. Change its SSH settings there.
					</p>
				) : (
					<>
						<SshRemoteSelector
							theme={theme}
							sshRemotes={sshRemotes}
							sshRemoteConfig={sshRemoteConfig}
							onSshRemoteConfigChange={setSshRemoteConfig}
						/>
						{session && (
							<HostedAgentSection
								theme={theme}
								session={session}
								sshRemotes={sshRemotes}
								draftRemoteId={sshRemoteConfig?.enabled ? sshRemoteConfig.remoteId : null}
							/>
						)}
					</>
				)}

				{session &&
					runsOnAnotherMachine({
						...session,
						// The draft decides, so the switch appears as a remote is picked.
						...(stationOwned ? {} : { sessionSshRemoteConfig: sshRemoteConfig }),
					}) && (
						<BrowserTunnelSection
							theme={theme}
							enabled={browserTunnel}
							onChange={setBrowserTunnelDraft}
						/>
					)}
			</div>
		</Modal>
	);
}
