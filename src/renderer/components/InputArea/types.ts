import type { ReactNode } from 'react';
import type React from 'react';
import type {
	TabCompletionFilter,
	TabCompletionSuggestion,
} from '../../hooks/input/useTabCompletion';
import type { MentionPickerItem, MentionCategory } from '../../hooks/input/useMentionPicker';
import type { BatchRunState, Shortcut, Session, Theme, ThinkingMode } from '../../types';
import type { CodexDaybreakControl } from '../../../shared/codexCyberAccess';
import type {
	GroomingProgress,
	MergeResult,
	SummarizeProgress,
	SummarizeResult,
} from '../../types/contextMerge';

export interface SlashCommand {
	/** Where the command comes from; Studio's menu groups by it. */
	source?: string;
	command: string;
	description: string;
	terminalOnly?: boolean;
	aiOnly?: boolean;
}

export interface AtMentionSuggestion {
	value: string;
	type: 'file' | 'folder';
	displayText: string;
	fullPath: string;
	source?: 'project' | 'autorun';
}

export interface InputAreaProps {
	/** Studio: why the thread stopped, and what to do about it. */
	failureNotice?: ReactNode;
	/** Studio: opens the review from an empty thread. */
	onReviewChanges?: () => void;
	session: Session;
	theme: Theme;
	setInputValue: (value: string) => void;
	enterToSend: boolean;
	setEnterToSend: (value: boolean) => void;
	stagedImages: string[];
	setStagedImages: React.Dispatch<React.SetStateAction<string[]>>;
	setLightboxImage: (
		image: string | null,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
	commandHistoryOpen: boolean;
	setCommandHistoryOpen: (open: boolean) => void;
	commandHistoryFilter: string;
	setCommandHistoryFilter: (filter: string) => void;
	commandHistorySelectedIndex: number;
	setCommandHistorySelectedIndex: (index: number) => void;
	slashCommandOpen: boolean;
	setSlashCommandOpen: (open: boolean) => void;
	slashCommands: SlashCommand[];
	selectedSlashCommandIndex: number;
	setSelectedSlashCommandIndex: (index: number) => void;
	inputRef: React.RefObject<HTMLTextAreaElement>;
	handleInputKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
	handlePaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
	handleDrop: (e: React.DragEvent<HTMLElement>) => void;
	onUploadFiles?: (files: File[]) => void;
	toggleInputMode: () => void;
	processInput: () => void;
	handleInterrupt: () => void;
	onInputFocus: () => void;
	onInputBlur?: () => void;
	isAutoModeActive?: boolean;
	tabCompletionOpen?: boolean;
	setTabCompletionOpen?: (open: boolean) => void;
	tabCompletionSuggestions?: TabCompletionSuggestion[];
	selectedTabCompletionIndex?: number;
	setSelectedTabCompletionIndex?: (index: number) => void;
	tabCompletionFilter?: TabCompletionFilter;
	setTabCompletionFilter?: (filter: TabCompletionFilter) => void;
	atMentionOpen?: boolean;
	setAtMentionOpen?: (open: boolean) => void;
	atMentionFilter?: string;
	setAtMentionFilter?: (filter: string) => void;
	atMentionStartIndex?: number;
	setAtMentionStartIndex?: (index: number) => void;
	// Unified `@` picker: files + directories + agents + groups in one dropdown
	atMentionItems?: MentionPickerItem[];
	atMentionCounts?: Record<MentionCategory, number>;
	atMentionCategory?: MentionCategory;
	setAtMentionCategory?: (category: MentionCategory) => void;
	selectedAtMentionIndex?: number;
	setSelectedAtMentionIndex?: (index: number) => void;
	namedSessions?: Record<string, string>;
	onSessionClick?: (sessionId: string, tabId?: string) => void;
	autoRunState?: BatchRunState;
	onStopAutoRun?: () => void;
	onOpenQueueBrowser?: () => void;
	tabReadOnlyMode?: boolean;
	onToggleTabReadOnlyMode?: () => void;
	tabSaveToHistory?: boolean;
	onToggleTabSaveToHistory?: () => void;
	onOpenPromptComposer?: () => void;
	shortcuts?: Record<string, Shortcut>;
	showFlashNotification?: (message: string) => void;
	tabShowThinking?: ThinkingMode;
	onToggleTabShowThinking?: () => void;
	supportsThinking?: boolean;
	contextUsage?: number;
	contextWarningsEnabled?: boolean;
	contextWarningYellowThreshold?: number;
	contextWarningRedThreshold?: number;
	onSummarizeAndContinue?: () => void;
	summarizeProgress?: SummarizeProgress | null;
	summarizeResult?: SummarizeResult | null;
	summarizeStartTime?: number;
	isSummarizing?: boolean;
	onCancelSummarize?: () => void;
	mergeProgress?: GroomingProgress | null;
	mergeResult?: MergeResult | null;
	mergeStartTime?: number;
	isMerging?: boolean;
	mergeSourceName?: string;
	mergeTargetName?: string;
	onCancelMerge?: () => void;
	onExitWizard?: () => void;
	/** Stop the wizard turn currently running on this tab (Escape / Stop button) */
	onStopWizardTurn?: (tabId?: string) => void;
	wizardShowThinking?: boolean;
	onToggleWizardShowThinking?: () => void;
	currentModel?: string;
	currentEffort?: string;
	/** What the CLI's own settings file picks when nothing here does, where Maestro reads it. */
	cliDefaultModel?: string;
	cliDefaultEffort?: string;
	availableModels?: string[];
	/** Codex: the tab's Daybreak switch and per-model support, or null to draw neither. */
	daybreak?: CodexDaybreakControl | null;
	onDaybreakChange?: (on: boolean) => void;
	availableEfforts?: string[];
	loadingModelOptions?: boolean;
	onModelChange?: (model: string) => void;
	onEffortChange?: (effort: string) => void;
	/** Re-run model discovery past the cache; omit to hide the dropdown's Refresh. */
	onRefreshModels?: () => void;
	refreshingModels?: boolean;
}
