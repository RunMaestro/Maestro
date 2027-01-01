import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
	Folder,
	AlertTriangle,
	ChevronDown,
	ChevronRight,
	Download,
	ImagePlus,
	SlidersHorizontal,
	Wand2,
	X,
} from 'lucide-react';
import type { AdditionalDirectory, AgentConfig, Session, ToolType } from '../../types';
import type { SshRemoteConfig, AgentSshRemoteConfig } from '../../../shared/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { validateNewSession } from '../../utils/sessionValidation';
import { isAdaptiveModeDefaultOn, resilienceEnabled } from '../../../shared/agentConstants';
import { normalizeAdditionalDirectories } from '../../../shared/additionalDirectories';
import { getBasename } from '../../../shared/formatters';
import { FormInput } from '../ui/FormInput';
import { AdditionalDirectoriesSection } from '../shared/AdditionalDirectoriesSection';
import { AgentResilienceSection } from './AgentResilienceSection';
import { Modal, ModalFooter } from '../ui/Modal';
import { FuturisticWarpBackdrop } from './FuturisticWarpBackdrop';
import { SshRemoteSelector } from '../shared/SshRemoteSelector';
import { ThemedSelect } from '../shared/ThemedSelect';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore, selectModalData } from '../../stores/modalStore';
import { deriveQuickAgentDefaults } from '../../../shared/quickAgentDefaults';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import type { AgentDebugInfo, NewInstanceModalProps } from './types';
import { SUPPORTED_AGENTS, NEW_SESSION_MESSAGE_MAX_LENGTH } from './types';
import { useRemotePathValidation } from '../../hooks/agent/useRemotePathValidation';
import { NudgeMessageField } from './NudgeMessageField';
import { RemotePathStatus } from './RemotePathStatus';
import { AgentPickerGrid } from './AgentPickerGrid';
import {
	filterToAvailableProviders,
	providerLocationLabel,
} from '../../utils/providerAvailability';
import { logger } from '../../utils/logger';
import { getEffortConfigKey, readEffortFromConfig } from '../../utils/agentEffort';
import { gitService } from '../../services/git';
import { withBlankEnvVarRow } from '../../../shared/envVarCatalog';
import type { CodexCyberAccessProgram } from '../../../shared/codexCyberAccess';
import { useCodexModelAccess } from '../../hooks/agent/useCodexModelAccess';

