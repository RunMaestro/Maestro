import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Info, Copy, Check, X, Folder } from 'lucide-react';
import { GhostIconButton } from '../ui/GhostIconButton';
import { AgentResilienceSection } from './AgentResilienceSection';
import { resilienceEnabled } from '../../../shared/agentConstants';
import { normalizeAdditionalDirectories } from '../../../shared/additionalDirectories';
import { formatTokensCompact } from '../../../shared/formatters';
import { getActiveTab } from '../../utils/tabHelpers';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import {
	resolveContextWindow,
	isStoredContextWindowOverridden,
} from '../../utils/contextWindowPrecedence';
import type { AdditionalDirectory, AgentConfig, ToolType } from '../../types';
import type { SshRemoteConfig, AgentSshRemoteConfig } from '../../../shared/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { validateEditSession } from '../../utils/sessionValidation';
import { FormInput } from '../ui/FormInput';
import { Modal, ModalFooter } from '../ui/Modal';
import { AdditionalDirectoriesSection } from '../shared/AdditionalDirectoriesSection';
import { AgentConfigPanel } from '../shared/AgentConfigPanel';
import { useHomeDir } from '../../hooks/utils/useHomeDir';
import { SshRemoteSelector } from '../shared/SshRemoteSelector';
import { getEffortConfigKey } from '../../utils/agentEffort';
import { safeClipboardWrite } from '../../utils/clipboard';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useRemotePathValidation } from '../../hooks/agent/useRemotePathValidation';
import { NudgeMessageField } from './NudgeMessageField';
import { RemotePathStatus } from './RemotePathStatus';
import type { EditAgentModalProps } from './types';
import { SUPPORTED_AGENTS, NEW_SESSION_MESSAGE_MAX_LENGTH } from './types';
import { logger } from '../../utils/logger';
import { isAbsolutePath } from '../../../shared/formatters';
import { workingDirectoryChangeBlocker } from '../../utils/agentWorkingDirectory';
import { isSameDirectory } from '../../../shared/sameDirectory';
import { withBlankEnvVarRow } from '../../../shared/envVarCatalog';
import {
	extractCodexCyberAccessFromArgs,
	type CodexCyberAccessProgram,
} from '../../../shared/codexCyberAccess';
import { useCodexModelAccess } from '../../hooks/agent/useCodexModelAccess';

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
	const [additionalDirectories, setAdditionalDirectories] = useState<AdditionalDirectory[]>([]);
	const homeDir = useHomeDir();
	const [agent, setAgent] = useState<AgentConfig | null>(null);
	const [agentConfig, setAgentConfig] = useState<Record<string, any>>({});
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
	// Codex Daybreak program. '' is Off.
	const [cyberAccessProgram, setCyberAccessProgram] = useState<CodexCyberAccessProgram | ''>('');
	const [editDynamicOptions, setEditDynamicOptions] = useState<Record<string, string[]>>({});
	const [editLoadingDynamicOptions, setEditLoadingDynamicOptions] = useState(false);
	const [refreshingAgent, setRefreshingAgent] = useState(false);
	const [copiedId, setCopiedId] = useState(false);
	// Provider change state
	const [selectedToolType, setSelectedToolType] = useState<ToolType>(
		session?.toolType ?? 'claude-code'
	);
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
		if (!isOpen || !session) return;

		let stale = false;
		const activeToolType = selectedToolType;
		const isProviderSwitch = activeToolType !== session.toolType;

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
				if (foundAgent?.capabilities?.supportsModelSelection) {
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
				if (dynamicSelects && dynamicSelects.length > 0) {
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
				if (isProviderSwitch) {
					// When provider changed, use agent-level defaults for the new provider
					setAgentConfig(globalConfig);
					// The new provider's default is the seed, so leaving it alone is not
					// an edit. The provider switch clears the old override anyway.
					seededContextWindowRef.current = globalConfig.contextWindow;
				} else {
					// Empty string means explicitly cleared, undefined means never set (use agent-level default)
					const effortKey = getEffortConfigKey(foundAgent);
					const modelValue =
						session.customModel !== undefined ? session.customModel : (globalConfig.model ?? '');
					const contextWindowValue = session.customContextWindow ?? globalConfig.contextWindow;
					// Remember what the control was SEEDED with so save can tell an
					// actual edit from an untouched round-trip. Seeding from
					// `globalConfig.contextWindow` when the session has no override is
					// exactly how the agent-level default gets materialized into a
					// per-session value just by opening this modal and pressing Save
					// (finding P1); without this the write would be indistinguishable
					// from a deliberate choice (finding AD1).
					seededContextWindowRef.current = contextWindowValue;
					const effortValue =
						session.customEffort !== undefined
							? session.customEffort
							: (globalConfig[effortKey] ?? '');
					setAgentConfig({
						...globalConfig,
						model: modelValue,
						contextWindow: contextWindowValue,
						[effortKey]: effortValue,
					});
				}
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
		if (persisted?.enabled && persisted.remoteId) {
			setSshRemoteConfig({
				enabled: true,
				remoteId: persisted.remoteId,
				workingDirOverride: persisted.workingDirOverride,
				syncHistory: persisted.syncHistory,
				shareHistoryToProjectDir: persisted.shareHistoryToProjectDir,
			});
		} else if (persisted?.shareHistoryToProjectDir) {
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

		// Load per-session config (stored on the session/agent instance)
		// When provider changed, clear provider-specific overrides
		if (isProviderSwitch) {
			setCustomPath('');
			setCustomArgs('');
			setCustomEnvVars({});
			setCustomEnvVarsDisabled({});
			setEnableMaestroP(undefined);
			setMaestroPMode('dynamic');
			setMaestroPPath('');
			setRetryOnAvailabilityErrors(true);
			setRetryOnTokenExhaustion(true);
			setCyberAccessProgram('');
		} else {
			setCustomPath(session.customPath ?? '');
			// An agent set up before the typed field enabled Daybreak with
			// `--cyber-access-program` in Custom Arguments, where it is invisible
			// and unvalidated. Move it into the field; Save makes it stick.
			const legacy =
				session.toolType === 'codex' && !session.cyberAccessProgram
					? extractCodexCyberAccessFromArgs(session.customArgs ?? '')
					: null;
			setCustomArgs(legacy?.found ? legacy.rest : (session.customArgs ?? ''));
			setCyberAccessProgram(session.cyberAccessProgram ?? legacy?.program ?? '');
			setCustomEnvVars(session.customEnvVars ?? {});
			setCustomEnvVarsDisabled(session.customEnvVarsDisabled ?? {});
			// Preserve the tri-state (undefined stays undefined) so an unconfigured
			// SSH agent keeps its "unset" signal instead of looking like explicit API.
			setEnableMaestroP(session.enableMaestroP);
			setMaestroPMode(session.maestroPMode ?? 'dynamic');
			setMaestroPPath(session.maestroPPath ?? '');
			// Both default ON; `undefined` (never configured) reads as enabled.
			setRetryOnAvailabilityErrors(resilienceEnabled(session.retryOnAvailabilityErrors));
			setRetryOnTokenExhaustion(resilienceEnabled(session.retryOnTokenExhaustion));
			setCodexAutoReset(session.codexAutoResetOnExhaustion === true);
		}

		return () => {
			stale = true;
		};
	}, [isOpen, session, selectedToolType]);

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
		}
	}, [isOpen, session]);

	// Validate session name uniqueness (excluding current session)
	const validation = useMemo(() => {
		const name = instanceName.trim();
		if (!name || !session) {
			return { valid: true }; // Don't show errors until fields are filled
		}
		return validateEditSession(name, session.id, existingSessions);
	}, [instanceName, session, existingSessions]);

	// Check if SSH remote is enabled
	const isSshEnabled = useMemo(() => {
		return sshRemoteConfig?.enabled && !!sshRemoteConfig?.remoteId;
	}, [sshRemoteConfig]);

	// Get SSH remote host for display
	const sshRemoteHost = useMemo(() => {
		if (!isSshEnabled) return undefined;
		const remoteId = sshRemoteConfig?.remoteId;
		if (!remoteId) return undefined;
		const remote = sshRemotes.find((r) => r.id === remoteId);
		return remote?.host;
	}, [isSshEnabled, sshRemoteConfig?.remoteId, sshRemotes]);

	const trimmedWorkingDir = workingDir.trim();
	// Compared as directories, so a trailing slash is not a move.
	const workingDirChanged =
		!!session &&
		trimmedWorkingDir !== '' &&
		!isSameDirectory(trimmedWorkingDir, session.projectRoot);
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
		validateLocal: workingDirChanged && !isSshEnabled && !localWorkingDirRelative,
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
		// The SSH status line below the field reports remote failures.
		if (workingDirChanged && !isSshEnabled && remotePathValidation.error) {
			return remotePathValidation.error;
		}
		return undefined;
	}, [
		session,
		trimmedWorkingDir,
		localWorkingDirRelative,
		workingDirChanged,
		isSshEnabled,
		remotePathValidation.error,
	]);

	const handleSelectFolder = useCallback(async () => {
		const folder = await window.maestro.dialog.selectFolder();
		if (folder) setWorkingDir(folder);
	}, []);

	// The agent's own account's model access list (Daybreak compatibility).
	const codexModelAccess = useCodexModelAccess(selectedToolType, customEnvVars, !!isSshEnabled);

	/** Live store entry for this agent; see the snapshot note in the memo below. */
	const liveSession = useSessionStore(selectSessionById(session?.id ?? ''));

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

	const handleSave = useCallback(() => {
		if (!session) return;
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
					: session.contextWindowSource;
		const effortValue = agentConfig[getEffortConfigKey(agent)]?.trim() ?? undefined;

		// Build per-session SSH remote config: ALWAYS pass explicitly to override any agent-level config.
		// When disabled or no remoteId, we explicitly pass enabled: false to ensure local execution.
		// `shareHistoryToProjectDir` is preserved independently of SSH enablement so a
		// locally-executed agent can still be flagged as remote-controlled.
		const sessionSshRemoteConfig =
			sshRemoteConfig?.enabled && sshRemoteConfig?.remoteId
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

		// Save with per-session config fields including model, contextWindow, and SSH config
		onSave(
			session.id,
			name,
			providerChanged ? selectedToolType : undefined,
			nudgeMessage.trim() || undefined,
			newSessionMessage.trim() || undefined,
			customPath.trim() || undefined,
			customArgs.trim() || undefined,
			Object.keys(customEnvVars).length > 0 ? customEnvVars : undefined,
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
			Object.keys(customEnvVarsDisabled).length > 0 ? customEnvVarsDisabled : undefined,
			workingDirChanged ? trimmedWorkingDir : undefined,
			codexAutoReset,
			cyberAccessProgram || undefined
		);
		onClose();
	}, [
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
		customEnvVars,
		customEnvVarsDisabled,
		enableMaestroP,
		maestroPMode,
		maestroPPath,
		retryOnAvailabilityErrors,
		retryOnTokenExhaustion,
		codexAutoReset,
		cyberAccessProgram,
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
		setLoadingModels(true);
		try {
			const models = await window.maestro.agents.getModels(selectedToolType, true);
			setAvailableModels(models);
		} catch (err) {
			logger.error('Failed to refresh models:', undefined, err);
		} finally {
			setLoadingModels(false);
		}
	}, [selectedToolType, agent]);

	// Refresh agent detection
	const handleRefreshAgent = useCallback(async () => {
		setRefreshingAgent(true);
		try {
			const result = await window.maestro.agents.refresh(selectedToolType);
			const foundAgent = result.agents.find((a: AgentConfig) => a.id === selectedToolType);
			setAgent(foundAgent || null);
		} catch (error) {
			logger.error('Failed to refresh agent:', undefined, error);
		} finally {
			setRefreshingAgent(false);
		}
	}, [selectedToolType]);

	// Check if form is valid for submission
	const isFormValid = useMemo(() => {
		// Path validation only blocks a NEW directory (newWorkingDirUnverified).
		// The existing path stays informational so an agent whose remote is offline
		// can still be edited.
		return (
			!!instanceName.trim() && validation.valid && !workingDirError && !newWorkingDirUnverified
		);
	}, [instanceName, validation.valid, workingDirError, newWorkingDirUnverified]);

	// Handle keyboard shortcuts via window listener (Modal stops propagation on its backdrop)
	useEffect(() => {
		if (!isOpen) return;
		const handler = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key === 's') && !e.shiftKey) {
				e.preventDefault();
				if (isFormValid) {
					handleSave();
				}
			}
		};
		window.addEventListener('keydown', handler, true);
		return () => window.removeEventListener('keydown', handler, true);
	}, [isOpen, isFormValid, handleSave]);

	if (!isOpen || !session) return null;

	const agentName = getAgentDisplayName(selectedToolType);

	return (
		<Modal
			theme={theme}
			title={`Edit Agent: ${session.name}`}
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
						Edit Agent: {session.name}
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
					onConfirm={handleSave}
					confirmLabel="Save Changes"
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
					label="Agent Name"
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
					<select
						value={selectedToolType}
						onChange={(e) => setSelectedToolType(e.target.value as ToolType)}
						className="w-full p-2 rounded border bg-transparent outline-none text-sm"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							backgroundColor: theme.colors.bgMain,
						}}
					>
						{SUPPORTED_AGENTS.map((agentId) => (
							<option key={agentId} value={agentId}>
								{getAgentDisplayName(agentId)}
							</option>
						))}
					</select>
					{providerChanged && (
						<div
							className="mt-2 p-2 rounded border text-xs flex items-start gap-2"
							style={{
								borderColor: theme.colors.accent + '60',
								backgroundColor: theme.colors.accent + '10',
								color: theme.colors.accent,
							}}
						>
							<Info className="w-3.5 h-3.5 mt-0.5 shrink-0" />
							<span>
								Your tabs and their transcripts are kept. Each provider remembers its own session
								per tab, so switching back picks up where you left off. Any turn already running
								finishes on the current provider.
							</span>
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

				{/* Working Directory */}
				<div>
					<FormInput
						id="edit-agent-working-dir-input"
						theme={theme}
						label="Working Directory"
						value={workingDir}
						onChange={setWorkingDir}
						placeholder={
							isSshEnabled
								? `Enter remote path${sshRemoteHost ? ` on ${sshRemoteHost}` : ''} (e.g., /home/user/project)`
								: 'Select directory...'
						}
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
								disabled={isSshEnabled || !!workingDirBlocker}
								className={`p-2 rounded border transition-colors ${isSshEnabled || workingDirBlocker ? 'opacity-40 cursor-not-allowed' : 'row-hover'}`}
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								title={
									isSshEnabled
										? `Folder picker unavailable for SSH remote${sshRemoteHost ? ` (${sshRemoteHost})` : ''}. Enter the remote path manually.`
										: 'Browse folders'
								}
								aria-label="Browse folders"
							>
								<Folder className="w-5 h-5" />
							</button>
						}
					/>
					{/* Remote path validation status (only shown when SSH is enabled) */}
					{isSshEnabled && (
						<RemotePathStatus
							theme={theme}
							validation={remotePathValidation}
							remoteHost={sshRemoteHost || 'remote'}
						/>
					)}
				</div>

				{/* Additional Directories: extra read/write grants beyond the working dir */}
				<AdditionalDirectoriesSection
					theme={theme}
					directories={additionalDirectories}
					onChange={setAdditionalDirectories}
					disableBrowse={!!isSshEnabled}
					nativelyEnforced={!!agent?.capabilities?.supportsAdditionalDirectories}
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
							configOptionNotes={configOptionNotes}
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
							availableModels={availableModels}
							loadingModels={loadingModels}
							onRefreshModels={refreshModels}
							dynamicOptions={editDynamicOptions}
							loadingDynamicOptions={editLoadingDynamicOptions}
							onRefreshAgent={handleRefreshAgent}
							refreshingAgent={refreshingAgent}
							showBuiltInEnvVars
							isSshEnabled={isSshEnabled}
							sshRemoteId={sshRemoteConfig?.remoteId ?? undefined}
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
							cyberAccessProgram={cyberAccessProgram}
							onCyberAccessProgramChange={setCyberAccessProgram}
							codexModelAccess={codexModelAccess}
						/>
					</div>
				)}

				{/* SSH Remote Execution - Top Level.
				    Always rendered (not gated on sshRemotes.length) because the
				    "remote-controlled" toggle inside is meaningful even when no
				    local remotes exist - it lets a Maestro SSH'd into this
				    machine see mirrored history for this agent. */}
				<SshRemoteSelector
					theme={theme}
					sshRemotes={sshRemotes}
					sshRemoteConfig={sshRemoteConfig}
					onSshRemoteConfigChange={setSshRemoteConfig}
				/>
			</div>
		</Modal>
	);
}
