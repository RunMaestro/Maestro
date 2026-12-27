import React, { memo, useCallback, useRef, useState, type ReactNode } from 'react';
import {
	ArrowUp,
	Brain,
	ChevronDown,
	Eye,
	History,
	ImageIcon,
	Keyboard,
	Mic,
	MoreHorizontal,
	PenLine,
	Pin,
	SlidersHorizontal,
	Terminal,
	Upload,
	X,
} from 'lucide-react';
import type { Session, Shortcut, Theme, ThinkingMode } from '../../../types';
import { formatEnterToSend, formatEnterToSendTooltip } from '../../../utils/shortcutFormatter';
import { formatModelDisplayName } from '../../../utils/modelFamily';
import { selectRunningWorkCount, useOmpWorkbenchStore } from '../../../stores/ompWorkbenchStore';
import {
	getAgentDisplayName,
	getPermissionModeLabel,
	getPermissionModeTooltip,
} from '../../../../shared/agentMetadata';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { shortcutSuffix } from '../../ui/ShortcutHint';
import { DictationButton } from '../../ui/DictationButton';
import type { DictationTarget } from '../../../utils/dictationTargets';
import { SkeletonBox } from '../../ui/SkeletonBox';
import { isCoarsePointer } from '../../../utils/touch';
import { useOptionalContentFits, useViewportBreakpoint } from '../../../hooks/ui';
import { TAB_VOICE_ACTIVE_LABEL, TAB_VOICE_LABEL } from '../../../hooks/voice/useComposerVoice';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { nextPermissionMode } from '../../../utils/tabHelpers';
import { ImageAttachInput, type ComposerCapabilities } from '../../ChatComposer';
import {
	ComposerOptionsSheet,
	type ComposerOptionsSectionKey,
	type PermissionMode,
} from './ComposerOptionsSheet';
import { ModelEffortPills } from './ModelEffortPills';
import type { ModelSourceMenuBinding } from '../../shared/ModelSourceDetails';
import { ProviderPickerPill } from './ProviderPickerPill';
import { useSessionProviderOptions } from './useSessionProviderOptions';
import { StudioComposerMenu } from './StudioComposerMenu';
import { StudioWorkspaceChips } from './StudioWorkspaceChips';
import { OmpStudioComposerChips } from '../../OmpWorkbench/OmpStudioComposerChips';
import { isWebDesktop } from '../../../utils/runtimeContext';
import type { CodexDaybreakControl } from '../../../../shared/codexCyberAccess';

/**
 * The composer toolbar. It knows nothing about agents, tabs or rooms: which
 * optional controls it offers comes from `capabilities`, the values it shows
 * come in as props, and every change goes back out through a callback, so the
 * AI composer and the Group Chat composer can both render it.
 */
export interface ToolbarControlsProps {
	theme: Theme;
	/** Which optional controls this surface offers (see ComposerCapabilities). */
	capabilities: ComposerCapabilities;
	isTerminalMode: boolean;
	/** The shell's working directory, shown in place of the controls in terminal mode. */
	terminalCwd?: string;
	/** Provider id, so the permission pill reads as the agent's own word for it. */
	agentId?: string;
	/** The active AI session, for Studio's workspace chip. Group chat omits it. */
	session?: Session;
	onUploadFiles?: (files: File[]) => void;
	/**
	 * Surface-specific controls, drawn after the toggle pills and just before
	 * the Enter-to-send toggle. Not drawn on a phone; see `sheetExtras`.
	 */
	toolbarExtras?: ReactNode;
	/**
	 * Surface-specific rows for the phone options sheet, built with the
	 * PhoneSheetRows primitives. The phone counterpart of `toolbarExtras`.
	 */
	sheetExtras?: ReactNode;
	/** Element id for the hidden image input, a stable hook for tests. Defaults to the AI composer's. */
	imageInputId?: string;
	/** Names this surface in image read-error reports. Defaults to the AI composer's. */
	imageReportComponent?: string;
	/** Refuses a picked image before it is read (see ImageAttachInput). */
	checkImageFile?: (file: File) => string | null;
	/** Phone Send title and accessible name. Defaults to Send message / Run command. */
	sendTitle?: string;
	/** Phone Send drawn muted and refusing clicks. */
	sendDisabled?: boolean;
	/** Phone Send tint; `warning` marks a send that will queue. */
	sendTone?: 'accent' | 'warning';

	// The per-tab agent settings below are read only when the matching
	// capability is on (permission, thinking, saveToHistory, modelEffort), so a
	// surface that turns those off need not supply them.

