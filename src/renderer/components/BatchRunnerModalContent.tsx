import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
	X,
	RotateCcw,
	Play,
	Variable,
	ChevronDown,
	ChevronRight,
	Save,
	FolderOpen,
	Bookmark,
	Maximize2,
	Download,
	Upload,
	LayoutGrid,
	Brain,
	PlayCircle,
	HelpCircle,
	Target,
	LogOut,
	Clock,
} from 'lucide-react';
import { Spinner } from './ui/Spinner';
import { ToggleSwitch } from './ui/ToggleSwitch';
import { FormInput } from './ui/FormInput';
import type { AgentDiscoveryRequest } from '../../shared/types';
import { getStatusForeground } from '../../shared/colorContrast';
import { hasPerModelEffort } from '../../shared/opencodeModelVariant';
import { useAgentModelEffortOptions } from '../hooks/agent/useAgentModelEffortOptions';
import { useHarnessTierOptions, useLocalModelsHardware } from '../hooks/localModels';
import { AssignmentOptionElements } from './Settings/tabs/LocalModelsTab/AssignmentOptionElements';
import type { AgentId } from '../../shared/agentIds';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { formatTierTargetSpec, parseTierTargetSpec } from '../../shared/modelTiers';
import {
	buildRunModelChoiceGroups,
	hasRunModelChoices,
	RUN_MODEL_DEFAULT_SPEC,
	runModelChoiceLaunch,
	type RunModelAgent,
	type RunModelLaunch,
} from '../../shared/local-models/run-model-choice';
import {
	AUTO_RESUME_DEFAULT_MINUTES,
	AUTO_RESUME_DEFAULT_MAX_ATTEMPTS,
	AUTO_RESUME_MIN_MINUTES,
	AUTO_RESUME_MAX_MINUTES,
	AUTO_RESUME_MIN_ATTEMPTS,
	AUTO_RESUME_MAX_ATTEMPTS,
	clampAutoResumeMinutes,
	clampMaxAutoResumes,
} from '../../shared/autorunAutoResume';
import type { Theme, BatchDocumentEntry, BatchRunConfig, TaskSelectionMode } from '../types';
import { useBracketTabCycle } from '../hooks/utils/useBracketTabCycle';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useAvailableTemplateVariables } from '../hooks/input/useAvailableTemplateVariables';
import { PlaybookDeleteConfirmModal } from './PlaybookDeleteConfirmModal';
import { PlaybookNameModal } from './PlaybookNameModal';
import { AgentPromptComposerModal } from './AgentPromptComposerModal';
import { DocumentsPanel } from './DocumentsPanel';
import { GoalConfigPanel } from './GoalConfigPanel';
import { goalVerifyCommandField } from '../../shared/goalDriven/goalVerification';
import { ToggleButtonGroup } from './ToggleButtonGroup';
import { WorktreeRunSection } from './WorktreeRunSection';
import { applyCrewDraftPreamble, CrewSquadDraftPicker } from './Crew/CrewSquadDraftPicker';
import type { CrewSquadDraft } from '../../shared/crew/types';
import { resolveCrewWorkspaceHash, useCrewWorkspaceHash } from '../utils/crewWorkspaceHash';
import { isSessionRemote } from '../utils/sessionHelpers';
import {
	ScheduleRunSection,
	fromDateTimeLocalValue,
	validateScheduledStart,
} from './ScheduleRunSection';
import { cueWorktreeFromRunTarget } from '../../shared/cue/autorun-worktree';
import { AutoRunnerHelpModal } from './AutoRun/AutoRunnerHelpModal';
import { useSessionStore, selectSessionById } from '../stores/sessionStore';
import { useBatchStore } from '../stores/batchStore';
import { useUIStore } from '../stores/uiStore';
import { useSettingsStore } from '../stores/settingsStore';
import { cueService } from '../services/cue';
import { notifyToast } from '../stores/notificationStore';
import { captureException } from '../utils/sentry';
import { usePlaybookManagement, autoPlaybookName } from '../hooks/batch/usePlaybookManagement';
import { useTaskSelectionRecommendation } from '../hooks/batch/useTaskSelectionRecommendation';
import { useGoalDrivenConfig } from '../hooks/batch/useGoalDrivenConfig';
import { usePromptComposerState } from '../hooks/batch/usePromptComposerState';
import { useSpecDrivenConfig } from '../hooks/batch/useSpecDrivenConfig';
import { useWorktreeRunTarget } from '../hooks/batch/useWorktreeRunTarget';
import {
	validateAgentPromptHasTaskReference,
	buildDesktopAutoRunPrompt,
} from '../hooks/batch/batchUtils';
import { formatMetaKey } from '../utils/shortcutFormatter';
import { joinPath } from '../../shared/formatters';
import { logger } from '../utils/logger';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { Modal } from './ui/Modal';
import { elevatedSurfaceStyle } from '../utils/elevatedSurface';
import { Checkbox } from './ui/Checkbox';

export interface BatchRunnerModalProps {
	theme: Theme;
	onClose: () => void;
	onGo: (config: BatchRunConfig) => void | Promise<void>;
	onSave: (prompt: string) => void;
	initialPrompt?: string;
	lastModifiedAt?: number;
	showConfirmation: (message: string, onConfirm: () => void) => void;
	// Multi-document support
	folderPath: string;
	/**
	 * Optional pre-seeded list of documents (without `.md`) to populate the run
	 * list with on first mount. When omitted, the run list starts empty. Used by
	 * the inline wizard's "Start Auto Run" button to launch the modal with every
	 * freshly generated doc already selected.
	 */
	presetDocuments?: string[];
	allDocuments: string[]; // All available docs in folder (without .md)
	documentTree?: Array<{
		name: string;
		type: 'file' | 'folder';
		path: string;
		children?: unknown[];
	}>; // Tree structure for folder selection
	getDocumentTaskCount: (filename: string) => Promise<number>; // Get task count for a document
	onRefreshDocuments: () => Promise<void>; // Refresh document list from folder
	// Session ID for playbook storage
	sessionId: string;
	// Callback to open the Playbook Exchange modal
	onOpenMarketplace?: () => void;
}

// Helper function to format the last modified date
function formatLastModified(timestamp: number): string {
	const date = new Date(timestamp);
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

	if (diffDays === 0) {
		return `today at ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
	} else if (diffDays === 1) {
		return `yesterday at ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
	} else if (diffDays < 7) {
		return `${diffDays} days ago`;
	} else {
		return date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
	}
}

// The two top-level Auto Run kinds, in the order shown in the tab toggle.
// Cmd+Shift+[ / Cmd+Shift+] cycle between them (see useBracketTabCycle below).
const AUTO_RUN_MODES: readonly ('spec' | 'goal')[] = ['spec', 'goal'];