export function QuickNewInstanceModal({
	isOpen,
	onClose,
	onCreate,
	theme,
	existingSessions,
	sourceSession,
	presetGroupId,
	presetWorkingDir,
	onOpenWizard,
	wizardAvailable = false,
	defaultShowAdvanced = false,
}: NewInstanceModalProps) {
	const defaultWorkingFolder = useSettingsStore((s) => s.defaultWorkingFolder);
	const setDefaultWorkingFolder = useSettingsStore((s) => s.setDefaultWorkingFolder);
	const lastUsedAgentId = useSettingsStore((s) => s.lastUsedAgentId);
	const setLastUsedAgentId = useSettingsStore((s) => s.setLastUsedAgentId);
	const lastUsedAgentModel = useSettingsStore((s) => s.lastUsedAgentModel);
	const setLastUsedAgentModel = useSettingsStore((s) => s.setLastUsedAgentModel);

	const [initialPrompt, setInitialPrompt] = useState('');
	const [stagedImages, setStagedImages] = useState<string[]>([]);
	const [isDraggingImage, setIsDraggingImage] = useState(false);
	const dragDepthRef = useRef(0);
	const imageFileInputRef = useRef<HTMLInputElement>(null);
	const isSubmittingRef = useRef(false);
	const modalOpenGenRef = useRef(0);
	const [showAdvanced, setShowAdvanced] = useState<boolean>(
		Boolean(sourceSession || defaultShowAdvanced)
	);
	const [agents, setAgents] = useState<AgentConfig[]>([]);
	const [selectedAgent, setSelectedAgent] = useState('');
	const [expandedAgent, setExpandedAgent] = useState<string | null>(null);
	const [showAllProviders, setShowAllProviders] = useState(false);
	const [workingDir, setWorkingDir] = useState('');
	const [additionalDirectories, setAdditionalDirectories] = useState<AdditionalDirectory[]>([]);
	const [instanceName, setInstanceName] = useState('');
	const [nudgeMessage, setNudgeMessage] = useState('');
	const [newSessionMessage, setNewSessionMessage] = useState('');
	const [loading, setLoading] = useState(true);
	const [refreshingAgent, setRefreshingAgent] = useState<string | null>(null);
	const [installingAgent, setInstallingAgent] = useState<string | null>(null);
	const [installError, setInstallError] = useState<string | null>(null);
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

	const nameInputRef = useRef<HTMLInputElement>(null);
	const promptInputRef = useRef<HTMLTextAreaElement>(null);
	const agentsRef = useRef<AgentConfig[]>(agents);
	agentsRef.current = agents;
	const attemptedModelLoadsRef = useRef<Set<string>>(new Set());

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

	const readImageFiles = React.useCallback((files: Iterable<File>) => {
		const MAX_STAGED_IMAGES = 10;
		const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
		const allowedMimeTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
		const imageExtRegex = /\.(png|jpe?g|gif|webp)$/i;
		const openGen = modalOpenGenRef.current;

		for (const file of files) {
			if (file.size > MAX_IMAGE_BYTES) continue;
			const isImage =
				(file.type && allowedMimeTypes.has(file.type.toLowerCase())) ||
				(!file.type && imageExtRegex.test(file.name));
			if (!isImage) continue;
			const reader = new FileReader();
			reader.onload = (event) => {
				if (openGen !== modalOpenGenRef.current) return;
				const dataUrl = event.target?.result;
				if (typeof dataUrl !== 'string' || !dataUrl) return;
				setStagedImages((prev) => {
					if (prev.length >= MAX_STAGED_IMAGES || prev.includes(dataUrl)) return prev;
					return [...prev, dataUrl];
				});
			};
			reader.onerror = () => {
				// Ignore unreadable files cleanly.
			};
			reader.readAsDataURL(file);
		}
	}, []);

	const handlePromptPaste = React.useCallback(
		(e: React.ClipboardEvent<HTMLTextAreaElement>) => {
			const items = e.clipboardData?.items;
			const imageFiles: File[] = [];
			if (items) {
				for (let i = 0; i < items.length; i++) {
					if (items[i].type.startsWith('image/')) {
						const file = items[i].getAsFile();
						if (file) imageFiles.push(file);
					}
				}
			}
			if (imageFiles.length === 0 && e.clipboardData?.files) {
				for (let i = 0; i < e.clipboardData.files.length; i++) {
					const file = e.clipboardData.files[i];
					if (file.type.startsWith('image/')) {
						imageFiles.push(file);
					}
				}
			}
			if (imageFiles.length > 0) {
				e.preventDefault();
				readImageFiles(imageFiles);
			}
		},
		[readImageFiles]
	);

	const hasDraggedFiles = (dataTransfer: DataTransfer | null): boolean => {
		if (!dataTransfer) return false;
		if (dataTransfer.files && dataTransfer.files.length > 0) return true;
		if (dataTransfer.types && Array.from(dataTransfer.types).includes('Files')) return true;
		if (dataTransfer.items) {
			for (let i = 0; i < dataTransfer.items.length; i++) {
				if (dataTransfer.items[i].kind === 'file') return true;
			}
		}
		return false;
	};

	const handlePromptDragEnter = React.useCallback((e: React.DragEvent) => {
		if (!hasDraggedFiles(e.dataTransfer)) return;
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current += 1;
		setIsDraggingImage(true);
	}, []);

	const handlePromptDragOver = React.useCallback((e: React.DragEvent) => {
		if (!hasDraggedFiles(e.dataTransfer)) return;
		e.preventDefault();
		e.stopPropagation();
		if (e.dataTransfer) {
			e.dataTransfer.dropEffect = 'copy';
		}
	}, []);

	const handlePromptDragLeave = React.useCallback((e: React.DragEvent) => {
		if (!hasDraggedFiles(e.dataTransfer)) return;
		e.preventDefault();
		e.stopPropagation();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) {
			setIsDraggingImage(false);
		}
	}, []);

	const handlePromptDrop = React.useCallback(
		(e: React.DragEvent) => {
			if (!hasDraggedFiles(e.dataTransfer)) return;
			e.preventDefault();
			e.stopPropagation();
			dragDepthRef.current = 0;
			setIsDraggingImage(false);

			const droppedFiles: File[] = [];
			if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
				for (let i = 0; i < e.dataTransfer.files.length; i++) {
					droppedFiles.push(e.dataTransfer.files[i]);
				}
			} else if (e.dataTransfer.items) {
				for (let i = 0; i < e.dataTransfer.items.length; i++) {
					const item = e.dataTransfer.items[i];
					if (item.kind === 'file') {
						const file = item.getAsFile();
						if (file) droppedFiles.push(file);
					}
				}
			}
			if (droppedFiles.length > 0) {
				readImageFiles(droppedFiles);
			}
		},
		[readImageFiles]
	);

	const handleImageFileInputChange = React.useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			if (e.target.files && e.target.files.length > 0) {
				readImageFiles(Array.from(e.target.files));
			}
			e.target.value = '';
		},
		[readImageFiles]
	);

	const handleRemoveStagedImage = React.useCallback((indexToRemove: number) => {
		setStagedImages((prev) => prev.filter((_, idx) => idx !== indexToRemove));
	}, []);

	// Auto-derived agent name and working directory for quick-start creation.
	const quickDefaults = useMemo(
		() =>
			deriveQuickAgentDefaults({
				prompt: initialPrompt,
				baseWorkingFolder: defaultWorkingFolder,
				existingSessions,
				homeDir,
			}),
		[initialPrompt, defaultWorkingFolder, existingSessions, homeDir]
	);

	// In Simple mode (or whenever a prompt/image is entered), automatically fill name
	// and working directory if the user has not explicitly typed custom values.
	const hasInitialContent = initialPrompt.trim().length > 0 || stagedImages.length > 0;
	const useQuickAutoDefaults = !showAdvanced || hasInitialContent;
	const effectiveInstanceName =
		instanceName.trim() || (useQuickAutoDefaults ? quickDefaults.name : '');
	const effectiveRawWorkingDir =
		workingDir.trim() || (useQuickAutoDefaults ? quickDefaults.workingDir : '');

	// Validate session uniqueness
	const validation = useMemo(() => {
		const name = effectiveInstanceName;
		const expandedDir = expandTilde(effectiveRawWorkingDir);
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
	}, [
		effectiveInstanceName,
		effectiveRawWorkingDir,
		selectedAgent,
		existingSessions,
		expandTilde,
		agentSshRemoteConfigs,
	]);

	// Check if SSH remote is enabled for the selected agent or pending config
	// When no agent is selected, check the _pending_ config (user may select SSH before choosing agent)
	const isSshEnabled = useMemo(() => {
		const config = selectedAgent
			? agentSshRemoteConfigs[selectedAgent]
			: agentSshRemoteConfigs['_pending_'];
		return config?.enabled && !!config?.remoteId;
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

	// Validate remote path when SSH is enabled (debounced)
	const remotePathValidation = useRemotePathValidation({
		isSshEnabled: !!isSshEnabled,
		path: workingDir,
		sshRemoteId: (agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'])
			?.remoteId,
	});

	// Define handlers first before they're used in effects
	const loadAgents = async (source?: Session, sshRemoteId?: string) => {
		setLoading(true);
		setSshConnectionError(null);
		try {
			const detectedAgents = await window.maestro.agents.detect(sshRemoteId);

			// Check if all agents have connection errors (indicates SSH connection failure)
			if (sshRemoteId) {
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

			// Per-agent config (path, args, env vars) starts empty - each agent gets its own config
			// No provider-level loading - config is set per-agent during creation
			// Only reset if NOT duplicating (source session will provide values)
			// Also preserve SSH configs when re-detecting (sshRemoteId is provided during re-detection)
			if (!source && !sshRemoteId) {
				setCustomAgentPaths({});
				setCustomAgentArgs({});
				setCustomAgentEnvVars({});
				setEnableMaestroPByAgent({});
				setMaestroPModeByAgent({});
				setMaestroPPathByAgent({});
				setRetryAvailabilityByAgent({});
				setRetryTokenByAgent({});
				setAgentSshRemoteConfigs({});
			}

			// Load configurations for all agents (model, contextWindow - these are provider-level)
			const configs: Record<string, Record<string, any>> = {};
			const paths: Record<string, string> = {};
			const args: Record<string, string> = {};
			const envVars: Record<string, Record<string, string>> = {};

			for (const agent of detectedAgents) {
				const config = await window.maestro.agents.getConfig(agent.id);
				const rememberedModel = !source ? lastUsedAgentModel[agent.id] : undefined;
				configs[agent.id] = rememberedModel ? { ...config, model: rememberedModel } : config;

				// Extract per-agent settings from the loaded config
				// Local detection validates and recovers rotating binary paths. SSH paths
				// belong to the remote host and must not be validated against the local filesystem.
				const customPath = sshRemoteId ? config.customPath : agent.customPath;
				if (customPath) {
					paths[agent.id] = customPath;
				}
				if (config.customArgs) {
					args[agent.id] = config.customArgs;
				}
				if (config.customEnvVars && Object.keys(config.customEnvVars).length > 0) {
					envVars[agent.id] = config.customEnvVars;
				}
			}

			// If duplicating, merge source session config values into loaded configs
			if (source) {
				const sourceConfig: Record<string, any> = { ...configs[source.toolType] };
				if (source.customModel) {
					sourceConfig.model = source.customModel;
				}
				if (source.customContextWindow) {
					sourceConfig.contextWindow = source.customContextWindow;
				}
				if (source.customProviderPath) {
					sourceConfig.providerPath = source.customProviderPath;
				}
				if (source.customEffort) {
					// Agents use either `effort` (Claude Code) or `reasoningEffort` (Codex,
					// Copilot-CLI, Factory Droid). Pick whichever key the source agent
					// actually defines so the value round-trips through the modal.
					const sourceAgent = detectedAgents.find((a: AgentConfig) => a.id === source.toolType);
					sourceConfig[getEffortConfigKey(sourceAgent)] = source.customEffort;
				}
				configs[source.toolType] = sourceConfig;
			}

			setAgentConfigs(configs);
			setCustomAgentPaths(paths);
			setCustomAgentArgs(args);
			setCustomAgentEnvVars(envVars);

			// Select last used available provider (or first available non-hidden agent,
			// or source agent if duplicating). Hidden agents like 'terminal' are never
			// auto-selected.
			if (source) {
				setSelectedAgent(source.toolType);
			} else if (!sshRemoteId) {
				// Only auto-select on initial load, not on SSH remote re-detection
				const rememberedAgent = lastUsedAgentId
					? detectedAgents.find(
							(a: AgentConfig) => a.id === lastUsedAgentId && a.available && !a.hidden
						)
					: undefined;
				const firstAvailable =
					rememberedAgent ?? detectedAgents.find((a: AgentConfig) => a.available && !a.hidden);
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
				handleWorkingDirChange(
					(source.sessionSshRemoteConfig?.enabled &&
						source.sessionSshRemoteConfig.workingDirOverride) ||
						source.cwd
				);
				// Clone the grants, don't alias them - the rows are edited in place and
				// would otherwise mutate the source agent's persisted array.
				setAdditionalDirectories((source.additionalDirectories ?? []).map((d) => ({ ...d })));
				setInstanceName(`${source.name} (Copy)`);
				setNudgeMessage(source.nudgeMessage || '');
				setNewSessionMessage(source.newSessionMessage || '');

				// Pre-fill custom agent configuration
				setCustomAgentPaths((prev) => ({
					...prev,
					[source.toolType]: source.customPath || '',
				}));
				setCustomAgentArgs((prev) => ({
					...prev,
					[source.toolType]: source.customArgs || '',
				}));
				setCustomAgentEnvVars((prev) => ({
					...prev,
					[source.toolType]: source.customEnvVars || {},
				}));
				// Mirror the source agent's EXPLICIT Adaptive Mode choice so a duplicate
				// inherits it. When the source never configured a token source, leave the
				// entry unset so the duplicate falls through to the same default path as a
				// fresh agent (see agentEnableMaestroP below) instead of pinning a falsy
				// default as if it were an explicit "API" choice.
				setEnableMaestroPByAgent((prev) => {
					const next = { ...prev };
					if (source.enableMaestroP === undefined) {
						delete next[source.toolType];
					} else {
						next[source.toolType] = source.enableMaestroP;
					}
					return next;
				});
				setMaestroPModeByAgent((prev) => ({
					...prev,
					[source.toolType]: source.maestroPMode ?? 'dynamic',
				}));
				setMaestroPPathByAgent((prev) => ({
					...prev,
					[source.toolType]: source.maestroPPath || '',
				}));
				// Mirror the source agent's Agent Resilience toggles (default ON).
				setRetryAvailabilityByAgent((prev) => ({
					...prev,
					[source.toolType]: resilienceEnabled(source.retryOnAvailabilityErrors),
				}));
				setRetryTokenByAgent((prev) => ({
					...prev,
					[source.toolType]: resilienceEnabled(source.retryOnTokenExhaustion),
				}));
				// Duplicating an agent carries its automatic-reset preference too, so a
				// copy does not silently start spending credits the original never did
				// (and vice versa).
				setCodexAutoResetByAgent((prev) => ({
					...prev,
					[source.toolType]: source.codexAutoResetOnExhaustion === true,
				}));
				setCyberAccessProgramByAgent((prev) => ({
					...prev,
					[source.toolType]: source.cyberAccessProgram ?? '',
				}));

				// Pre-fill SSH remote configuration if source session has it
				if (source.sessionSshRemoteConfig?.enabled && source.sessionSshRemoteConfig?.remoteId) {
					setAgentSshRemoteConfigs((prev) => ({
						...prev,
						[source.toolType]: {
							enabled: true,
							remoteId: source.sessionSshRemoteConfig!.remoteId!,
							workingDirOverride: source.sessionSshRemoteConfig!.workingDirOverride,
						},
					}));
				}
			}
		} catch (error) {
			logger.error('Failed to load agents:', undefined, error);
		} finally {
			setLoading(false);
		}
	};

	const handleSelectFolder = React.useCallback(async () => {
		const folder = await window.maestro.dialog.selectFolder();
		if (folder) {
			handleWorkingDirChange(folder);
		}
	}, [handleWorkingDirChange]);

	const handleSelectBaseWorkingFolder = React.useCallback(async () => {
		const folder = await window.maestro.dialog.selectFolder();
		if (folder) {
			setDefaultWorkingFolder(folder);
		}
	}, [setDefaultWorkingFolder]);

	// Resolve the SSH remote ID currently selected (pending or per-agent).
	const effectiveSshRemoteId = useMemo(() => {
		if (!isSshEnabled) return undefined;
		const config = selectedAgent
			? agentSshRemoteConfigs[selectedAgent]
			: agentSshRemoteConfigs['_pending_'];
		return config?.remoteId || undefined;
	}, [isSshEnabled, selectedAgent, agentSshRemoteConfigs]);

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
		if (!trimmed) {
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
	}, [workingDir, isSshEnabled, remotePathValidation.valid, effectiveSshRemoteId, expandTilde]);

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

	const handleRefreshAgent = React.useCallback(async (agentId: string) => {
		setRefreshingAgent(agentId);
		setDebugInfo(null);
		attemptedModelLoadsRef.current.delete(agentId);
		try {
			const result = await window.maestro.agents.refresh(agentId);
			setAgents(result.agents);
			if (result.debugInfo && !result.debugInfo.available) {
				setDebugInfo(result.debugInfo);
			}
		} catch (error) {
			logger.error('Failed to refresh agent:', undefined, error);
		} finally {
			setRefreshingAgent(null);
		}
	}, []);

	const handleInstallAgentCli = React.useCallback(async (agentId: string) => {
		if (!window.maestro.agents.installCli) return false;
		setInstallingAgent(agentId);
		setInstallError(null);
		try {
			const result = await window.maestro.agents.installCli(agentId);
			if (Array.isArray(result.agents)) {
				setAgents(result.agents);
			}
			if (result.success) {
				attemptedModelLoadsRef.current.delete(agentId);
				setSelectedAgent((prev) => prev || agentId);
				return true;
			}
			setInstallError(result.error || `Failed to install ${agentId} CLI.`);
			return false;
		} catch (error) {
			logger.error(`Failed to install CLI for ${agentId}:`, undefined, error);
			setInstallError(error instanceof Error ? error.message : `Failed to install ${agentId} CLI.`);
			return false;
		} finally {
			setInstallingAgent(null);
		}
	}, []);

	// Load available models for an agent that supports model selection
	const loadModelsForAgent = React.useCallback(async (agentId: string, forceRefresh = false) => {
		// Check if agent supports model selection
		const agent = agentsRef.current.find((a) => a.id === agentId);
		if (!agent?.capabilities?.supportsModelSelection) return;

		// Skip if already attempted in this modal session and not forcing refresh.
		// Track by attempt (not `models.length > 0`) so a provider returning `[]`
		// never retriggers discovery in an infinite loop.
		if (!forceRefresh && attemptedModelLoadsRef.current.has(agentId)) return;
		attemptedModelLoadsRef.current.add(agentId);

		setLoadingModels((prev) => ({ ...prev, [agentId]: true }));
		try {
			const models = await window.maestro.agents.getModels(agentId, forceRefresh);
			setAvailableModels((prev) => ({ ...prev, [agentId]: models }));
		} catch (error) {
			logger.error(`Failed to load models for ${agentId}:`, undefined, error);
		} finally {
			setLoadingModels((prev) => ({ ...prev, [agentId]: false }));
		}
	}, []);

	// Load dynamic config options for an agent (e.g., effort levels, reasoning levels)
	const loadDynamicOptionsForAgent = React.useCallback(
		async (agentId: string) => {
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

	const handleCreate = React.useCallback(async () => {
		if (isSubmittingRef.current) return;
		const name = effectiveInstanceName;
		if (!name) return; // Name is required
		isSubmittingRef.current = true;
		try {
			const sshConfig = agentSshRemoteConfigs[selectedAgent] || agentSshRemoteConfigs['_pending_'];
			const sshRemoteId = sshConfig?.enabled ? sshConfig?.remoteId : null;
			// With SSH enabled the field holds a REMOTE path, so a leading `~` is the
			// remote user's home and only the remote shell can expand it: every
			// remote `cd`/`ls`/`stat` renders it as `"$HOME/..."`. Expanding locally
			// turned `~/git-projects` into `/Users/<local>/git-projects`, a path that
			// validated green here (the validator statted the raw text) and then did
			// not exist on the host the agent started on.
			let effectiveWorkingDir = sshRemoteId
				? effectiveRawWorkingDir
				: expandTilde(effectiveRawWorkingDir);

			const trimmedInitialPrompt = initialPrompt.trim();
			let matchedExistingLocalDir = false;

			// Instant (~1ms, no AI spawn) local check: if the prompt directly names an
			// existing folder in the user's working folder / session roots / dev roots,
			// land straight inside that folder immediately before starting the query.
			if (
				!sourceSession &&
				!sshRemoteId &&
				trimmedInitialPrompt.length > 0 &&
				!workingDir.trim() &&
				typeof window.maestro.tabNaming?.matchExistingWorkspace === 'function'
			) {
				try {
					const matched = await window.maestro.tabNaming.matchExistingWorkspace({
						prompt: trimmedInitialPrompt,
						baseWorkingFolder: defaultWorkingFolder,
						existingSessions: existingSessions.map((s) => ({ name: s.name, cwd: s.cwd })),
					});
					if (matched) {
						effectiveWorkingDir = matched;
						matchedExistingLocalDir = true;
					}
				} catch {
					// Non-fatal: continue with the auto-created folder path.
				}
			}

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
			const agentCustomEnvVars =
				customAgentEnvVars[selectedAgent] &&
				Object.keys(customAgentEnvVars[selectedAgent]).length > 0
					? customAgentEnvVars[selectedAgent]
					: undefined;
			// Get model from agent config - this will become per-session
			const agentCustomModel = agentConfigs[selectedAgent]?.model?.trim() || undefined;
			// Get contextWindow and providerPath from agent config
			const agentCustomContextWindow = agentConfigs[selectedAgent]?.contextWindow || undefined;
			const agentCustomProviderPath =
				agentConfigs[selectedAgent]?.providerPath?.trim() || undefined;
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

			// Remember the provider and model so the next Create New Agent opens with them.
			setLastUsedAgentId(selectedAgent);
			if (agentCustomModel) {
				setLastUsedAgentModel(selectedAgent, agentCustomModel);
			}

			const quickAutoNameOpts =
				!sourceSession &&
				!sshRemoteId &&
				trimmedInitialPrompt &&
				(!instanceName.trim() || (!workingDir.trim() && !matchedExistingLocalDir))
					? {
							baseWorkingFolder: defaultWorkingFolder,
							autoName: !instanceName.trim(),
							autoFolder: !workingDir.trim() && !matchedExistingLocalDir,
						}
					: undefined;

			if (trimmedInitialPrompt || stagedImages.length > 0) {
				if (stagedImages.length > 0) {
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
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						cyberAccessProgramByAgent[selectedAgent] || undefined,
						undefined,
						undefined,
						trimmedInitialPrompt || undefined,
						quickAutoNameOpts,
						stagedImages
					);
				} else {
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
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						cyberAccessProgramByAgent[selectedAgent] || undefined,
						undefined,
						undefined,
						trimmedInitialPrompt,
						quickAutoNameOpts
					);
				}
			} else {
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
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					cyberAccessProgramByAgent[selectedAgent] || undefined
				);
			}
			onClose();

			// Reset
			setInitialPrompt('');
			setStagedImages([]);
			setIsDraggingImage(false);
			dragDepthRef.current = 0;
			setShowAdvanced(Boolean(defaultShowAdvanced));
			setInstanceName('');
			handleWorkingDirChange('');
			setAdditionalDirectories([]);
			setNudgeMessage('');
			setNewSessionMessage('');
			// Reset per-agent config for selected agent
			setCustomAgentPaths((prev) => ({ ...prev, [selectedAgent]: '' }));
			setCustomAgentArgs((prev) => ({ ...prev, [selectedAgent]: '' }));
			setCustomAgentEnvVars((prev) => ({ ...prev, [selectedAgent]: {} }));
		} finally {
			isSubmittingRef.current = false;
		}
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
	}, [
		effectiveInstanceName,
		effectiveRawWorkingDir,
		instanceName,
		workingDir,
		sourceSession,
		defaultWorkingFolder,
		initialPrompt,
		stagedImages,
		defaultShowAdvanced,
		selectedAgent,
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
		retryAvailabilityByAgent,
		retryTokenByAgent,
		codexAutoResetByAgent,
		cyberAccessProgramByAgent,
		onCreate,
		onClose,
		expandTilde,
		handleWorkingDirChange,
		existingSessions,
		selectedGroupId,
		setLastUsedAgentId,
		setLastUsedAgentModel,
	]);

	// Check if form is valid for submission
	const isFormValid = useMemo(() => {
		const hasWarningThatNeedsAck = validation.warning && !directoryWarningAcknowledged;
		const agent = agents.find((a) => a.id === selectedAgent);
		// Agent is considered available if:
		// 1. It was auto-detected (agent.available), OR
		// 2. User specified a custom path for it
		const hasCustomPath = customAgentPaths[selectedAgent]?.trim();
		const isAgentUsable = agent?.available || !!hasCustomPath;
		// Remote path validation is informational only - don't block creation
		// Users may want to set up agent for a remote before the path exists
		return (
			selectedAgent &&
			isAgentUsable &&
			effectiveRawWorkingDir &&
			effectiveInstanceName &&
			validation.valid &&
			!hasWarningThatNeedsAck
		);
	}, [
		selectedAgent,
		agents,
		effectiveRawWorkingDir,
		effectiveInstanceName,
		validation.valid,
		validation.warning,
		directoryWarningAcknowledged,
		customAgentPaths,
	]);

	// Handle keyboard shortcuts via window listener (Modal stops propagation on its backdrop)
	useEffect(() => {
		if (!isOpen) return;
		const handler = (e: KeyboardEvent) => {
			// Handle Cmd+O for folder picker (disabled when SSH remote is active)
			if ((e.key === 'o' || e.key === 'O') && (e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				if (!isSshEnabled) {
					handleSelectFolder();
				}
				return;
			}
			// Handle Cmd+Enter or Cmd+S for creating agent
			if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key === 's') && !e.shiftKey) {
				e.preventDefault();
				if (isFormValid) {
					handleCreate();
				}
			}
		};
		window.addEventListener('keydown', handler, true);
		return () => window.removeEventListener('keydown', handler, true);
	}, [isOpen, handleSelectFolder, handleCreate, isFormValid, isSshEnabled]);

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

	// Effects - load agents and optionally pre-fill from source session
	// Dependency uses sourceSession?.id (not the full object) so unrelated
	// `sessions` store updates don't re-fire pre-fill and clobber what the
	// user has typed (issue #827).
	useEffect(() => {
		if (isOpen) {
			modalOpenGenRef.current += 1;
			isSubmittingRef.current = false;
			attemptedModelLoadsRef.current.clear();
			const presetPrompt = selectModalData('newInstance')(
				useModalStore.getState()
			)?.presetInitialPrompt;
			setInitialPrompt(presetPrompt ?? '');
			setStagedImages([]);
			setIsDraggingImage(false);
			dragDepthRef.current = 0;
			setShowAdvanced(Boolean(sourceSession || defaultShowAdvanced));
			// Pass sourceSession to loadAgents to handle pre-fill AFTER agents are loaded
			// This prevents the race condition where loadAgents would overwrite pre-filled values
			loadAgents(sourceSession);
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
		}
	}, [
		isOpen,
		sourceSession?.id,
		presetGroupId,
		presetWorkingDir,
		defaultShowAdvanced,
		handleWorkingDirChange,
	]);

	// Automatically load available models for the active provider when in Quick Start
	// mode so the model dropdown is ready as soon as the dialog opens or the provider changes.
	useEffect(() => {
		if (!isOpen || showAdvanced || !selectedAgent || agents.length === 0) return;
		void loadModelsForAgent(selectedAgent);
	}, [isOpen, showAdvanced, selectedAgent, agents.length, loadModelsForAgent]);

	const availableSupportedAgents = useMemo(
		() => sortedAgents.filter((a) => SUPPORTED_AGENTS.includes(a.id) && a.available),
		[sortedAgents]
	);

	const installableCompanionAgents = useMemo(
		() =>
			isSshEnabled
				? []
				: sortedAgents.filter(
						(a) =>
							SUPPORTED_AGENTS.includes(a.id) &&
							!a.available &&
							Boolean(a.detectedApp) &&
							Boolean(a.installCommand)
					),
		[sortedAgents, isSshEnabled]
	);

	const handleInstallDetectedCompanionClis = React.useCallback(async () => {
		for (const agent of installableCompanionAgents) {
			await handleInstallAgentCli(agent.id);
		}
	}, [installableCompanionAgents, handleInstallAgentCli]);

	const selectedAgentObj = useMemo(
		() => agents.find((a) => a.id === selectedAgent),
		[agents, selectedAgent]
	);

	const quickModelOptions = useMemo(() => {
		const modelConfigOption = selectedAgentObj?.configOptions?.find((opt) => opt.key === 'model');
		const defaultLabel =
			typeof modelConfigOption?.default === 'string' && modelConfigOption.default.trim()
				? `Default (${modelConfigOption.default.trim()})`
				: 'Default model';
		const currentModel = (agentConfigs[selectedAgent]?.model || '').trim();
		const seen = new Set<string>();
		const options: Array<{ value: string; label: string }> = [{ value: '', label: defaultLabel }];

		const candidates: string[] = [
			...(currentModel ? [currentModel] : []),
			...(availableModels[selectedAgent] || []),
			...(Array.isArray(modelConfigOption?.options) ? modelConfigOption.options : []),
		];

		for (const model of candidates) {
			const trimmed = model.trim();
			if (!trimmed || seen.has(trimmed)) continue;
			seen.add(trimmed);
			options.push({ value: trimmed, label: trimmed });
		}
		return options;
	}, [selectedAgentObj, selectedAgent, agentConfigs, availableModels]);

	const handleQuickModelChange = React.useCallback(
		(modelValue: string) => {
			if (!selectedAgent) return;
			const updatedConfig = {
				...(agentConfigs[selectedAgent] || {}),
				model: modelValue,
			};
			setAgentConfigs((prev) => ({
				...prev,
				[selectedAgent]: updatedConfig,
			}));
			setLastUsedAgentModel(selectedAgent, modelValue);
			void window.maestro.agents.setConfig(selectedAgent, updatedConfig).catch((error) => {
				logger.error(`Failed to persist config for ${selectedAgent}:`, undefined, error);
			});
		},
		[selectedAgent, agentConfigs, setLastUsedAgentModel]
	);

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
		// Skip if modal not open
		if (!isOpen) {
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

		// Only re-detect if the SSH remote ID actually changed
		if (lastSshRemoteIdRef.current === currentSshRemoteId) {
			return;
		}

		lastSshRemoteIdRef.current = currentSshRemoteId;

		// Re-run agent detection with the new SSH remote ID
		loadAgents(undefined, currentSshRemoteId ?? undefined);
	}, [isOpen, currentSshRemoteId]);

	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			title="Create New Agent"
			priority={MODAL_PRIORITIES.NEW_INSTANCE}
			onClose={onClose}
			width={showAdvanced ? 600 : 540}
			initialFocusRef={showAdvanced ? nameInputRef : promptInputRef}
			backdropContent={
				<FuturisticWarpBackdrop
					accentColor={theme.colors.accent}
					variant="modal"
					activeEnergy={hasInitialContent}
				/>
			}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={handleCreate}
					confirmLabel={hasInitialContent ? 'Start Agent' : 'Create Agent'}
					confirmDisabled={!isFormValid}
				/>
			}
		>
			<div
				className="space-y-4"
				onDragEnter={!sourceSession ? handlePromptDragEnter : undefined}
				onDragOver={!sourceSession ? handlePromptDragOver : undefined}
				onDragLeave={!sourceSession ? handlePromptDragLeave : undefined}
				onDrop={!sourceSession ? handlePromptDrop : undefined}
			>
				{/* Streamlined Quick Start (default view for creating a new agent) */}
				{!sourceSession && (
					<div className="space-y-3">
						<div>
							<div className="flex items-center justify-between mb-1.5">
								<label
									htmlFor="quick-agent-prompt"
									className="block text-xs font-bold opacity-70 uppercase"
									style={{ color: theme.colors.textMain }}
								>
									Prompt
								</label>
								<div className="flex items-center gap-2.5">
									<input
										ref={imageFileInputRef}
										type="file"
										accept="image/*"
										multiple
										className="hidden"
										data-testid="quick-agent-image-input"
										onChange={handleImageFileInputChange}
									/>
									<button
										type="button"
										onClick={() => imageFileInputRef.current?.click()}
										className="flex items-center gap-1 text-2xs hover:opacity-100 opacity-75 transition-opacity"
										style={{ color: theme.colors.textDim }}
										title="Attach images (or paste / drag & drop)"
										data-testid="quick-agent-attach-image-btn"
									>
										<ImagePlus className="w-3.5 h-3.5" />
										<span>Image</span>
									</button>
									<span className="text-2xs" style={{ color: theme.colors.textDim }}>
										{formatShortcutKeys(['Meta', 'Enter'])} to start
									</span>
								</div>
							</div>
							<div
								data-testid="quick-agent-prompt-dropzone"
								className="relative rounded-lg border transition-colors"
								style={{
									borderColor: isDraggingImage ? theme.colors.accent : theme.colors.border,
									backgroundColor: theme.colors.bgMain,
									boxShadow: isDraggingImage
										? `0 0 0 1px ${theme.colors.accent}, 0 0 18px ${theme.colors.accent}35`
										: undefined,
								}}
							>
								<textarea
									ref={promptInputRef}
									id="quick-agent-prompt"
									value={initialPrompt}
									onChange={(e) => setInitialPrompt(e.target.value)}
									onPaste={handlePromptPaste}
									rows={4}
									placeholder="What would you like this agent to work on? Paste or drop images anytime..."
									className="w-full p-3 rounded-lg bg-transparent outline-none text-sm resize-y block"
									style={{
										color: theme.colors.textMain,
									}}
								/>
								{stagedImages.length > 0 && (
									<div
										data-testid="quick-agent-staged-images"
										className="flex flex-wrap items-center gap-2 px-3 pb-2.5 pt-1 border-t"
										style={{ borderColor: `${theme.colors.border}80` }}
									>
										{stagedImages.map((img, idx) => (
											<div key={`${idx}-${img.slice(0, 32)}`} className="relative group">
												<img
													src={img}
													alt={`Attached image ${idx + 1}`}
													className="h-14 w-14 object-cover rounded-md border"
													style={{ borderColor: theme.colors.border }}
												/>
												<button
													type="button"
													onClick={() => handleRemoveStagedImage(idx)}
													aria-label={`Remove attached image ${idx + 1}`}
													className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full flex items-center justify-center opacity-85 hover:opacity-100 transition-opacity"
													style={{
														backgroundColor: theme.colors.bgSidebar,
														color: theme.colors.textMain,
														border: `1px solid ${theme.colors.border}`,
													}}
												>
													<X className="w-2.5 h-2.5" />
												</button>
											</div>
										))}
										{stagedImages.length > 1 && (
											<button
												type="button"
												onClick={() => setStagedImages([])}
												className="ml-auto text-2xs hover:underline"
												style={{ color: theme.colors.textDim }}
											>
												Clear all
											</button>
										)}
									</div>
								)}
								{isDraggingImage && (
									<div
										className="pointer-events-none absolute inset-0 rounded-lg flex items-center justify-center gap-2 text-xs font-medium backdrop-blur-[1px]"
										style={{
											backgroundColor: `color-mix(in srgb, ${theme.colors.accent} 16%, ${theme.colors.bgMain})`,
											color: theme.colors.textMain,
										}}
									>
										<ImagePlus className="w-4 h-4" style={{ color: theme.colors.accent }} />
										<span>Drop images to attach</span>
									</div>
								)}
							</div>
						</div>

						{/* Provider + Model row (hidden when Advanced is open since AgentPickerGrid shows them) */}
						{!showAdvanced && (
							<div className="flex items-center gap-2">
								{availableSupportedAgents.length > 1 ? (
									<div className="w-40 shrink-0">
										<ThemedSelect
											id="quick-agent-provider-select"
											theme={theme}
											value={selectedAgent}
											onChange={(agentId) => {
												setSelectedAgent(agentId);
												setLastUsedAgentId(agentId);
											}}
											aria-label="Agent Provider"
											options={availableSupportedAgents.map((agent) => ({
												value: agent.id,
												label: agent.name,
											}))}
										/>
									</div>
								) : (
									<div
										className="px-2.5 py-2 rounded border text-xs font-medium shrink-0"
										style={{
											borderColor: theme.colors.border,
											backgroundColor: theme.colors.bgSidebar,
											color: theme.colors.textMain,
										}}
										data-testid="quick-agent-provider-badge"
									>
										{loading ? 'Detecting...' : selectedAgentObj?.name || 'No agent detected'}
									</div>
								)}

								<div className="flex-1 min-w-0">
									<ThemedSelect
										id="quick-agent-model-select"
										theme={theme}
										value={agentConfigs[selectedAgent]?.model || ''}
										onChange={handleQuickModelChange}
										aria-label="Model"
										filterable={quickModelOptions.length > 8}
										options={
											loadingModels[selectedAgent] && quickModelOptions.length <= 1
												? [{ value: '', label: 'Loading models...' }]
												: quickModelOptions
										}
									/>
								</div>
							</div>
						)}

						{/* Auto-created working directory preview */}
						{!showAdvanced && (
							<div
								className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgSidebar,
								}}
								data-testid="quick-agent-workspace-preview"
							>
								<div className="flex items-center gap-2 min-w-0">
									<Folder
										className="w-3.5 h-3.5 shrink-0"
										style={{ color: theme.colors.textDim }}
									/>
									<span className="shrink-0" style={{ color: theme.colors.textDim }}>
										Workspace:
									</span>
									<span
										className="font-mono truncate"
										style={{ color: theme.colors.textMain }}
										title={
											!workingDir.trim() && initialPrompt.trim()
												? `AI will match an existing project or create a clean folder in ${defaultWorkingFolder}`
												: effectiveRawWorkingDir
										}
									>
										{!workingDir.trim() && initialPrompt.trim()
											? `Auto-selected by AI in ${defaultWorkingFolder}`
											: effectiveRawWorkingDir}
									</span>
								</div>
								{!isSshEnabled && (
									<button
										type="button"
										onClick={handleSelectBaseWorkingFolder}
										className="text-xs shrink-0 px-2 py-0.5 rounded hover:bg-white/10 transition-colors"
										style={{ color: theme.colors.accent }}
										title="Choose the working folder where new agent workspaces are auto-created"
									>
										Change folder
									</button>
								)}
							</div>
						)}

						{/* Companion desktop apps detected with missing CLIs */}
						{!loading && !isSshEnabled && installableCompanionAgents.length > 0 && (
							<div
								className="flex flex-col gap-1.5 px-3 py-2 rounded-lg border text-xs"
								style={{
									borderColor: theme.colors.accent + '50',
									backgroundColor: theme.colors.accent + '10',
								}}
								data-testid="companion-cli-install-banner"
							>
								<div className="flex items-center justify-between gap-2">
									<div className="flex items-center gap-2 min-w-0">
										<Download
											className="w-3.5 h-3.5 shrink-0"
											style={{ color: theme.colors.accent }}
										/>
										<span className="truncate" style={{ color: theme.colors.textMain }}>
											Detected {installableCompanionAgents.map((a) => a.detectedApp).join(', ')}{' '}
											(CLI not installed)
										</span>
									</div>
									<button
										type="button"
										onClick={handleInstallDetectedCompanionClis}
										disabled={Boolean(installingAgent)}
										data-testid="install-detected-clis-button"
										className="shrink-0 px-2.5 py-1 rounded text-xs font-medium transition-colors disabled:opacity-50"
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
									>
										{installingAgent
											? `Installing ${agents.find((a) => a.id === installingAgent)?.name ?? installingAgent}...`
											: installableCompanionAgents.length === 1
												? `Install ${installableCompanionAgents[0].name}`
												: `Install ${installableCompanionAgents.length} CLIs`}
									</button>
								</div>
								{installError && (
									<div className="text-2xs" style={{ color: theme.colors.error }}>
										{installError}
									</div>
								)}
							</div>
						)}

						{/* Advanced toggle + Guided Setup link */}
						<div className="flex items-center justify-between pt-1">
							<button
								type="button"
								onClick={() => setShowAdvanced((prev) => !prev)}
								aria-expanded={showAdvanced}
								data-testid="toggle-advanced-button"
								className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textDim }}
							>
								<SlidersHorizontal className="w-3.5 h-3.5" />
								<span>Advanced</span>
								{showAdvanced ? (
									<ChevronDown className="w-3.5 h-3.5" />
								) : (
									<ChevronRight className="w-3.5 h-3.5" />
								)}
							</button>

							{onOpenWizard && wizardAvailable && (
								<button
									type="button"
									onClick={onOpenWizard}
									data-testid="open-guided-setup-button"
									className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textDim }}
								>
									<Wand2 className="w-3.5 h-3.5" />
									<span>Guided Setup</span>
								</button>
							)}
						</div>
					</div>
				)}

				{/* Full Advanced Configuration */}
				{showAdvanced && (
					<div
						className={`space-y-5 ${!sourceSession ? 'pt-4 border-t' : ''}`}
						style={!sourceSession ? { borderColor: theme.colors.border } : undefined}
						data-testid="advanced-agent-options"
					>
						{/* Agent Name */}
						<FormInput
							ref={nameInputRef}
							id="agent-name-input"
							theme={theme}
							label="Agent Name"
							value={instanceName}
							onChange={setInstanceName}
							placeholder={!sourceSession ? quickDefaults.name : ''}
							error={validation.errorField === 'name' ? validation.error : undefined}
							heightClass="p-2"
						/>

						{/* Agent Group - only shown when at least one group exists */}
						{groups.length > 0 && (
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

						{/* Agent Selection */}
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
							availableModels={availableModels}
							loadingModels={loadingModels}
							onAgentSelect={(agentId) => setSelectedAgent(agentId)}
							onAgentExpand={(agentId) => setExpandedAgent(agentId)}
							onRefreshAgent={handleRefreshAgent}
							installingAgent={installingAgent}
							onInstallAgentCli={isSshEnabled ? undefined : handleInstallAgentCli}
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
								if (Object.keys(currentVars).length > 0) {
									setCustomAgentEnvVars((prev) => ({
										...prev,
										[agentId]: currentVars,
									}));
								} else {
									setCustomAgentEnvVars((prev) => {
										const newVars = { ...prev };
										delete newVars[agentId];
										return newVars;
									});
								}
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
							onConfigBlur={(agentId, key, value) => {
								const updatedConfig = {
									...(agentConfigs[agentId] || {}),
									[key]: value,
								};
								void window.maestro.agents.setConfig(agentId, updatedConfig).catch((error) => {
									logger.error(`Failed to persist config for ${agentId}:`, undefined, error);
								});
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
							dynamicOptions={dynamicOptions}
							loadingDynamicOptions={loadingDynamicOptions}
							onLoadDynamicOptionsForAgent={loadDynamicOptionsForAgent}
							codexAutoResetByAgent={codexAutoResetByAgent}
							onCodexAutoResetChange={(agentId, value) =>
								setCodexAutoResetByAgent((prev) => ({ ...prev, [agentId]: value }))
							}
							cyberAccessProgramByAgent={cyberAccessProgramByAgent}
							onCyberAccessProgramChange={(agentId, value) =>
								setCyberAccessProgramByAgent((prev) => ({ ...prev, [agentId]: value }))
							}
							codexModelAccess={codexModelAccess}
						/>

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
							placeholder={
								isSshEnabled
									? `Enter remote path${sshRemoteHost ? ` on ${sshRemoteHost}` : ''} (e.g., /home/user/project)`
									: 'Select directory...'
							}
							error={validation.errorField === 'directory' ? validation.error : undefined}
							monospace
							heightClass="p-2"
							addon={
								<button
									onClick={isSshEnabled ? undefined : handleSelectFolder}
									disabled={isSshEnabled}
									className={`p-2 rounded border transition-colors ${isSshEnabled ? 'opacity-40 cursor-not-allowed' : 'row-hover'}`}
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									title={
										isSshEnabled
											? `Folder picker unavailable for SSH remote${sshRemoteHost ? ` (${sshRemoteHost})` : ''}. Enter the remote path manually.`
											: `Browse folders (${formatShortcutKeys(['Meta', 'o'])})`
									}
								>
									<Folder className="w-5 h-5" />
								</button>
							}
						/>

						{/* Remote path validation status (only shown when SSH is enabled) */}
						{isSshEnabled && workingDir.trim() && (
							<RemotePathStatus theme={theme} validation={remotePathValidation} />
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
											<input
												type="checkbox"
												checked={directoryWarningAcknowledged}
												onChange={(e) => setDirectoryWarningAcknowledged(e.target.checked)}
												className="w-4 h-4 rounded"
												style={{ accentColor: theme.colors.warning }}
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
							sshRemoteId={isSshEnabled ? effectiveSshRemoteId : null}
							nativelyEnforced={
								!!agents.find((a) => a.id === selectedAgent)?.capabilities
									?.supportsAdditionalDirectories
							}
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
				)}
			</div>
		</Modal>
	);
}