	/** Whether `standard` mode is functional for this agent (has a working relay). */
	hasStandardCapability?: boolean;
	/** The permission mode in effect, shown by the pill and the phone sheet. */
	permissionMode?: PermissionMode;
	/** Set a permission mode (the pill steps to the next one; the sheet names one). */
	onPermissionModeChange?: (mode: PermissionMode) => void;
	/** Set a thinking mode by name (the phone sheet). */
	onThinkingModeChange?: (mode: ThinkingMode) => void;
	enterToSend: boolean;
	setEnterToSend: (value: boolean) => void;
	setStagedImages: React.Dispatch<React.SetStateAction<string[]>>;
	/** Whether the browser supports the Web Speech API (from useVoiceInput). */
	voiceSupported?: boolean;
	/** Whether voice dictation is currently listening. */
	isVoiceListening?: boolean;
	/** Toggle voice dictation on/off. Stable identity (see InputArea). */
	onToggleVoiceInput?: () => void;
	/**
	 * A Cappella owns the composer's microphone, so this row must not draw the
	 * Web Speech one. The A Cappella button lives under Send in the send column,
	 * where it is visible on every pointer type; on a phone, where that column is
	 * gone, this row draws it instead. Without this flag a touch device with the
	 * Encore Feature on would show two microphones wired to the same toggle.
	 */
	voiceHandledElsewhere?: boolean;
	/**
	 * Where a dictated transcript lands in this composer. Dictation is not a
	 * voice session: it types into the draft and nothing is sent or routed. The
	 * button draws itself only when the `dictation` Local Models task is on.
	 */
	dictationTarget?: DictationTarget;
	onOpenPromptComposer?: () => void;
	shortcuts?: Record<string, Shortcut>;
	showFlashNotification?: (message: string) => void;
	tabSaveToHistory?: boolean;
	onToggleTabSaveToHistory?: () => void;
	tabShowThinking?: ThinkingMode;
	onToggleTabShowThinking?: () => void;
	currentModel?: string;
	/** Where the model runs when the agent has a model source: the model pill shows it instead. */
	runOn?: string;
	/** The tab's model source, when the model menu may list and pick source models. */
	modelSources?: ModelSourceMenuBinding;
	/** Tooltip for the Auto model choice, when `availableModels` offers it. */
	autoModelTitle?: string;
	currentEffort?: string;
	lastReportedModel?: string;
	availableModels?: string[];
	daybreak?: CodexDaybreakControl | null;
	onDaybreakChange?: (on: boolean) => void;
	availableEfforts?: string[];
	loadingModelOptions?: boolean;
	onModelChange?: (model: string) => void;
	onEffortChange?: (effort: string) => void;
	onRefreshModels?: () => void;
	refreshingModels?: boolean;
	modelMenuOpen?: boolean;
	setModelMenuOpen?: React.Dispatch<React.SetStateAction<boolean>>;
	modelMenuRef?: React.RefObject<HTMLDivElement>;
	effortMenuOpen?: boolean;
	setEffortMenuOpen?: React.Dispatch<React.SetStateAction<boolean>>;
	effortMenuRef?: React.RefObject<HTMLDivElement>;
	/**
	 * Send the composer's contents. Only used on a phone, where the send button
	 * moves into this row (see the phone branch below); the desktop keeps it in
	 * the column beside the composer.
	 */
	processInput?: () => void;
}

// Stable stand-ins for the per-tab settings a surface without them omits.
const NO_OPTIONS: string[] = [];
const UNUSED_MENU_REF: React.RefObject<HTMLDivElement> = { current: null };
function noop(): void {}