export function BatchRunnerModalContent(props: BatchRunnerModalProps) {
	const templateVariables = useAvailableTemplateVariables();
	const {
		theme,
		onClose,
		onGo,
		onSave,
		initialPrompt,
		lastModifiedAt,
		showConfirmation,
		folderPath,
		presetDocuments,
		allDocuments,
		documentTree,
		getDocumentTaskCount,
		onRefreshDocuments,
		sessionId,
		onOpenMarketplace,
	} = props;

	// Auto-follow state (read/write directly from store to avoid stale local copy)
	const autoFollowEnabled = useUIStore((s) => s.autoFollowEnabled);
	const setAutoFollowEnabled = useUIStore((s) => s.setAutoFollowEnabled);

	const activeSession = useSessionStore(selectSessionById(sessionId));
	const sessions = useSessionStore((state) => state.sessions);

	// Which worktree (if any) this run dispatches to.
	const {
		worktreeTarget,
		setWorktreeTarget,
		isPreparingWorktree,
		setIsPreparingWorktree,
		worktreeParentSession,
		worktreeChildren,
		handleOpenWorktreeConfig,
	} = useWorktreeRunTarget({ activeSession, sessions, sessionId });
	// Test runs the verify command where the run will: in the chosen worktree. One
	// that does not exist yet starts as a copy of this checkout, so test here.
	const verifyAgent = useMemo(() => {
		if (worktreeTarget?.mode === 'existing-open') {
			return sessions.find((s) => s.id === worktreeTarget.sessionId) ?? activeSession;
		}
		if (worktreeTarget?.mode === 'existing-closed' && worktreeTarget.worktreePath) {
			return activeSession && { ...activeSession, cwd: worktreeTarget.worktreePath };
		}
		return activeSession;
	}, [worktreeTarget, sessions, activeSession]);

	// Per-run model / effort override. Empty string means "Use agent default",
	// which is the state the modal always opens in: the override is scoped to a
	// single run and is deliberately NOT persisted anywhere (no session field,
	// no setting). A persisted per-run model would be indistinguishable from
	// changing the agent's own model, which Session settings already does.
	// `runModel` is Grok's typed model (manual entry). Every other provider picks
	// from `runSpec`, a tier-target spelling that also reaches Local Models
	// sources (`run-model-choice.ts`).
	const [runModel, setRunModel] = useState('');
	const [runSpec, setRunSpec] = useState(RUN_MODEL_DEFAULT_SPEC);
	const [runEffort, setRunEffort] = useState('');
	// Off on every open, like the pickers. A playbook's hints are its author's
	// intent, so overriding them is a choice made for one run, never a default.
	const [ignoreModelHints, setIgnoreModelHints] = useState(false);
	// Auto-resume: ON by default, unlike the run-scoped overrides above. An
	// unattended run that stops on a recoverable error and waits for a click is
	// the failure this exists to prevent, so the safe default is to try again.
	const [autoResumeOnError, setAutoResumeOnError] = useState(true);
	const [autoResumeAfterMin, setAutoResumeAfterMin] = useState(AUTO_RESUME_DEFAULT_MINUTES);
	const [maxAutoResumes, setMaxAutoResumes] = useState(AUTO_RESUME_DEFAULT_MAX_ATTEMPTS);

	// Scheduled start. Empty string means "now" (the default, and the behavior
	// this modal has always had). A non-empty value is a local `datetime-local`
	// string; the run is handed to Maestro Cue as a one-shot `time.once`
	// subscription instead of being launched here.
	const [scheduledStart, setScheduledStart] = useState('');
	const [isScheduling, setIsScheduling] = useState(false);
	const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures.maestroCue);
	// Open worktrees have their own provider/account. A new or closed worktree
	// has no final execution identity until dispatch resolves it.
	const discoverySession = !worktreeTarget
		? activeSession
		: worktreeTarget.mode === 'existing-open'
			? sessions.find((session) => session.id === worktreeTarget.sessionId)
			: undefined;
	const discoveryProvider =
		discoverySession?.toolType ??
		(worktreeTarget && worktreeTarget.mode !== 'existing-open'
			? worktreeParentSession?.toolType
			: undefined);
	const runAgent = discoverySession ?? worktreeParentSession ?? activeSession;
	const manualGrokOptions = runAgent?.toolType === 'grok';

	// What this run can launch on besides the provider's own list: every model a
	// Local Models source lists, for a harness with a model source recipe.
	const { options: harnessOptions } = useHarnessTierOptions(runAgent?.toolType);
	const harnessRow = useMemo(
		() => harnessOptions?.find((row) => row.harness === runAgent?.toolType),
		[harnessOptions, runAgent?.toolType]
	);
	const localModelEndpoints = useSettingsStore((s) => s.localModelEndpoints);
	const localModelsHardware = useLocalModelsHardware();
	const runChoiceAgent = useMemo<RunModelAgent | undefined>(
		() =>
			runAgent
				? { toolType: runAgent.toolType, customModel: runAgent.customModel, runOn: runAgent.runOn }
				: undefined,
		[runAgent?.toolType, runAgent?.customModel, runAgent?.runOn]
	);
	const runLaunch = useMemo<RunModelLaunch>(
		() =>
			runChoiceAgent && !manualGrokOptions
				? runModelChoiceLaunch(runSpec, runChoiceAgent, harnessRow?.sources)
				: {},
		[runChoiceAgent, manualGrokOptions, runSpec, harnessRow?.sources]
	);
	// What the run hands the engine: Grok's typed model, or the picked choice.
	const effectiveRunModel = manualGrokOptions ? runModel : (runLaunch.model ?? '');
	const runRunOn = runLaunch.runOn;

	const discoveryContext = useMemo<AgentDiscoveryRequest['context'] | undefined>(
		() =>
			discoverySession
				? {
						kind: 'draft',
						cwd: discoverySession.cwd,
						customPath: discoverySession.customPath,
						customEnvVars: discoverySession.customEnvVars,
						// A source model is not the provider's: its efforts are asked of the
						// agent's own provider model.
						model:
							(runRunOn?.type === 'source' ? '' : effectiveRunModel) ||
							discoverySession.customModel,
						effort: runEffort || discoverySession.customEffort,
						sessionSshRemoteConfig: discoverySession.sessionSshRemoteConfig,
						sshRemoteId: discoverySession.sshRemoteId,
					}
				: undefined,
		[
			discoverySession?.id,
			discoverySession?.cwd,
			discoverySession?.customPath,
			discoverySession?.customEnvVars,
			discoverySession?.customModel,
			discoverySession?.customEffort,
			discoverySession?.sessionSshRemoteConfig,
			discoverySession?.sshRemoteId,
			effectiveRunModel,
			runRunOn?.type,
			runEffort,
		]
	);
	const {
		models: availableModels,
		efforts: availableEfforts,
		loaded: discoveryLoaded,
		modelStatus,
		effortStatus,
	} = useAgentModelEffortOptions(
		discoveryProvider,
		undefined,
		discoveryContext,
		{ sessionSshRemoteConfig: discoverySession?.sessionSshRemoteConfig },
		// The levels the run's model takes: its own pick, else the agent's model. A
		// source model is not the provider's.
		{
			model:
				(runRunOn?.type === 'source' ? '' : effectiveRunModel) || discoverySession?.customModel,
		}
	);

	// Legacy provider lists validate selections only after settling. Grok's
	// discovery contract never treats an omitted configured value as invalid.
	// Only a provider model is checked against the provider's list: a source
	// model is the source's, and the agent's own model is the agent's.
	const pickedProviderModel = useMemo(() => {
		const parsed = parseTierTargetSpec(runSpec);
		return parsed.ok && parsed.target?.type === 'provider-model' ? parsed.target.model : undefined;
	}, [runSpec]);
	// The typed Grok field and the picker hold one choice. When the run's owner
	// moves between Grok and another provider, the model chosen for the old
	// owner moves to the other field and is checked against the new list below,
	// the same as a pick that stays in one field. Adjusted during render, so no
	// frame shows the old field's value dropped.
	const [grokOwner, setGrokOwner] = useState(manualGrokOptions);
	if (grokOwner !== manualGrokOptions) {
		setGrokOwner(manualGrokOptions);
		if (manualGrokOptions) {
			setRunModel(pickedProviderModel ?? '');
		} else {
			const typed = runModel.trim();
			setRunSpec(
				typed
					? formatTierTargetSpec({ type: 'provider-model', model: typed })
					: RUN_MODEL_DEFAULT_SPEC
			);
		}
	}
	useEffect(() => {
		if (
			!manualGrokOptions &&
			discoveryLoaded &&
			modelStatus === 'discovered' &&
			pickedProviderModel &&
			!availableModels.includes(pickedProviderModel)
		)
			setRunSpec(RUN_MODEL_DEFAULT_SPEC);
	}, [manualGrokOptions, discoveryLoaded, modelStatus, availableModels, pickedProviderModel]);

	const runModelGroups = useMemo(
		() =>
			runChoiceAgent && !manualGrokOptions
				? buildRunModelChoiceGroups({
						agent: runChoiceAgent,
						options: harnessRow ?? {
							harness: runChoiceAgent.toolType as AgentId,
							name: getAgentDisplayName(runChoiceAgent.toolType),
							catalog: [],
							runOn: { supported: false, reason: '' },
							sources: [],
						},
						providerModels: availableModels,
						spec: runSpec,
						endpoints: localModelEndpoints,
						hardware: localModelsHardware.profile,
					})
				: [],
		[
			runChoiceAgent,
			manualGrokOptions,
			harnessRow,
			availableModels,
			runSpec,
			localModelEndpoints,
			localModelsHardware.profile,
		]
	);
	useEffect(() => {
		if (
			!manualGrokOptions &&
			discoveryLoaded &&
			// A model with no levels of its own takes none, so the pick goes too.
			(effortStatus === 'discovered' || hasPerModelEffort(discoveryProvider)) &&
			runEffort &&
			!availableEfforts.includes(runEffort)
		)
			setRunEffort('');
	}, [
		manualGrokOptions,
		discoveryLoaded,
		effortStatus,
		discoveryProvider,
		availableEfforts,
		runEffort,
	]);

	// Spec-Driven Auto Run: documents, task counts, loop mode.
	const {
		documents,
		setDocuments,
		initialDocumentsRef,
		taskCounts,
		loadingTaskCounts,
		loopEnabled,
		setLoopEnabled,
		maxLoops,
		setMaxLoops,
		initialLoopEnabledRef,
		initialMaxLoopsRef,
		totalTaskCount,
		hasNoTasks,
		missingDocCount,
	} = useSpecDrivenConfig({ presetDocuments, allDocuments, getDocumentTaskCount });

	// Fresh-context-per mode. Default 'task' preserves legacy behavior (one
	// agent invocation per unchecked task). 'document' makes the agent walk
	// every task in a single invocation, sharing context across them.
	//
	// Declared here (not inside useTaskSelectionRecommendation) because
	// usePlaybookManagement's config needs the current value before that hook
	// runs, and useTaskSelectionRecommendation needs usePlaybookManagement's
	// loadedPlaybook output - neither hook can own this state without a
	// circular call-order problem. See useTaskSelectionRecommendation.ts.
	const [taskSelectionMode, setTaskSelectionMode] = useState<TaskSelectionMode>('task');
	const initialTaskSelectionModeRef = useRef<TaskSelectionMode>('task');
	// Crew squad draft scoped strictly to this Batch Runner modal (never reads or mutates
	// the interactive composer's shared `crewStore.activeDraft`).
	const [batchCrewDraft, setBatchCrewDraft] = useState<CrewSquadDraft | null>(null);
	const [batchCrewDraftScopeKey, setBatchCrewDraftScopeKey] = useState<string | null>(null);
	const [batchCrewDraftPending, setBatchCrewDraftPending] = useState(false);
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	// Explicit workspace path for Crew squad drafting:
	// - Existing worktrees use their own path (never the parent).
	// - New worktrees ("create-new") have no worktreePath before creation, so we scope
	//   explicitly to the parent repository path rather than falling back to an implicit workspace.
	// - Always resolve the hash from the current directory path rather than an old session-ID-keyed
	//   task hash, since changing an agent's cwd preserves its session ID.
	const batchTargetWorkspacePath = !worktreeTarget
		? activeSession?.cwd || activeSession?.projectRoot || null
		: worktreeTarget.mode === 'existing-open'
			? discoverySession?.cwd ||
				discoverySession?.projectRoot ||
				worktreeTarget.worktreePath ||
				null
			: worktreeTarget.mode === 'create-new'
				? worktreeTarget.worktreePath ||
					worktreeParentSession?.cwd ||
					worktreeParentSession?.projectRoot ||
					activeSession?.cwd ||
					activeSession?.projectRoot ||
					null
				: worktreeTarget.worktreePath || null;
	const batchTargetIsRemote = !worktreeTarget
		? isSessionRemote(activeSession)
		: worktreeTarget.mode === 'existing-open'
			? isSessionRemote(discoverySession ?? activeSession)
			: isSessionRemote(worktreeParentSession ?? activeSession);
	const batchTargetScopeKey = !worktreeTarget
		? `session:${sessionId}:${batchTargetWorkspacePath ?? ''}:${batchTargetIsRemote ? 'remote' : 'local'}`
		: `${worktreeTarget.mode}:${worktreeTarget.sessionId ?? ''}:${batchTargetWorkspacePath ?? ''}:${worktreeTarget.newBranchName ?? ''}:${batchTargetIsRemote ? 'remote' : 'local'}`;
	const { hash: resolvedBatchTargetHash } = useCrewWorkspaceHash({
		path: batchTargetWorkspacePath,
		isRemote: batchTargetIsRemote,
		enabled: crewEnabled && Boolean(batchTargetWorkspacePath),
	});
	const batchTargetWorkspaceHash = resolvedBatchTargetHash ?? null;
	const handleBatchCrewDraftChange = useCallback(
		(nextDraft: CrewSquadDraft | null) => {
			setBatchCrewDraft(nextDraft);
			setBatchCrewDraftScopeKey(nextDraft ? batchTargetScopeKey : null);
		},
		[batchTargetScopeKey]
	);
	useEffect(() => {
		setBatchCrewDraft(null);
		setBatchCrewDraftScopeKey(null);
		setBatchCrewDraftPending(false);
	}, [batchTargetWorkspacePath, batchTargetScopeKey]);

	const resolveVerifiedBatchCrewPreamble = useCallback(async (): Promise<string | null> => {
		if (useSettingsStore.getState().encoreFeatures.crew !== true) return null;
		const preamble = batchCrewDraft?.preamble?.trim() || null;
		if (!preamble) return null;
		if (batchCrewDraftScopeKey !== batchTargetScopeKey) return null;
		const draftHash = batchCrewDraft?.workspaceHash?.trim() || '';
		if (!draftHash) return preamble;
		const expectedHash =
			batchTargetWorkspaceHash ??
			(batchTargetWorkspacePath
				? await resolveCrewWorkspaceHash(batchTargetWorkspacePath, {
						isRemote: batchTargetIsRemote,
					}).catch(() => undefined)
				: undefined);
		if (!expectedHash || expectedHash !== draftHash) return null;
		return preamble;
	}, [
		batchCrewDraft,
		batchCrewDraftScopeKey,
		batchTargetIsRemote,
		batchTargetScopeKey,
		batchTargetWorkspaceHash,
		batchTargetWorkspacePath,
	]);

	// Goal-Driven Auto Run: tab, goal, exit criteria, max iterations, and
	// debounced persistence back onto the session.
	const {
		autoRunMode,
		setAutoRunMode,
		goal,
		setGoal,
		exitCriteria,
		setExitCriteria,
		verifyCommand,
		setVerifyCommand,
		maxIterations,
		setMaxIterations,
		persistHours,
		setPersistHours,
		flushGoalConfig,
	} = useGoalDrivenConfig({ sessionId, activeSession });

	// Auto Run help guide overlay (same content as the Auto Run panel's Help
	// button). Renders above this modal; closing it returns here.
	const [showHelp, setShowHelp] = useState(false);

	// Agent prompt: text, saved/default flags, composer, template variables.
	const {
		prompt,
		setPrompt,
		variablesExpanded,
		setVariablesExpanded,
		promptComposerOpen,
		setPromptComposerOpen,
		textareaRef,
		initialPromptRef,
		handleReset,
		handleSave,
		isModified,
		hasUnsavedChanges,
	} = usePromptComposerState({ initialPrompt, showConfirmation, onSave });

	// Playbook management callback to apply loaded playbook configuration
	const handleApplyPlaybook = useCallback(
		(data: {
			documents: BatchDocumentEntry[];
			loopEnabled: boolean;
			maxLoops: number | null;
			prompt: string;
			taskSelectionMode: TaskSelectionMode;
		}) => {
			setDocuments(data.documents);
			setLoopEnabled(data.loopEnabled);
			setMaxLoops(data.maxLoops);
			setPrompt(data.prompt);
			setTaskSelectionMode(data.taskSelectionMode);
		},
		[]
	);

	// Playbook management hook
	const {
		playbooks,
		loadedPlaybook,
		loadingPlaybooks,
		savingPlaybook,
		isPlaybookModified,
		showPlaybookDropdown,
		setShowPlaybookDropdown,
		showSavePlaybookModal,
		setShowSavePlaybookModal,
		showDeleteConfirmModal,
		playbookToDelete,
		playbackDropdownRef,
		handleLoadPlaybook,
		handleDeletePlaybook,
		handleConfirmDeletePlaybook,
		handleCancelDeletePlaybook,
		handleExportPlaybook,
		handleImportPlaybook,
		handleSaveAsPlaybook,
		handleSaveUpdate,
		handleDiscardChanges,
	} = usePlaybookManagement({
		sessionId,
		folderPath,
		allDocuments,
		config: {
			documents,
			loopEnabled,
			maxLoops,
			prompt,
			taskSelectionMode,
		},
		onApplyPlaybook: handleApplyPlaybook,
	});

	// Task/Document fresh-context recommendation engine (context window
	// resolution, threshold, recommendation, auto-apply, override tracking).
	const {
		handleTaskSelectionModeChange,
		showRecommendationWarning,
		recommendationExplanation,
		queueItemNoun,
	} = useTaskSelectionRecommendation({
		documents,
		taskCounts,
		activeSession,
		loadedPlaybook,
		taskSelectionMode,
		setTaskSelectionMode,
		initialTaskSelectionModeRef,
	});

	// Compute if there are unsaved configuration changes
	// This checks if documents, loop settings, or prompt have changed from initial values
	// When a playbook is loaded, it is the saved baseline: comparing against the
	// open-time snapshot flagged a just-saved playbook as unsaved.
	const hasUnsavedConfigChanges = useCallback(() => {
		if (loadedPlaybook) return isPlaybookModified;

		// Check if documents have changed (compare filenames)
		const currentDocFilenames = documents.map((d) => d.filename).sort();
		const initialDocFilenames = [...initialDocumentsRef.current].sort();
		const documentsChanged =
			currentDocFilenames.length !== initialDocFilenames.length ||
			currentDocFilenames.some((f, i) => f !== initialDocFilenames[i]);

		// Check if loop settings have changed
		const loopChanged =
			loopEnabled !== initialLoopEnabledRef.current || maxLoops !== initialMaxLoopsRef.current;

		// Check if prompt has changed
		const promptChanged = prompt !== initialPromptRef.current;

		// Check if task-selection mode has changed
		const taskSelectionModeChanged = taskSelectionMode !== initialTaskSelectionModeRef.current;

		return documentsChanged || loopChanged || promptChanged || taskSelectionModeChanged;
	}, [
		loadedPlaybook,
		isPlaybookModified,
		documents,
		loopEnabled,
		maxLoops,
		prompt,
		taskSelectionMode,
	]);

	// Handler for closing with unsaved changes check
	const handleCloseWithConfirmation = useCallback(() => {
		// Persist any pending goal edits before closing so a quick close (before the
		// debounce fires) doesn't drop the user's last keystrokes. Goal config auto-saves,
		// so it isn't part of the spec-mode "unsaved changes" prompt below.
		flushGoalConfig();
		if (hasUnsavedConfigChanges()) {
			showConfirmation(
				'You have unsaved changes to your Auto Run configuration. Close without saving?',
				() => {
					onClose();
				}
			);
		} else {
			onClose();
		}
	}, [flushGoalConfig, hasUnsavedConfigChanges, showConfirmation, onClose]);

	// Validate what the agent will actually receive: a prompt that never names
	// {{DOCUMENT_PATH}} gets the default's task-selection and document blocks
	// appended at dispatch, so it references tasks even when its own text does not.
	const hasValidPrompt = useMemo(
		() => validateAgentPromptHasTaskReference(buildDesktopAutoRunPrompt(prompt, taskSelectionMode)),
		[prompt, taskSelectionMode]
	);
	const isPromptEmpty = !prompt || !prompt.trim();

	// Goal mode is launch-ready as soon as a non-empty goal is entered. The
	// document/prompt gates below are meaningless without documents, so goal mode
	// uses this single check instead.
	const isGoalEmpty = !goal.trim();
	const goalMode = autoRunMode === 'goal';

	// Block launch (but not configuration) while the agent for this session is mid-thought.
	const isAgentBusy = activeSession?.state === 'busy' || activeSession?.state === 'connecting';

	// One Auto Run per agent at a time. If this session already has an active
	// batch (spec OR goal driven), block launching another regardless of the
	// mode the user is currently looking at. errorPaused runs still occupy the
	// agent, so a paused run blocks a fresh launch too.
	const isBatchRunningForSession = useBatchStore(
		useCallback((s) => !!s.batchRunStates[sessionId]?.isRunning, [sessionId])
	);

	// Dispatching to a separate worktree spawns/uses a different agent, so the current
	// session being busy is irrelevant - let the user launch regardless. (Busy open-worktree
	// targets are already disabled in the WorktreeRunSection dropdown.)
	const blocksLaunchWhileBusy = isAgentBusy && worktreeTarget === null;

	// A scheduled run is only offered for Spec-Driven runs: the Cue autorun
	// payload is a document list, and Goal-Driven runs have no documents.
	const isScheduled = scheduledStart !== '' && !goalMode;
	const scheduleError = isScheduled ? validateScheduledStart(scheduledStart) : null;

	// Whether the Go button should be disabled, branching on the active mode.
	// Scheduling deliberately ignores `blocksLaunchWhileBusy` and
	// `isBatchRunningForSession`: those describe the agent right now, and a run
	// scheduled for 6am has no reason to care what the agent is doing at 11pm.
	// The engine re-checks readiness when the run actually fires.
	const isGoDisabled =
		batchCrewDraftPending ||
		isPreparingWorktree ||
		isScheduling ||
		scheduleError !== null ||
		(!isScheduled && (blocksLaunchWhileBusy || isBatchRunningForSession)) ||
		(goalMode
			? isGoalEmpty
			: hasNoTasks ||
				documents.length === 0 ||
				documents.length === missingDocCount ||
				isPromptEmpty ||
				!hasValidPrompt);

	const handleBatchEscape = () => {
		if (showDeleteConfirmModal) {
			handleCancelDeletePlaybook();
		} else if (showSavePlaybookModal) {
			setShowSavePlaybookModal(false);
		} else {
			handleCloseWithConfirmation();
		}
	};

	// Cmd+Shift+[ / Cmd+Shift+] cycle between the Spec-Driven and Goal-Driven
	// tabs. Suppressed while a nested overlay is up (help, prompt composer, or a
	// playbook save/delete dialog) so the shortcut doesn't shift the tab behind them.
	useBracketTabCycle<'spec' | 'goal'>({
		enabled: !showHelp && !promptComposerOpen && !showSavePlaybookModal && !showDeleteConfirmModal,
		values: AUTO_RUN_MODES,
		active: autoRunMode,
		onChange: setAutoRunMode,
	});

	// One-click save: update the loaded playbook in place, or create a new one
	// named YYYY-MM-DD-CODENAME from the first document, then close.
	const handleSaveAndExit = async () => {
		if (documents.length === 0 || savingPlaybook) return;
		onSave(prompt);
		let saved = loadedPlaybook;
		if (!loadedPlaybook) {
			const name = autoPlaybookName(
				documents[0].filename,
				playbooks.map((p) => p.name)
			);
			saved = await handleSaveAsPlaybook(name);
		} else if (isPlaybookModified) {
			saved = await handleSaveUpdate();
		}
		if (!saved) {
			notifyCenterFlash({ message: 'Failed to save playbook', color: 'red' });
			return;
		}
		notifyCenterFlash({ message: `Saved playbook "${saved.name}"`, color: 'green' });
		onClose();
	};

	/**
	 * Hand the run to Maestro Cue as a one-shot `time.once` subscription instead
	 * of launching it now.
	 *
	 * Document paths are resolved to absolute here, at SCHEDULE time, and travel
	 * with the subscription. The agent's Auto Run folder is a mutable setting,
	 * so resolving late would mean repointing that folder between scheduling and
	 * firing silently runs a different set of documents than the user picked.
	 *
	 * `keepOnFailure` leaves the subscription on disk when the launch fails.
	 * A `time.once` sub is consumed on any terminal status, so without it a
	 * failed 6am launch would delete itself and leave nothing to inspect - the
	 * user would just find that their run never happened.
	 */
	const handleSchedule = async () => {
		if (batchCrewDraftPending) return;
		const validationError = validateScheduledStart(scheduledStart);
		if (validationError) {
			notifyToast({ color: 'red', title: 'Cannot schedule run', message: validationError });
			return;
		}
		const fireAt = fromDateTimeLocalValue(scheduledStart);
		if (!fireAt) return;

		if (!folderPath) {
			notifyToast({
				color: 'red',
				title: 'Cannot schedule run',
				message: 'This agent has no Auto Run folder configured.',
			});
			return;
		}

		onSave(prompt);

		const crewDraftPreamble = await resolveVerifiedBatchCrewPreamble();
		const effectiveScheduledPrompt = crewDraftPreamble
			? applyCrewDraftPreamble(prompt, crewDraftPreamble)
			: prompt;

		const validDocuments = documents.filter((doc) => !doc.isMissing);
		if (validDocuments.length === 0) return;

		setIsScheduling(true);
		try {
			await cueService.createScheduledTask({
				agentId: sessionId,
				kind: 'once',
				fireAt: fireAt.toISOString(),
				keepOnFailure: true,
				autoRun: {
					documents: validDocuments.map((doc) => joinPath(folderPath, `${doc.filename}.md`)),
					reset_on_completion: validDocuments.map((doc) => doc.resetOnCompletion),
					prompt: effectiveScheduledPrompt,
					loop_enabled: loopEnabled,
					...(loopEnabled && maxLoops ? { max_loops: maxLoops } : {}),
					...(effectiveRunModel && { model: effectiveRunModel }),
					...(runRunOn && { run_on: runRunOn }),
					...(runEffort && { effort: runEffort }),
					// Everything else the immediate path hands `onGo` for a
					// Spec-Driven run. Left out, a scheduled run fires with the
					// defaults instead of what this window was set to.
					...(taskSelectionMode === 'document' && { task_selection_mode: 'document' as const }),
					...(ignoreModelHints && { ignore_model_hints: true }),
					...(autoResumeOnError ? {} : { auto_resume_on_error: false }),
					auto_resume_after_min: clampAutoResumeMinutes(autoResumeAfterMin),
					max_auto_resumes: clampMaxAutoResumes(maxAutoResumes),
					// The worktree is resolved when the run FIRES, not now: a new one
					// is created then, and an existing one is looked up then.
					...(worktreeTarget && { worktree: cueWorktreeFromRunTarget(worktreeTarget) }),
				},
			});
			notifyToast({
				color: 'green',
				title: 'Auto Run scheduled',
				message: `Starts ${fireAt.toLocaleString()}. Cancel it under Scheduled Tasks in the Cue window.`,
				sessionId,
			});
			onClose();
		} catch (err) {
			captureException(err, { extra: { sessionId, scheduledStart } });
			notifyToast({
				color: 'red',
				title: 'Could not schedule Auto Run',
				message: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setIsScheduling(false);
		}
	};

	const handleGo = async () => {
		if (batchCrewDraftPending) return;
		// A scheduled start hands the run to Cue rather than launching it. Checked
		// first so none of the launch-time side effects below (worktree prep,
		// batch dispatch) run for a run that is not starting yet.
		if (isScheduled) {
			await handleSchedule();
			return;
		}

		// Also save when running
		onSave(prompt);

		// Persist the latest goal config immediately on launch (flush any pending
		// debounced save) so the session reflects exactly what was run.
		flushGoalConfig();

		// Filter out missing documents before starting batch run
		const validDocuments = documents.filter((doc) => !doc.isMissing);

		// Auto-resume travels on both run kinds. `autoResumeOnError` is written
		// only when OFF: absence means ON everywhere else in the codebase, so
		// writing `true` would be noise in every logged config.
		const autoResumeFields = {
			...(autoResumeOnError ? {} : { autoResumeOnError: false }),
			autoResumeAfterMin: clampAutoResumeMinutes(autoResumeAfterMin),
			maxAutoResumes: clampMaxAutoResumes(maxAutoResumes),
		};

		const crewDraftPreamble = await resolveVerifiedBatchCrewPreamble();
		const effectiveBatchPrompt = crewDraftPreamble
			? applyCrewDraftPreamble(prompt, crewDraftPreamble)
			: prompt;

		// Build config (worktree configuration is now managed separately via WorktreeConfigModal).
		// The presence of `goalConfig` is the discriminator the engine uses to route to the
		// goal runner; in goal mode there are no documents and no loop/task-selection semantics.
		// Carry any local Crew draft preamble on `config.prompt` so useGoalRunner prepends it
		// cleanly ahead of the goal template without mutating the goal text itself.
		const config: BatchRunConfig =
			autoRunMode === 'goal'
				? {
						documents: [],
						prompt: crewDraftPreamble ?? '',
						loopEnabled: false,
						maxLoops: null,
						goalConfig: {
							goal: goal.trim(),
							exitCriteria: exitCriteria.trim(),
							...goalVerifyCommandField(verifyCommand),
							maxIterations,
							...(persistHours !== null && { persistHours }),
						},
						...(worktreeTarget && { worktreeTarget }),
						...(effectiveRunModel && { model: effectiveRunModel }),
						...(runRunOn && { runOn: runRunOn }),
						...(runEffort && { effort: runEffort }),
						...autoResumeFields,
					}
				: {
						documents: validDocuments,
						prompt: effectiveBatchPrompt,
						...(loadedPlaybook && { playbookName: loadedPlaybook.name }),
						loopEnabled,
						maxLoops: loopEnabled ? maxLoops : null,
						taskSelectionMode,
						...(worktreeTarget && { worktreeTarget }),
						...(effectiveRunModel && { model: effectiveRunModel }),
						...(runRunOn && { runOn: runRunOn }),
						...(runEffort && { effort: runEffort }),
						...(ignoreModelHints && { ignoreModelHints: true }),
						...autoResumeFields,
					};

		logger.info('[BatchRunnerModal] handleGo - calling onGo with config:', undefined, config);
		window.maestro.logger.log('info', 'Go button clicked', 'BatchRunnerModal', {
			documentsCount: validDocuments.length,
			autoRunMode,
		});

		// Worktree creation/opening requires async work - show loading state
		const needsWorktreePrep =
			worktreeTarget?.mode === 'create-new' || worktreeTarget?.mode === 'existing-closed';

		if (needsWorktreePrep) {
			setIsPreparingWorktree(true);
			try {
				await onGo(config);
				onClose();
			} catch {
				// Keep modal open so the user can adjust config and retry
			} finally {
				setIsPreparingWorktree(false);
			}
		} else {
			onGo(config);
			onClose();
		}
	};

	return (
		<>
			<Modal
				theme={theme}
				title="Maestro Auto Run"
				priority={MODAL_PRIORITIES.BATCH_RUNNER}
				onClose={handleCloseWithConfirmation}
				onEscape={handleBatchEscape}
				showHeader={false}
				resizeKey="batch-runner"
				defaultSize={{ width: 720, height: 720 }}
				minSize={{ width: 560, height: 440 }}
				cardClassName="select-none"
				contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			>
				{/* Header */}
				<div
					className="flex-wrap p-4 border-b flex items-center justify-between gap-2 shrink-0 whitespace-nowrap"
					style={{ borderColor: theme.colors.border }}
				>
					<div className="flex items-center gap-2 min-w-0">
						<PlayCircle className="w-5 h-5 shrink-0" style={{ color: theme.colors.accent }} />
						<h2 className="text-sm font-bold truncate" style={{ color: theme.colors.textMain }}>
							Maestro Auto Run
						</h2>
						<button
							onClick={() => setShowHelp(true)}
							className="p-1 rounded hover:bg-white/10 transition-colors"
							aria-label="Open help"
							title="About Maestro Auto Run"
							style={{ color: theme.colors.textDim }}
						>
							<HelpCircle className="w-4 h-4" />
						</button>
					</div>
					<div className="flex-wrap flex items-center gap-4 phone:gap-2">
						{/* Auto Run active pill - shown when this agent already has a run in
						    flight, explaining why Go is disabled in both modes. */}
						{isBatchRunningForSession && (
							<div
								className="flex items-center gap-1 px-2 py-1 rounded-full text-2xs font-semibold whitespace-nowrap"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
									border: `1px solid ${theme.colors.accent}`,
								}}
								title="An Auto Run is already active for this agent"
							>
								<Play className="w-2.5 h-2.5" />
								<span>Auto Run active</span>
							</div>
						)}
						{/* Agent thinking pill - shown only while the session agent is busy.
						    Lives in the header (rather than over the Go button) so it stays
						    visible without forcing the modal footer to grow. */}
						{isAgentBusy && !isBatchRunningForSession && (
							<div
								className="flex items-center gap-1 px-2 py-1 rounded-full text-2xs font-semibold whitespace-nowrap"
								style={{
									backgroundColor: theme.colors.warning,
									color: getStatusForeground(theme.colors, 'warning'),
									border: `1px solid ${theme.colors.warning}`,
								}}
							>
								<Brain className="w-2.5 h-2.5 animate-pulse" />
								<span>Agent thinking</span>
							</div>
						)}
						{/* Goal mode shows a small pill instead of the task count (which is
						    meaningless without documents); spec mode shows the task total.
						    A phone drops the goal pill: the tabs just below say the same. */}
						{goalMode ? (
							<div
								className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg phone:hidden"
								style={{
									backgroundColor: theme.colors.accent + '20',
									border: `1px solid ${theme.colors.accent}40`,
								}}
							>
								<Target className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
								<span className="text-xs font-medium" style={{ color: theme.colors.accent }}>
									Goal-Driven
								</span>
							</div>
						) : (
							/* Total Task Count Badge */
							<div
								className="flex items-center gap-2 px-3 py-1.5 rounded-lg"
								style={{
									backgroundColor: hasNoTasks
										? theme.colors.error + '20'
										: theme.colors.success + '20',
									border: `1px solid ${hasNoTasks ? theme.colors.error + '40' : theme.colors.success + '40'}`,
								}}
							>
								<span
									className="text-lg font-bold"
									style={{ color: hasNoTasks ? theme.colors.error : theme.colors.success }}
								>
									{loadingTaskCounts ? '...' : totalTaskCount}
								</span>
								<span
									className="text-xs font-medium"
									style={{ color: hasNoTasks ? theme.colors.error : theme.colors.success }}
								>
									{totalTaskCount === 1 ? 'task' : 'tasks'}
								</span>
							</div>
						)}
						<button
							onClick={handleCloseWithConfirmation}
							aria-label="Close"
							style={{ color: theme.colors.textDim }}
						>
							<X className="w-4 h-4" />
						</button>
					</div>
				</div>

				{/* Content */}
				<div className="flex-1 overflow-y-auto p-6">
					{/* Spec-Driven / Goal-Driven tabs - the top-level choice for how this
					    Auto Run is driven. Everything below adapts to the selection. */}
					<div className="mb-6">
						<p className="text-xs mb-2" style={{ color: theme.colors.textDim }}>
							Spec-Driven runs your checklist documents to completion. Goal-Driven pursues an
							open-ended goal until the agent reports it's done.
						</p>
						<ToggleButtonGroup<'spec' | 'goal'>
							options={[
								{ value: 'spec', label: 'Spec-Driven' },
								{ value: 'goal', label: 'Goal-Driven' },
							]}
							value={autoRunMode}
							onChange={setAutoRunMode}
							theme={theme}
						/>
					</div>

					{/* Playbook Section - Spec-Driven only; playbooks are checklist
					    documents, which have no meaning in Goal-Driven mode. */}
					{!goalMode && (
						<div className="mb-6 flex flex-wrap items-center justify-center gap-2">
							{/* The two groups below are `contents`, so their buttons are direct
							    flex items of this centered row rather than two edge-anchored
							    clusters. The whole set stays centered and wraps as buttons
							    appear and disappear with the playbook state. */}
							{/* Load / Import / Playbook Exchange */}
							<div className="contents">
								{/* Load Playbook Dropdown - only show when playbooks exist or one is loaded */}
								{(playbooks.length > 0 || loadedPlaybook) && (
									<div className="relative" ref={playbackDropdownRef}>
										<button
											onClick={() => setShowPlaybookDropdown(!showPlaybookDropdown)}
											className="min-w-0 max-w-full flex items-center gap-2 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors"
											style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
											disabled={loadingPlaybooks}
										>
											<FolderOpen className="w-4 h-4" style={{ color: theme.colors.accent }} />
											<span className="truncate text-sm">
												{loadedPlaybook ? loadedPlaybook.name : 'Load Playbook'}
											</span>
											<ChevronDown
												className="w-3.5 h-3.5"
												style={{ color: theme.colors.textDim }}
											/>
										</button>

										{/* Dropdown Menu */}
										{showPlaybookDropdown && (
											<div
												className="absolute top-full left-0 mt-1 min-w-64 max-w-[calc(700px-48px)] w-max rounded-lg z-10 overflow-hidden"
												style={{
													...elevatedSurfaceStyle(theme),
												}}
											>
												<div className="max-h-48 overflow-y-auto">
													{playbooks.map((pb) => (
														<div
															key={pb.id}
															className={`flex items-center gap-2 px-3 py-2 hover:bg-white/5 cursor-pointer transition-colors ${
																loadedPlaybook?.id === pb.id ? 'bg-white/10' : ''
															}`}
															onClick={() => handleLoadPlaybook(pb)}
														>
															<span
																className="flex-1 text-sm"
																style={{ color: theme.colors.textMain }}
															>
																{pb.name}
															</span>
															<span
																className="text-2xs shrink-0"
																style={{ color: theme.colors.textDim }}
															>
																{pb.documents.length} doc{pb.documents.length !== 1 ? 's' : ''}
															</span>
															<button
																onClick={(e) => {
																	e.stopPropagation();
																	handleExportPlaybook(pb);
																}}
																className="p-1 rounded hover:bg-white/10 transition-colors shrink-0"
																style={{ color: theme.colors.textDim }}
																title="Export playbook"
															>
																<Download className="w-3 h-3" />
															</button>
															<button
																onClick={(e) => handleDeletePlaybook(pb, e)}
																className="p-1 rounded hover:bg-white/10 transition-colors shrink-0"
																style={{ color: theme.colors.textDim }}
																title="Delete playbook"
															>
																<X className="w-3 h-3" />
															</button>
														</div>
													))}
												</div>
											</div>
										)}
									</div>
								)}

								{/* Import Playbook - always visible so users with zero existing
							    playbooks can still import a .maestro-playbook.zip. Previously
							    lived inside the Load Playbook dropdown, which only renders when
							    at least one playbook exists - making the entry point unreachable
							    on fresh worktrees / first-time users. */}
								<button
									onClick={handleImportPlaybook}
									className="flex items-center gap-2 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									title="Import a playbook from a .maestro-playbook.zip file"
								>
									<Upload className="w-4 h-4" style={{ color: theme.colors.accent }} />
									<span className="text-sm">Import Playbook</span>
								</button>

								{/* Playbook Exchange button */}
								{onOpenMarketplace && (
									<button
										onClick={onOpenMarketplace}
										className="flex items-center gap-2 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors"
										style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
										title="Browse Playbook Exchange"
									>
										<LayoutGrid className="w-4 h-4" style={{ color: theme.colors.accent }} />
										<span className="text-sm">Playbook Exchange</span>
									</button>
								)}
							</div>

							{/* Save as Playbook OR Save Update / Save as New / Discard */}
							<div className="contents">
								{/* Save as Playbook button - shown when >1 doc and no playbook loaded */}
								{documents.length > 1 && !loadedPlaybook && (
									<button
										onClick={() => setShowSavePlaybookModal(true)}
										className="flex items-center gap-2 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors"
										style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									>
										<Bookmark className="w-4 h-4" style={{ color: theme.colors.accent }} />
										<span className="text-sm">Save as Playbook</span>
									</button>
								)}

								{/* Save Update, Save as New, and Discard buttons - shown when playbook is loaded and modified */}
								{loadedPlaybook && isPlaybookModified && (
									<>
										<button
											onClick={handleDiscardChanges}
											className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors"
											style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
											title="Discard changes and reload original playbook configuration"
										>
											<RotateCcw className="w-3.5 h-3.5" />
											<span className="text-sm">Discard</span>
										</button>
										<button
											onClick={() => setShowSavePlaybookModal(true)}
											disabled={savingPlaybook}
											className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
											style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
											title="Save as a new playbook with a different name"
										>
											<Bookmark className="w-3.5 h-3.5" />
											<span className="text-sm">Save as New</span>
										</button>
										<button
											onClick={handleSaveUpdate}
											disabled={savingPlaybook}
											className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border hover:bg-white/5 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
											style={{ borderColor: theme.colors.accent, color: theme.colors.accent }}
											title="Save changes to the loaded playbook"
										>
											<Save className="w-3.5 h-3.5" />
											<span className="text-sm">
												{savingPlaybook ? 'Saving...' : 'Save Update'}
											</span>
										</button>
									</>
								)}
							</div>
						</div>
					)}

					{/* Documents Section (Spec-Driven) or Goal config (Goal-Driven) */}
					{goalMode ? (
						<GoalConfigPanel
							theme={theme}
							agent={verifyAgent}
							goal={goal}
							exitCriteria={exitCriteria}
							verifyCommand={verifyCommand}
							maxIterations={maxIterations}
							persistHours={persistHours}
							onGoalChange={setGoal}
							onExitCriteriaChange={setExitCriteria}
							onVerifyCommandChange={setVerifyCommand}
							onMaxIterationsChange={setMaxIterations}
							onPersistHoursChange={setPersistHours}
						/>
					) : (
						<DocumentsPanel
							theme={theme}
							documents={documents}
							setDocuments={setDocuments}
							taskCounts={taskCounts}
							loadingTaskCounts={loadingTaskCounts}
							loopEnabled={loopEnabled}
							setLoopEnabled={setLoopEnabled}
							maxLoops={maxLoops}
							setMaxLoops={setMaxLoops}
							allDocuments={allDocuments}
							documentTree={documentTree as import('./DocumentsPanel').DocTreeNode[] | undefined}
							onRefreshDocuments={onRefreshDocuments}
						/>
					)}

					{/* Run in Worktree Section - hidden for non-git repos since worktrees require git */}
					{worktreeParentSession?.isGitRepo && (
						<WorktreeRunSection
							theme={theme}
							activeSession={worktreeParentSession}
							worktreeChildren={worktreeChildren}
							worktreeTarget={worktreeTarget}
							onWorktreeTargetChange={setWorktreeTarget}
							onOpenWorktreeConfig={handleOpenWorktreeConfig}
						/>
					)}

					{/* Start: Now / At a set time. Spec-Driven only - a scheduled run is
					    stored as a Cue autorun subscription keyed on a document list, and
					    Goal-Driven runs have no documents to key on. Scheduling is a Cue
					    feature, so the control exists only while Maestro Cue is on. */}
					{!goalMode && maestroCueEnabled && (
						<ScheduleRunSection
							theme={theme}
							value={scheduledStart}
							onChange={setScheduledStart}
							cueEnabled={maestroCueEnabled}
						/>
					)}

					{/* Crew Squad Draft Picker (Encore-gated on crew; scoped locally to this Auto Run) */}
					{batchTargetWorkspacePath && (
						<CrewSquadDraftPicker
							theme={theme}
							surface="batch-section"
							isolated
							draft={batchCrewDraft}
							onDraftChange={handleBatchCrewDraftChange}
							workspaceHash={batchTargetWorkspaceHash}
							workspacePath={batchTargetWorkspacePath}
							isRemote={batchTargetIsRemote}
							workspaceScopeKey={batchTargetScopeKey}
							onPendingChange={setBatchCrewDraftPending}
						/>
					)}

					{/* Spec-Driven config: Fresh-context selector + Agent Prompt. Hidden in
					    goal mode, where the agent prompt is built internally by the goal
					    runner and "Fresh context per" has no meaning without documents. */}
					{!goalMode && (
						<div className="mb-6 flex flex-col gap-2">
							{/* Fresh-context-per selector - drives {{TASK_SELECTION_BLOCK}}.
							    Hidden until at least one document is selected; the mode is then
							    auto-chosen from the docs' task counts and the agent context window. */}
							{documents.length > 0 && (
								<div className="mb-2">
									<div
										className="text-2xs font-bold uppercase mb-1.5"
										style={{ color: theme.colors.textDim }}
									>
										Fresh context per:
									</div>
									{recommendationExplanation && (
										<p
											className="text-2xs mb-1.5"
											style={{
												color: showRecommendationWarning
													? theme.colors.warning
													: theme.colors.textDim,
											}}
										>
											{recommendationExplanation}
										</p>
									)}
									<ToggleButtonGroup<TaskSelectionMode>
										options={[
											{ value: 'task', label: 'Task' },
											{ value: 'document', label: 'Document' },
										]}
										value={taskSelectionMode}
										onChange={handleTaskSelectionModeChange}
										theme={theme}
									/>
									<p className="text-2xs mt-1.5" style={{ color: theme.colors.textDim }}>
										{taskSelectionMode === 'task'
											? 'A new agent session is spawned for each unchecked task, clean context per work in the document.'
											: 'A new agent session is spawned for each document, processing all tasks together.'}
									</p>
								</div>
							)}

							<div className="flex items-center justify-between">
								<div className="flex items-center gap-3">
									<label
										className="text-xs font-bold uppercase"
										style={{ color: theme.colors.textDim }}
									>
										Agent Prompt
									</label>
									{isModified && (
										<span
											className="text-2xs px-2 py-0.5 rounded-full"
											style={{
												backgroundColor: theme.colors.accent + '20',
												color: theme.colors.accent,
											}}
										>
											CUSTOMIZED
										</span>
									)}
								</div>
								<button
									onClick={handleReset}
									disabled={!isModified}
									className="flex items-center gap-1 text-xs px-2 py-1 rounded hover:bg-white/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
									style={{ color: theme.colors.textDim }}
									title="Reset to default prompt"
								>
									<RotateCcw className="w-3 h-3" />
									Reset
								</button>
							</div>
							<div className="text-2xs mb-2" style={{ color: theme.colors.textDim }}>
								This prompt is sent to the AI agent for each {queueItemNoun} in the queue.{' '}
								{isModified && lastModifiedAt && (
									<span style={{ color: theme.colors.textMain }}>
										Last modified {formatLastModified(lastModifiedAt)}.
									</span>
								)}
							</div>

							{/* Template Variables Documentation */}
							<div
								className="rounded-lg border overflow-hidden mb-2"
								style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
							>
								<button
									onClick={() => setVariablesExpanded(!variablesExpanded)}
									className="w-full px-3 py-2 flex items-center justify-between hover:bg-white/5 transition-colors"
								>
									<div className="flex items-center gap-2">
										<Variable className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
										<span
											className="text-xs font-bold uppercase"
											style={{ color: theme.colors.textDim }}
										>
											Template Variables
										</span>
									</div>
									{variablesExpanded ? (
										<ChevronDown className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
									) : (
										<ChevronRight className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
									)}
								</button>
								{variablesExpanded && (
									<div
										className="px-3 pb-3 pt-1 border-t select-text"
										style={{ borderColor: theme.colors.border }}
									>
										<p className="text-2xs mb-2" style={{ color: theme.colors.textDim }}>
											Use these variables in your prompt. They will be replaced with actual values
											at runtime.
										</p>
										<div className="grid grid-cols-2 gap-x-4 gap-y-1 max-h-48 overflow-y-auto scrollbar-thin">
											{templateVariables.map(({ variable, description }) => (
												<div key={variable} className="flex items-center gap-2 py-0.5">
													<code
														className="text-2xs font-mono px-1 py-0.5 rounded shrink-0"
														style={{
															backgroundColor: theme.colors.bgActivity,
															color: theme.colors.accent,
														}}
													>
														{variable}
													</code>
													<span
														className="text-2xs truncate"
														style={{ color: theme.colors.textDim }}
													>
														{description}
													</span>
												</div>
											))}
										</div>
									</div>
								)}
							</div>
							<div className="relative">
								<textarea
									ref={textareaRef}
									value={prompt}
									onChange={(e) => setPrompt(e.target.value)}
									onKeyDown={(e) => {
										// Insert actual tab character instead of moving focus
										if (e.key === 'Tab') {
											e.preventDefault();
											const textarea = e.currentTarget;
											const start = textarea.selectionStart;
											const end = textarea.selectionEnd;
											const newValue = prompt.substring(0, start) + '\t' + prompt.substring(end);
											setPrompt(newValue);
											// Restore cursor position after the tab
											requestAnimationFrame(() => {
												textarea.selectionStart = start + 1;
												textarea.selectionEnd = start + 1;
											});
										}
									}}
									className="w-full p-4 pr-10 rounded border bg-transparent outline-none resize-none font-mono text-sm"
									style={{
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
										minHeight: '200px',
									}}
									placeholder="Enter the system prompt for auto-run..."
								/>
								<button
									onClick={() => setPromptComposerOpen(true)}
									className="absolute top-2 right-2 p-1.5 rounded hover:bg-white/10 transition-colors"
									style={{ color: theme.colors.textDim }}
									title="Expand editor"
								>
									<Maximize2 className="w-4 h-4" />
								</button>
							</div>
							{/* Prompt validation warning */}
							{isPromptEmpty && (
								<div
									className="text-xs px-3 py-2 rounded"
									style={{
										backgroundColor: theme.colors.error + '15',
										color: theme.colors.error,
									}}
								>
									Agent prompt cannot be empty. Reset to default or provide a prompt.
								</div>
							)}
							{!isPromptEmpty && !hasValidPrompt && (
								<div
									className="text-xs px-3 py-2 rounded"
									style={{
										backgroundColor: theme.colors.error + '15',
										color: theme.colors.error,
									}}
								>
									Agent prompt must reference Markdown tasks (e.g., include checkbox syntax like
									&quot;- [ ]&quot; or the phrase &quot;markdown task&quot;).
								</div>
							)}
						</div>
					)}

					{/* Per-run model / effort override. Applies to every agent spawn this
					    run makes (both modes, and worktree-dispatched runs), and dies with
					    the run - the agent's own configured model is left alone. Each
					    Grok field permits manual entry while metadata is unqualified. Lives last in
					    both modes so the two layouts stay consistent. */}
					{(manualGrokOptions ||
						hasRunModelChoices(runModelGroups) ||
						availableEfforts.length > 0) && (
						<div className="flex flex-col gap-2">
							<div className="text-2xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
								Model for this run
							</div>
							<div className="flex items-center gap-2">
								{manualGrokOptions && (
									<>
										<FormInput
											theme={theme}
											label="Model for this run"
											value={runModel}
											onChange={setRunModel}
											placeholder="Use agent default"
											addon={
												availableModels.length > 0 ? (
													<select
														aria-label="Suggested models for this run"
														value=""
														onChange={(e) => setRunModel(e.target.value)}
														style={{
															backgroundColor: theme.colors.bgMain,
															color: theme.colors.textMain,
														}}
													>
														<option value="" disabled>
															Models
														</option>
														{availableModels.map((model) => (
															<option key={model} value={model}>
																{model}
															</option>
														))}
													</select>
												) : undefined
											}
										/>
										<FormInput
											theme={theme}
											label="Reasoning effort for this run"
											value={runEffort}
											onChange={setRunEffort}
											placeholder="Default effort"
										/>
									</>
								)}

								{/* The provider's models and every Local Models source's,
								    one list (`buildRunModelChoiceGroups`). */}
								{!manualGrokOptions && hasRunModelChoices(runModelGroups) && (
									<select
										value={runSpec}
										onChange={(e) => setRunSpec(e.target.value)}
										aria-label="Model for this run"
										data-testid="batch-run-model"
										className="flex-1 min-w-0 rounded-lg border px-3 py-1.5 text-sm outline-none"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										<AssignmentOptionElements groups={runModelGroups} />
									</select>
								)}
								{!manualGrokOptions && availableEfforts.length > 0 && (
									<select
										value={runEffort}
										onChange={(e) => setRunEffort(e.target.value)}
										aria-label="Reasoning effort for this run"
										className="flex-1 min-w-0 rounded-lg border px-3 py-1.5 text-sm outline-none"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										<option value="">Default effort</option>
										{availableEfforts.map((e) => (
											<option key={e} value={e}>
												{e}
											</option>
										))}
									</select>
								)}
							</div>
							{manualGrokOptions &&
								(modelStatus !== 'discovered' || effortStatus !== 'discovered') && (
									<p className="text-2xs" style={{ color: theme.colors.textDim }}>
										Model or effort options are unavailable. Enter a supported value, or leave blank
										to use the agent default.
									</p>
								)}
							<p className="text-2xs" style={{ color: theme.colors.textDim }}>
								Overrides the agent&apos;s configured model for this run only. The agent&apos;s own
								settings and its interactive tabs are unchanged.
							</p>
							{/* Spec-Driven only: a Goal-Driven run has no documents, so there are
							    no markers to ignore. */}
							{autoRunMode !== 'goal' && (
								<div className="flex items-start justify-between gap-3 pt-1">
									<div className="flex flex-col gap-0.5">
										<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
											Ignore model hints in documents
										</span>
										<span className="text-2xs" style={{ color: theme.colors.textDim }}>
											Run every task at the model and effort above, skipping the playbook&apos;s
											per-phase and per-task model markers. With the pickers on their defaults, that
											means the agent&apos;s own settings.
										</span>
									</div>
									<ToggleSwitch
										checked={ignoreModelHints}
										onChange={setIgnoreModelHints}
										theme={theme}
										size="sm"
										ariaLabel="Ignore model hints in documents"
									/>
								</div>
							)}
						</div>
					)}

					{/* Auto-resume. Deliberately OUTSIDE the model block above: that block
					    only renders when the agent reports models or efforts, and an agent
					    that reports neither still stops on errors. Nesting it there would
					    silently deny auto-resume to exactly the agents nobody is watching. */}
					<div className="flex flex-col gap-2">
						<div className="text-2xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
							If this run hits an error
						</div>
						<div className="flex items-start justify-between gap-3">
							<div className="flex flex-col gap-0.5">
								<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
									Auto-resume after
								</span>
								<span className="text-2xs" style={{ color: theme.colors.textDim }}>
									An error pauses the run until someone clicks Resume. With this on, Maestro waits
									and clicks it for you, then gives up after the attempts below and leaves an ERR
									badge on the agent. Quota pauses are left to Auto-Resume on Limit, which waits for
									the window to actually reopen.
								</span>
							</div>
							<ToggleSwitch
								checked={autoResumeOnError}
								onChange={setAutoResumeOnError}
								theme={theme}
								size="sm"
								ariaLabel="Auto-resume after an error"
							/>
						</div>
						{autoResumeOnError && (
							<div className="flex flex-wrap items-center gap-4 pt-1">
								<label className="flex items-center gap-2">
									<span className="text-2xs" style={{ color: theme.colors.textDim }}>
										Wait (minutes)
									</span>
									<input
										type="number"
										min={AUTO_RESUME_MIN_MINUTES}
										max={AUTO_RESUME_MAX_MINUTES}
										value={autoResumeAfterMin}
										onChange={(e) => setAutoResumeAfterMin(parseInt(e.target.value, 10))}
										onBlur={() => setAutoResumeAfterMin(clampAutoResumeMinutes(autoResumeAfterMin))}
										aria-label="Minutes to wait before auto-resuming"
										className="w-20 rounded border px-2 py-1 text-xs bg-transparent outline-none"
										style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									/>
								</label>
								<label className="flex items-center gap-2">
									<span className="text-2xs" style={{ color: theme.colors.textDim }}>
										Max auto-resumes
									</span>
									<input
										type="number"
										min={AUTO_RESUME_MIN_ATTEMPTS}
										max={AUTO_RESUME_MAX_ATTEMPTS}
										value={maxAutoResumes}
										onChange={(e) => setMaxAutoResumes(parseInt(e.target.value, 10))}
										onBlur={() => setMaxAutoResumes(clampMaxAutoResumes(maxAutoResumes))}
										aria-label="Maximum automatic resumes before stopping"
										className="w-20 rounded border px-2 py-1 text-xs bg-transparent outline-none"
										style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									/>
								</label>
							</div>
						)}
					</div>
				</div>

				{/* Footer */}
				<div
					className="flex-wrap p-4 border-t flex items-center justify-between shrink-0 whitespace-nowrap phone:gap-3"
					style={{ borderColor: theme.colors.border }}
				>
					{/* Left side: Save & Exit, auto-follow toggle, hint. All three are document-centric
					    (following the active task, drag-to-copy a document, saving a checklist playbook) and have no
					    meaning in Goal-Driven mode, so they hide there. The container
					    stays mounted to preserve the footer's justify-between layout.
					    Phone: one row for these, one for the buttons, and no drag hint. */}
					<div className="flex items-center gap-4 phone:basis-full phone:justify-between phone:empty:hidden">
						{!goalMode && (
							<>
								<button
									onClick={handleSaveAndExit}
									disabled={documents.length === 0 || savingPlaybook}
									className="flex items-center gap-2 px-3 py-2 rounded border hover:bg-white/5 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									title={
										documents.length === 0
											? 'No documents selected'
											: loadedPlaybook
												? `Save "${loadedPlaybook.name}" and close`
												: 'Save as a dated playbook and close'
									}
								>
									<LogOut className="w-4 h-4" style={{ color: theme.colors.accent }} />
									{savingPlaybook ? 'Saving...' : 'Save & Exit'}
								</button>
								<label className="flex items-center gap-1.5 cursor-pointer">
									<Checkbox
										theme={theme}
										checked={autoFollowEnabled}
										onChange={setAutoFollowEnabled}
										size="sm"
									/>
									<span className="text-xs" style={{ color: theme.colors.textDim }}>
										Follow active task
									</span>
								</label>
								<div
									className="flex items-center gap-2 text-xs"
									style={{ color: theme.colors.textDim }}
									data-shortcut-hint
								>
									<span
										className="px-1.5 py-0.5 rounded border text-2xs font-mono"
										style={{
											borderColor: theme.colors.border,
											backgroundColor: theme.colors.bgActivity,
										}}
									>
										{formatMetaKey()} + Drag
									</span>
									<span>to copy document</span>
								</div>
							</>
						)}
					</div>

					{/* Right side: Buttons */}
					<div className="flex items-center gap-2 phone:basis-full phone:[&>button]:flex-1 phone:[&>button]:justify-center">
						<button
							onClick={handleCloseWithConfirmation}
							className="px-4 py-2 rounded border hover:bg-white/5 transition-colors"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						>
							Cancel
						</button>
						{/* Save persists the Spec-Driven agent prompt for this session.
						    Goal-Driven has no editable prompt to save, so it's hidden there. */}
						{!goalMode && (
							<button
								onClick={handleSave}
								disabled={!hasUnsavedChanges}
								className="flex items-center gap-2 px-4 py-2 rounded border hover:bg-white/5 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
								style={{ borderColor: theme.colors.border, color: theme.colors.success }}
								title={hasUnsavedChanges ? 'Save prompt for this session' : 'No unsaved changes'}
							>
								<Save className="w-4 h-4" />
								Save
							</button>
						)}
						<button
							onClick={handleGo}
							disabled={isGoDisabled}
							className="flex items-center gap-2 px-4 py-2 rounded text-white font-bold disabled:opacity-40 disabled:cursor-not-allowed"
							style={{
								backgroundColor: isGoDisabled ? theme.colors.textDim : theme.colors.accent,
							}}
							title={
								batchCrewDraftPending
									? 'Resolving Crew squad draft...'
									: isPreparingWorktree
										? 'Preparing worktree...'
										: scheduleError
											? scheduleError
											: isScheduled
												? 'Schedule this Auto Run to start at the chosen time'
												: isBatchRunningForSession
													? 'An Auto Run is already active for this agent - stop it before launching another'
													: blocksLaunchWhileBusy
														? 'Agent is thinking - finish or interrupt the current task before launching auto-run'
														: goalMode
															? isGoalEmpty
																? 'Enter a goal to launch a Goal-Driven run'
																: 'Start goal-driven auto-run'
															: isPromptEmpty
																? 'Agent prompt cannot be empty'
																: !hasValidPrompt
																	? 'Agent prompt must reference Markdown tasks (e.g., checkbox syntax "- [ ]")'
																	: documents.length === 0
																		? 'No documents selected'
																		: documents.length === missingDocCount
																			? 'All selected documents are missing'
																			: hasNoTasks
																				? 'No unchecked tasks in documents'
																				: 'Start auto-run'
							}
						>
							{isPreparingWorktree || isScheduling ? (
								<Spinner size={16} />
							) : isScheduled ? (
								<Clock className="w-4 h-4" />
							) : (
								<Play className="w-4 h-4" />
							)}
							{isPreparingWorktree
								? 'Preparing Worktree...'
								: isScheduling
									? 'Scheduling...'
									: isScheduled
										? 'Schedule'
										: 'Go'}
						</button>
					</div>
				</div>
			</Modal>

			{/* Save Playbook Modal */}
			{showSavePlaybookModal && (
				<PlaybookNameModal
					theme={theme}
					onSave={handleSaveAsPlaybook}
					onCancel={() => setShowSavePlaybookModal(false)}
					title="Save as Playbook"
					saveButtonText={savingPlaybook ? 'Saving...' : 'Save'}
				/>
			)}

			{/* Playbook Delete Confirmation Modal */}
			{showDeleteConfirmModal && playbookToDelete && (
				<PlaybookDeleteConfirmModal
					theme={theme}
					playbookName={playbookToDelete.name}
					onConfirm={handleConfirmDeletePlaybook}
					onCancel={handleCancelDeletePlaybook}
				/>
			)}

			{/* Agent Prompt Composer Modal */}
			<AgentPromptComposerModal
				isOpen={promptComposerOpen}
				onClose={() => setPromptComposerOpen(false)}
				theme={theme}
				initialValue={prompt}
				onSubmit={(value) => setPrompt(value)}
			/>

			{/* Auto Run help guide - opened via the (?) in the header. Layered above
			    this modal (z-9999) so it sits on top; closing it (Got it / Escape /
			    backdrop) returns the user to this config modal. */}
			{showHelp && (
				<AutoRunnerHelpModal theme={theme} onClose={() => setShowHelp(false)} zIndex={10000} />
			)}
		</>
	);
}