export const ToolbarControls = memo(function ToolbarControls({
	theme,
	capabilities,
	isTerminalMode,
	terminalCwd,
	agentId,
	session,
	onUploadFiles,
	hasStandardCapability = false,
	permissionMode: rawPermissionMode = 'full',
	onPermissionModeChange = noop,
	onThinkingModeChange = noop,
	toolbarExtras,
	sheetExtras,
	imageInputId = 'image-file-input',
	imageReportComponent = 'InputArea.ToolbarControls',
	checkImageFile,
	sendTitle,
	sendDisabled = false,
	sendTone = 'accent',
	enterToSend,
	setEnterToSend,
	setStagedImages,
	voiceSupported,
	isVoiceListening,
	onToggleVoiceInput,
	voiceHandledElsewhere = false,
	dictationTarget,
	onOpenPromptComposer,
	shortcuts,
	showFlashNotification,
	tabSaveToHistory = false,
	onToggleTabSaveToHistory,
	tabShowThinking = 'off',
	onToggleTabShowThinking,
	currentModel,
	runOn,
	modelSources,
	autoModelTitle,
	currentEffort,
	lastReportedModel,
	availableModels = NO_OPTIONS,
	daybreak,
	onDaybreakChange,
	availableEfforts = NO_OPTIONS,
	loadingModelOptions,
	onModelChange,
	onEffortChange,
	onRefreshModels,
	refreshingModels,
	modelMenuOpen = false,
	setModelMenuOpen = noop,
	modelMenuRef = UNUSED_MENU_REF,
	effortMenuOpen = false,
	setEffortMenuOpen = noop,
	effortMenuRef = UNUSED_MENU_REF,
	processInput,
}: ToolbarControlsProps) {
	const { isNarrow: isNarrowViewport } = useViewportBreakpoint();
	const phone = usePhoneLayout();
	const [toolbarExpanded, setToolbarExpanded] = useState(false);
	const [optionsSheetOpen, setOptionsSheetOpen] = useState(false);
	const [optionsSheetSection, setOptionsSheetSection] = useState<ComposerOptionsSectionKey | null>(
		null
	);
	const openOptionsSheet = useCallback((section: ComposerOptionsSectionKey | null = null) => {
		setOptionsSheetSection(section);
		setOptionsSheetOpen(true);
	}, []);
	// On a phone every toggle moves into the options sheet, so the inline group
	// never renders there however the "..." was last left. In Studio on `sm`
	// (640-767px), secondary toggles already live in StudioComposerMenu ("+"), so
	// keep the permission mode pill visible without an orphan "..." toggle.
	const studio = useSettingsStore(selectStudioEnabled);
	const runningCount = useOmpWorkbenchStore((s) =>
		phone && studio ? selectRunningWorkCount(s) : 0
	);
	const showToggleGroup = !phone && (studio || !isNarrowViewport || toolbarExpanded);
	const fileUploadControl =
		capabilities.upload && isWebDesktop() && onUploadFiles ? (
			<label
				className="flex items-center justify-center p-1 rounded hover:bg-white/10 cursor-pointer"
				title="Upload local files to the host"
				aria-label="Upload local files to the host"
			>
				<Upload className="w-5 h-5" />
				<input
					type="file"
					multiple
					className="hidden"
					aria-label="Choose local files to upload to the host"
					onChange={(event) => {
						const files = Array.from(event.target.files ?? []);
						event.target.value = '';
						if (files.length > 0) onUploadFiles(files);
					}}
				/>
			</label>
		) : null;

	// Voice dictation is a primary touch affordance, so it stays in the always-
	// visible left action group (next to attach-image) rather than the collapsing
	// toggle group - burying it behind the "..." overflow on the exact phones it
	// targets would defeat the point. Shown only when the Web Speech API is
	// supported AND the primary pointer is coarse (touch), so mouse/keyboard
	// desktop users never see it.
	const showVoiceButton =
		capabilities.voice &&
		!!voiceSupported &&
		!!onToggleVoiceInput &&
		!voiceHandledElsewhere &&
		isCoarsePointer();

	// A Cappella owns the microphone through the send column, and that whole
	// column is dropped on a phone (see the phone branch below), so this row is
	// the only place left to draw one there. Web Speech support is beside the
	// point for it: the voice session runs in the main process, not in the
	// browser's recognizer. Without this the one layout with no keyboard is also
	// the one layout with no microphone.
	const showACappellaVoiceButton =
		phone && capabilities.voice && !!onToggleVoiceInput && voiceHandledElsewhere;
	const phoneVoiceTitle = showACappellaVoiceButton
		? isVoiceListening
			? TAB_VOICE_ACTIVE_LABEL
			: TAB_VOICE_LABEL
		: isVoiceListening
			? 'Stop voice input'
			: 'Voice input';
	const phoneVoiceLabel =
		showACappellaVoiceButton || isVoiceListening ? phoneVoiceTitle : 'Start voice input';

	// Hide `standard` for agents without a working relay: if a stale tab is
	// somehow in `standard`, display it as `full` so we never surface a
	// non-functional mode.
	const currentPermissionMode: 'full' | 'standard' | 'readonly' =
		rawPermissionMode === 'standard' && !hasStandardCapability ? 'full' : rawPermissionMode;

	// The toggle pills drop their labels to icons when the row is too narrow for
	// them, instead of wrapping or painting over the model and effort pills.
	// `toggleCount` reserves the icon row so the group never clips an action.
	const toggleGroupRef = useRef<HTMLDivElement>(null);
	const showSaveToHistoryToggle = capabilities.saveToHistory && !!onToggleTabSaveToHistory;
	const showPermissionToggle = capabilities.permission;
	const showThinkingToggle = capabilities.thinking && !!onToggleTabShowThinking;
	const toggleCount =
		Number(showSaveToHistoryToggle) + Number(showPermissionToggle) + Number(showThinkingToggle);
	const toggleLabelsFit = useOptionalContentFits(toggleGroupRef, {
		contentKey: `${showToggleGroup}:${showSaveToHistoryToggle}:${showPermissionToggle}:${showThinkingToggle}:${agentId}:${currentPermissionMode}:${tabShowThinking}`,
	});
	const togglePillClass = `inline-flex h-7 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap text-2xs rounded-full cursor-pointer transition-all ${toggleLabelsFit ? 'px-2' : 'w-7'}`;

	// Advertise the full-screen model/effort switcher from inside the dropdowns
	// the user already opened, which is where they are thinking about the
	// setting. Read from the shortcut map rather than hardcoding the chord: the
	// binding is rebindable, its display differs per platform, and on a build
	// that has no such shortcut this resolves to undefined so no hint renders
	// instead of pointing at a key combo that does nothing.
	// Handed to ModelEffortPills as raw keys rather than a formatted string:
	// a shortcut the user has cleared is present in the map with an EMPTY key
	// list, not absent from it - the store rebuilds the map from the bundled
	// defaults on every load, so the entry always exists here. ShortcutHint and
	// shortcutSuffix both render nothing for an empty list, which is what keeps
	// a cleared binding from drawing a bare "Try: ".
	const modelEffortKeys = shortcuts?.openModelEffort?.keys;

	// The three tab-scoped toggles below are all bindable chords. Read them live
	// from the tab shortcut map rather than spelling the default combo into the
	// tooltip: a user who rebinds one should see their own chord, not ours.
	const tabShortcuts = useSettingsStore((s) => s.tabShortcuts);
	const showProviderPicker =
		studio && !isTerminalMode && !!session && session.toolType !== 'terminal';
	const phoneProviderOptions = useSessionProviderOptions(session, phone && showProviderPicker);

	// One hidden file input, rendered by whichever row (phone or desktop) is on
	// screen. The attach buttons reach it through this ref rather than an element
	// id, so the input stays unique however many buttons point at it.
	const imageInputRef = useRef<HTMLInputElement>(null);
	const openImagePicker = useCallback(() => imageInputRef.current?.click(), []);
	const imageFileInput = (
		<ImageAttachInput
			ref={imageInputRef}
			id={imageInputId}
			setStagedImages={setStagedImages}
			showFlashNotification={showFlashNotification}
			reportComponent={imageReportComponent}
			checkFile={checkImageFile}
		/>
	);

	// The phone sheet mounts only when it has something to show: a section, judged
	// by the same flags its sections read, or the surface's own rows.
	const sheetHasContent =
		showProviderPicker ||
		capabilities.saveToHistory ||
		capabilities.permission ||
		capabilities.thinking ||
		capabilities.modelEffort ||
		!!sheetExtras;
	// The "..." is drawn only when the sheet has something to show, in every mode.
	const showOptionsButton = sheetHasContent;
	const phoneSendTitle = sendTitle ?? (isTerminalMode ? 'Run command' : 'Send message');

	// Phone: the row holds only what a thumb reaches for mid-sentence - attach an
	// image, send, and the "..." that opens every other setting as a half-screen
	// sheet. The prompt composer and the notification bell are dropped outright
	// (both open surfaces of their own, neither belongs on a 390px composer),
	// the model and effort pills move into the sheet, and the send button moves
	// here from the column beside the composer so the three controls sit on one
	// reachable line.
	if (phone) {
		const activeToolType = session?.toolType ?? agentId;
		const providerLabel = activeToolType ? getAgentDisplayName(activeToolType) : null;
		const canPickModel = capabilities.modelEffort && !!onModelChange && availableModels.length > 0;
		const explicitModelRaw = currentModel || lastReportedModel || null;
		const explicitModelLabel = explicitModelRaw ? formatModelDisplayName(explicitModelRaw) : null;
		const modelLabel = showProviderPicker
			? canPickModel && explicitModelLabel && explicitModelLabel !== providerLabel
				? explicitModelLabel
				: null
			: explicitModelLabel || providerLabel;
		const permissionLabel = capabilities.permission
			? getPermissionModeLabel(currentPermissionMode, agentId)
			: null;
		const thinkingActive = capabilities.thinking && tabShowThinking && tabShowThinking !== 'off';
		const showStudioStatusRow =
			studio &&
			!isTerminalMode &&
			(showProviderPicker || Boolean(modelLabel) || Boolean(permissionLabel) || thinkingActive);

		return (
			<>
				{showStudioStatusRow && (
					<div
						data-studio-mobile-status-row
						className="flex items-center gap-1.5 px-3 pt-0.5 pb-1 overflow-x-auto scrollbar-none"
					>
						{showProviderPicker && providerLabel && (
							<button
								type="button"
								onClick={() => openOptionsSheet('cli')}
								data-testid="studio-mobile-provider-pill"
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium shrink-0 max-w-[160px] truncate transition-colors active:bg-white/10"
								style={{
									backgroundColor: `${theme.colors.accent}18`,
									color: theme.colors.textMain,
								}}
								title={phoneProviderOptions.switchBlocker ?? `CLI: ${providerLabel}`}
							>
								<Terminal
									className="w-3 h-3 shrink-0"
									style={{ color: theme.colors.accent }}
									aria-hidden="true"
								/>
								<span className="truncate">{providerLabel}</span>
								<ChevronDown className="w-3 h-3 opacity-65 shrink-0" aria-hidden="true" />
							</button>
						)}
						{modelLabel && (
							<button
								type="button"
								onClick={() => showOptionsButton && openOptionsSheet('model')}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium shrink-0 max-w-[140px] truncate transition-colors active:bg-white/10"
								style={{
									backgroundColor: `${theme.colors.textMain}0A`,
									color: theme.colors.textDim,
								}}
								title={modelLabel}
							>
								<span className="truncate">{modelLabel}</span>
								<ChevronDown className="w-3 h-3 opacity-65 shrink-0" aria-hidden="true" />
							</button>
						)}
						{permissionLabel && (
							<button
								type="button"
								onClick={() => showOptionsButton && openOptionsSheet('access')}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium shrink-0 transition-colors active:opacity-80"
								style={{
									backgroundColor:
										currentPermissionMode === 'readonly'
											? `${theme.colors.accent}1A`
											: currentPermissionMode === 'full'
												? `${theme.colors.warning}1A`
												: `${theme.colors.textMain}0A`,
									color:
										currentPermissionMode === 'readonly'
											? theme.colors.accent
											: currentPermissionMode === 'full'
												? theme.colors.warning
												: theme.colors.textDim,
								}}
								title={getPermissionModeTooltip(currentPermissionMode, agentId)}
							>
								<span>{permissionLabel}</span>
							</button>
						)}
						{thinkingActive && (
							<button
								type="button"
								onClick={() => showOptionsButton && openOptionsSheet('thinking')}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium shrink-0 transition-colors active:opacity-80"
								style={{
									backgroundColor: `${theme.colors.accent}16`,
									color: theme.colors.accent,
								}}
								title="Thinking enabled"
							>
								<Brain className="w-3 h-3 shrink-0" />
								<span>Thinking</span>
							</button>
						)}
					</div>
				)}
				<div className="flex min-w-0 items-center gap-1 px-2 pb-2 pt-1">
					{studio && !isTerminalMode && (
						<button
							type="button"
							onClick={() => useOmpWorkbenchStore.getState().setMobileToolsSheetOpen(true)}
							className="relative flex h-9 w-9 items-center justify-center rounded active:bg-white/10"
							title="Studio tools"
							aria-label="Studio tools"
							data-testid="studio-mobile-tools-expanded-trigger"
						>
							<SlidersHorizontal className="w-4 h-4" />
							{runningCount > 0 && (
								<span data-studio-work-count={runningCount}>{runningCount}</span>
							)}
						</button>
					)}
					{isTerminalMode && (
						<div
							className="text-xs font-mono opacity-60 px-2 truncate min-w-0 flex-1"
							style={{ color: theme.colors.textDim }}
						>
							{terminalCwd}
						</div>
					)}
					{capabilities.imageAttach && (
						<button
							onClick={openImagePicker}
							className="flex h-9 w-9 items-center justify-center rounded opacity-70"
							title={isWebDesktop() ? 'Upload Image to Host' : 'Attach Image'}
							aria-label={isWebDesktop() ? 'Upload Image to Host' : 'Attach Image'}
						>
							<ImageIcon className="w-5 h-5" />
						</button>
					)}
					{fileUploadControl}
					{(showVoiceButton || showACappellaVoiceButton) && (
						<button
							type="button"
							onClick={onToggleVoiceInput}
							className={`flex h-9 w-9 items-center justify-center rounded transition-colors ${
								isVoiceListening ? 'animate-pulse' : 'opacity-70'
							}`}
							style={
								isVoiceListening
									? { color: theme.colors.accent, backgroundColor: `${theme.colors.accent}20` }
									: undefined
							}
							title={phoneVoiceTitle}
							aria-label={phoneVoiceLabel}
							aria-pressed={!!isVoiceListening}
						>
							<Mic className="w-5 h-5" />
						</button>
					)}
					{imageFileInput}
					{studio ? (
						<div className="ml-auto flex items-center gap-1.5">
							{showOptionsButton && (
								<button
									type="button"
									onClick={() => openOptionsSheet(null)}
									className="flex h-9 w-9 items-center justify-center rounded-full transition-colors active:bg-white/10 opacity-75"
									style={{ color: theme.colors.textDim }}
									title="More options"
									aria-label="More options"
									aria-haspopup="dialog"
									aria-expanded={optionsSheetOpen}
									data-testid="composer-options-button"
								>
									<MoreHorizontal className="w-5 h-5" />
								</button>
							)}
							{processInput && (
								<button
									type="button"
									onClick={() => processInput()}
									disabled={sendDisabled}
									data-studio-mobile-send
									className="flex h-9 w-9 items-center justify-center rounded-full transition-all"
									style={{
										backgroundColor: sendDisabled
											? `${theme.colors.textMain}14`
											: sendTone === 'warning'
												? theme.colors.warning
												: theme.colors.accent,
										color: sendDisabled ? theme.colors.textDim : theme.colors.accentForeground,
									}}
									title={phoneSendTitle}
									aria-label={phoneSendTitle}
								>
									<ArrowUp className="w-4 h-4" />
								</button>
							)}
						</div>
					) : (
						<>
							{/* Send sits in the MIDDLE, between the left actions and the "...", so
							    it is the one control at the centre of the thumb's arc. */}
							{processInput && (
								<button
									type="button"
									onClick={() => processInput()}
									disabled={sendDisabled}
									className="mx-auto flex h-9 w-14 items-center justify-center rounded-lg shadow-sm transition-all"
									style={{
										backgroundColor: sendDisabled
											? theme.colors.border
											: sendTone === 'warning'
												? theme.colors.warning
												: theme.colors.accent,
										color: sendDisabled ? theme.colors.textDim : theme.colors.accentForeground,
									}}
									title={phoneSendTitle}
									aria-label={phoneSendTitle}
								>
									<ArrowUp className="w-5 h-5" />
								</button>
							)}
							{showOptionsButton && (
								<button
									type="button"
									onClick={() => openOptionsSheet(null)}
									className="flex h-9 w-9 items-center justify-center rounded-full transition-all opacity-70"
									style={{
										color: theme.colors.textDim,
										border: `1px solid ${theme.colors.border}`,
									}}
									title="More options"
									aria-label="More options"
									aria-haspopup="dialog"
									aria-expanded={optionsSheetOpen}
									data-testid="composer-options-button"
								>
									<MoreHorizontal className="w-5 h-5" />
								</button>
							)}
						</>
					)}
				</div>
				{sheetHasContent && (
					<ComposerOptionsSheet
						key={agentId}
						open={optionsSheetOpen}
						onClose={() => setOptionsSheetOpen(false)}
						theme={theme}
						initialSection={optionsSheetSection}
						provider={
							showProviderPicker && session
								? {
										current: session.toolType,
										choices: phoneProviderOptions.providerChoices,
										parkedIds: phoneProviderOptions.parkedProviderIds,
										blocker: phoneProviderOptions.switchBlocker,
										hasPriorTurns: phoneProviderOptions.hasPriorTurns,
										onSelect: phoneProviderOptions.selectProvider,
									}
								: undefined
						}
						agentId={agentId}
						tabSaveToHistory={tabSaveToHistory}
						onToggleTabSaveToHistory={
							capabilities.saveToHistory ? onToggleTabSaveToHistory : undefined
						}
						hasReadOnlyCapability={capabilities.permission}
						hasStandardCapability={hasStandardCapability}
						permissionMode={currentPermissionMode}
						onPermissionModeChange={onPermissionModeChange}
						supportsThinking={capabilities.thinking}
						tabShowThinking={tabShowThinking}
						onThinkingModeChange={onToggleTabShowThinking ? onThinkingModeChange : undefined}
						currentModel={currentModel}
						runOn={runOn}
						modelSources={capabilities.modelEffort ? modelSources : undefined}
						availableModels={availableModels}
						autoModelTitle={autoModelTitle}
						daybreak={daybreak}
						onDaybreakChange={onDaybreakChange}
						onModelChange={capabilities.modelEffort ? onModelChange : undefined}
						currentEffort={currentEffort}
						availableEfforts={availableEfforts}
						onEffortChange={capabilities.modelEffort ? onEffortChange : undefined}
						extraRows={sheetExtras}
					/>
				)}
			</>
		);
	}

	// mt-auto pins the row to the bottom of the composer box. The A Cappella
	// microphone makes the Send column taller than the textarea, and the box
	// stretches to match it - without this the pills float in the middle with
	// dead space under them.
	return (
		<div className="mt-auto flex min-w-0 flex-wrap items-center gap-1 px-2 pb-2 pt-1">
			{/* The pills must not shrink below their labels: with `min-w-0` here they
			    overflowed under the toggle group, which painted "default" through
			    "History" on a narrow main panel. The toggle group beside it takes
			    what is left and drops its labels to icons instead. Terminal mode
			    keeps `min-w-0 flex-1` so a long cwd truncates. */}
			<div
				className={`flex gap-1 items-center ${isTerminalMode ? 'min-w-0 flex-1' : 'shrink-0'}`}
				data-testid="toolbar-primary-group"
			>
				{isTerminalMode && (
					<div
						className="text-xs font-mono opacity-60 px-2 truncate"
						style={{ color: theme.colors.textDim }}
					>
						{terminalCwd}
					</div>
				)}
				{/* Studio gathers the secondary actions into one "+" menu and hides the
				    individual buttons below (studio.css keys off data-composer-tool and
				    data-composer-toggle); classic shows them inline. */}
				{studio && !isTerminalMode && (
					<StudioComposerMenu
						theme={theme}
						onAttachImage={capabilities.imageAttach ? openImagePicker : undefined}
						onOpenPromptComposer={onOpenPromptComposer}
						saveToHistory={tabSaveToHistory}
						onToggleSaveToHistory={onToggleTabSaveToHistory}
						showThinking={tabShowThinking}
						onToggleShowThinking={capabilities.thinking ? onToggleTabShowThinking : undefined}
						enterToSend={enterToSend}
						onToggleEnterToSend={() => setEnterToSend(!enterToSend)}
						shortcuts={{ ...shortcuts, ...tabShortcuts }}
					/>
				)}
				{studio && !isTerminalMode && session && (
					<StudioWorkspaceChips theme={theme} session={session} />
				)}
				{onOpenPromptComposer && (
					<button
						onClick={onOpenPromptComposer}
						data-composer-tool="prompt-composer"
						className="p-1 hover:bg-white/10 rounded opacity-50 hover:opacity-100"
						title={`Open Prompt Composer${shortcutSuffix(shortcuts?.openPromptComposer?.keys)}`}
					>
						<PenLine className="w-4 h-4" />
					</button>
				)}
				{capabilities.imageAttach && (
					<button
						onClick={openImagePicker}
						data-composer-tool="attach-image"
						className="p-1 hover:bg-white/10 rounded opacity-50 hover:opacity-100"
						title={isWebDesktop() ? 'Upload Image to Host' : 'Attach Image'}
					>
						<ImageIcon className="w-4 h-4" />
					</button>
				)}
				{fileUploadControl}
				{showVoiceButton && (
					<button
						type="button"
						onClick={onToggleVoiceInput}
						className={`p-1 rounded transition-colors ${
							isVoiceListening ? 'animate-pulse' : 'hover:bg-white/10 opacity-50 hover:opacity-100'
						}`}
						style={
							isVoiceListening
								? { color: theme.colors.accent, backgroundColor: `${theme.colors.accent}20` }
								: undefined
						}
						title={isVoiceListening ? 'Stop voice input' : 'Voice input'}
						aria-label={isVoiceListening ? 'Stop voice input' : 'Start voice input'}
						aria-pressed={!!isVoiceListening}
					>
						<Mic className="w-4 h-4" />
					</button>
				)}
				{dictationTarget && (
					<DictationButton
						theme={theme}
						target={dictationTarget}
						testId="composer-dictation-button"
					/>
				)}
				{imageFileInput}
				<div data-composer-pickers className="contents">
					{showProviderPicker && (
						<ProviderPickerPill
							theme={theme}
							session={session}
							isTerminalMode={isTerminalMode}
							onMenuOpen={() => {
								setModelMenuOpen(false);
								setEffortMenuOpen(false);
							}}
						/>
					)}
					{loadingModelOptions && capabilities.modelEffort && (
						<div data-picker-loading role="status" aria-label="Loading model and effort">
							<SkeletonBox theme={theme} className="h-4 flex-[5]" />
							<SkeletonBox theme={theme} className="h-4 flex-[3]" />
						</div>
					)}
					<ModelEffortPills
						key={agentId}
						isVisible={capabilities.modelEffort}
						theme={theme}
						shortcutKeys={modelEffortKeys}
						currentModel={currentModel}
						runOn={runOn}
						modelSources={modelSources}
						currentEffort={currentEffort}
						provider={session?.toolType ?? agentId}
						providerShownBeside={showProviderPicker}
						lastReportedModel={lastReportedModel}
						availableModels={availableModels}
						daybreak={daybreak}
						onDaybreakChange={onDaybreakChange}
						availableEfforts={availableEfforts}
						autoModelTitle={autoModelTitle}
						onModelChange={onModelChange}
						onEffortChange={onEffortChange}
						onRefreshModels={onRefreshModels}
						refreshingModels={refreshingModels}
						modelMenuOpen={modelMenuOpen}
						setModelMenuOpen={setModelMenuOpen}
						modelMenuRef={modelMenuRef}
						effortMenuOpen={effortMenuOpen}
						setEffortMenuOpen={setEffortMenuOpen}
						effortMenuRef={effortMenuRef}
					/>
				</div>
				{studio && !isTerminalMode && session && (
					<OmpStudioComposerChips theme={theme} session={session} />
				)}
			</div>

			{isNarrowViewport && !studio && (
				<button
					type="button"
					onClick={() => setToolbarExpanded((v) => !v)}
					className="ml-auto flex h-7 w-7 items-center justify-center rounded-full transition-all opacity-60 hover:opacity-100"
					style={{
						color: theme.colors.textDim,
						border: `1px solid ${theme.colors.border}`,
					}}
					title={toolbarExpanded ? 'Hide options' : 'Show options'}
					aria-label={toolbarExpanded ? 'Hide toolbar options' : 'Show toolbar options'}
				>
					{toolbarExpanded ? (
						<X className="w-3.5 h-3.5" />
					) : (
						<MoreHorizontal className="w-3.5 h-3.5" />
					)}
				</button>
			)}

			<div
				ref={toggleGroupRef}
				className={`ml-auto min-w-0 flex-1 overflow-hidden ${showToggleGroup ? '' : 'hidden'}`}
				// Reserve the icon row so wrapping never clips an action. The rest
				// of the available space decides whether the full labels fit.
				style={{ minWidth: `${toggleCount * 1.75 + Math.max(0, toggleCount - 1) * 0.25}rem` }}
				data-tour="toolbar-toggles"
				data-testid="toolbar-toggle-group"
			>
				<div className="ml-auto flex w-max items-center gap-1">
					{showSaveToHistoryToggle && (
						<button
							onClick={onToggleTabSaveToHistory}
							data-composer-toggle="history"
							aria-label={`Save to History: ${tabSaveToHistory ? 'on' : 'off'}`}
							aria-pressed={tabSaveToHistory}
							className={`${togglePillClass} ${tabSaveToHistory ? '' : 'opacity-40 hover:opacity-70'}`}
							style={{
								backgroundColor: tabSaveToHistory ? `${theme.colors.accent}25` : 'transparent',
								color: tabSaveToHistory ? theme.colors.accent : theme.colors.textDim,
								border: tabSaveToHistory
									? `1px solid ${theme.colors.accent}50`
									: '1px solid transparent',
							}}
							title={`Save to History${shortcutSuffix(tabShortcuts.toggleSaveToHistory?.keys)} - Synopsis added after each completion`}
						>
							<History className="w-3.5 h-3.5" />
							{toggleLabelsFit && <span>History</span>}
						</button>
					)}
					{showPermissionToggle && (
						<button
							onClick={() =>
								onPermissionModeChange(
									nextPermissionMode(currentPermissionMode, hasStandardCapability)
								)
							}
							data-permission-mode={currentPermissionMode}
							aria-label={getPermissionModeLabel(currentPermissionMode, agentId)}
							className={`${togglePillClass} ${
								currentPermissionMode === 'standard' ? 'opacity-40 hover:opacity-70' : ''
							}`}
							style={{
								backgroundColor:
									currentPermissionMode === 'readonly'
										? `${theme.colors.warning}25`
										: currentPermissionMode === 'full'
											? `${theme.colors.accent}25`
											: 'transparent',
								color:
									currentPermissionMode === 'readonly'
										? theme.colors.warning
										: currentPermissionMode === 'full'
											? theme.colors.accent
											: theme.colors.textDim,
								border:
									currentPermissionMode === 'readonly'
										? `1px solid ${theme.colors.warning}50`
										: currentPermissionMode === 'full'
											? `1px solid ${theme.colors.accent}50`
											: '1px solid transparent',
							}}
							title={`${getPermissionModeTooltip(
								currentPermissionMode,
								agentId
							)}${shortcutSuffix(tabShortcuts.toggleReadOnlyMode?.keys)}`}
						>
							<Eye className="w-3.5 h-3.5" />
							{toggleLabelsFit && (
								<span>{getPermissionModeLabel(currentPermissionMode, agentId)}</span>
							)}
						</button>
					)}
					{showThinkingToggle && (
						<button
							onClick={onToggleTabShowThinking}
							data-composer-toggle="thinking"
							aria-label={`Thinking: ${tabShowThinking === 'on' ? 'temporary' : tabShowThinking}`}
							data-thinking-active={tabShowThinking !== 'off' ? 'true' : undefined}
							data-thinking-mode={tabShowThinking}
							aria-pressed={tabShowThinking !== 'off'}
							className={`relative ${togglePillClass} ${
								tabShowThinking !== 'off' ? '' : 'opacity-40 hover:opacity-70'
							}`}
							style={{
								backgroundColor:
									tabShowThinking === 'sticky'
										? `${theme.colors.warning}30`
										: tabShowThinking === 'on'
											? `${theme.colors.accentText}25`
											: 'transparent',
								color:
									tabShowThinking === 'sticky'
										? theme.colors.warning
										: tabShowThinking === 'on'
											? theme.colors.accentText
											: theme.colors.textDim,
								border:
									tabShowThinking === 'sticky'
										? `1px solid ${theme.colors.warning}50`
										: tabShowThinking === 'on'
											? `1px solid ${theme.colors.accentText}50`
											: '1px solid transparent',
							}}
							title={`${
								tabShowThinking === 'off'
									? 'Show Thinking - Click to stream AI reasoning'
									: tabShowThinking === 'on'
										? 'Thinking (temporary) - Click for sticky mode'
										: 'Thinking (sticky) - Click to turn off'
							}${shortcutSuffix(tabShortcuts.toggleShowThinking?.keys)}`}
						>
							<Brain className="w-3.5 h-3.5" />
							{toggleLabelsFit && <span>Thinking</span>}
							{tabShowThinking === 'sticky' && (
								<Pin className={`w-2.5 h-2.5 ${toggleLabelsFit ? '' : 'absolute right-0 top-0'}`} />
							)}
						</button>
					)}
				</div>
			</div>

			{/* Surface extras and the Enter toggle sit outside the collapsing pill
			    group: they have no icon-only form, so they must never be clipped. */}
			{(toolbarExtras || capabilities.enterToSendToggle) && (
				<div className={`flex shrink-0 items-center gap-1 ${showToggleGroup ? '' : 'hidden'}`}>
					{toolbarExtras}
					{capabilities.enterToSendToggle && (
						<button
							onClick={() => setEnterToSend(!enterToSend)}
							data-composer-toggle="enter"
							className="flex items-center gap-1 text-2xs opacity-50 hover:opacity-100 px-2 py-1 rounded hover:bg-white/5 whitespace-nowrap"
							title={formatEnterToSendTooltip(enterToSend)}
						>
							<Keyboard className="w-3 h-3" />
							{formatEnterToSend(enterToSend)}
						</button>
					)}
				</div>
			)}
		</div>
	);
});
