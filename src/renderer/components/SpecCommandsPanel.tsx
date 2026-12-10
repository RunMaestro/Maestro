import { useState, useRef, useEffect } from 'react';
import {
	Edit2,
	Save,
	X,
	RotateCcw,
	RefreshCw,
	ExternalLink,
	ChevronDown,
	ChevronRight,
	Wand2,
	GitBranch,
	Lock,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Theme, SpecKitCommand, SpecKitMetadata } from '../types';
import { useSaveShortcut } from '../hooks/keyboard/useSaveShortcut';
import { useTemplateAutocomplete } from '../hooks/input/useTemplateAutocomplete';
import { CollapsedCommandsNotice, ToggleSwitch } from './ui';
import { TemplateAutocompleteDropdown } from './TemplateAutocompleteDropdown';
import { useResizableTextarea } from '../hooks/ui/useResizableTextarea';
import { openUrl } from '../utils/openUrl';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

export type SpecCommand = SpecKitCommand;
export type SpecCommandMetadata = SpecKitMetadata;
// Derived from speckit; OPENSPEC_PANEL_CONFIG.getApi and BMAD_PANEL_CONFIG.getApi prove openspec and bmad match at compile time.
export type SpecCommandsApi = Window['maestro']['speckit'];

export interface EditingCommand {
	id: string;
	prompt: string;
}

export interface SpecCommandsPanelConfig {
	title: string;
	sectionName: string;
	toggleAriaLabel: string;
	loadingText: string;
	emptyText: string;
	descriptionPrefix: string;
	descriptionSuffix: string;
	repoUrl: string;
	repoLabel: string;
	resizeKey: string;
	loadErrorMessage: string;
	updates:
		| { enabled: true; refreshErrorMessage: string }
		| { enabled: false; label: string; title: string; description: string };
	icon?: LucideIcon;
	getApi: () => SpecCommandsApi;
}

export const SPECKIT_PANEL_CONFIG: SpecCommandsPanelConfig = {
	title: 'Spec Kit Commands',
	sectionName: 'Spec Kit',
	toggleAriaLabel: 'Show Spec Kit commands in slash command autocomplete',
	loadingText: 'Loading spec-kit commands...',
	emptyText: 'No spec-kit commands loaded',
	descriptionPrefix: 'Bundled commands from',
	descriptionSuffix: 'for structured specification workflows.',
	repoUrl: 'https://github.com/github/spec-kit',
	repoLabel: 'github/spec-kit',
	resizeKey: 'speckit-command-edit-prompt',
	loadErrorMessage: 'Failed to load spec-kit commands:',
	updates: {
		enabled: true,
		refreshErrorMessage: 'Failed to refresh spec-kit prompts:',
	},
	icon: Wand2,
	getApi: () => window.maestro.speckit,
};

export const OPENSPEC_PANEL_CONFIG: SpecCommandsPanelConfig = {
	title: 'OpenSpec Commands',
	sectionName: 'OpenSpec',
	toggleAriaLabel: 'Show OpenSpec commands in slash command autocomplete',
	loadingText: 'Loading OpenSpec commands...',
	emptyText: 'No OpenSpec commands loaded',
	descriptionPrefix: 'Change management commands from',
	descriptionSuffix: 'for structured change proposals.',
	repoUrl: 'https://github.com/Fission-AI/OpenSpec',
	repoLabel: 'Fission-AI/OpenSpec',
	resizeKey: 'openspec-command-edit-prompt',
	loadErrorMessage: 'Failed to load openspec commands:',
	updates: {
		enabled: true,
		refreshErrorMessage: 'Failed to refresh openspec prompts:',
	},
	icon: GitBranch,
	getApi: () => window.maestro.openspec,
};

export const BMAD_PANEL_CONFIG: SpecCommandsPanelConfig = {
	title: 'BMAD Commands',
	sectionName: 'BMAD',
	toggleAriaLabel: 'Show BMAD commands in slash command autocomplete',
	loadingText: 'Loading BMAD commands...',
	emptyText: 'No BMAD commands loaded',
	descriptionPrefix: 'Bundled commands from',
	descriptionSuffix: 'for methodology-guided planning, delivery, and review workflows.',
	repoUrl: 'https://github.com/bmad-code-org/BMAD-METHOD',
	repoLabel: 'bmad-code-org/BMAD-METHOD',
	resizeKey: 'bmad-command-edit-prompt',
	loadErrorMessage: 'Failed to load BMAD commands:',
	updates: {
		enabled: false,
		label: 'Frozen',
		title: 'BMAD updates are intentionally disabled',
		description:
			'Pinned to v6.2.0, the last BMAD release whose workflows run as standalone slash commands. Newer releases (currently 6.8.0) moved to a skills-based architecture that requires a local install and a resolver script, so they are not compatible with Maestro. Updates are disabled.',
	},
	getApi: () => window.maestro.bmad,
};

export interface SpecCommandsPanelProps {
	theme: Theme;
	enabled: boolean;
	onEnabledChange: (value: boolean) => void;
	config: SpecCommandsPanelConfig;
}

/**
 * Shared settings panel for browsing, editing, resetting, and refreshing
 * bundled spec-driven command sets (Spec Kit, OpenSpec, and BMAD).
 */
export function SpecCommandsPanel({
	theme,
	enabled,
	onEnabledChange,
	config,
}: SpecCommandsPanelProps) {
	const [commands, setCommands] = useState<SpecCommand[]>([]);
	const [metadata, setMetadata] = useState<SpecCommandMetadata | null>(null);
	const [editingCommand, setEditingCommand] = useState<EditingCommand | null>(null);
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [expandedCommands, setExpandedCommands] = useState<Set<string>>(new Set());
	const [isLoading, setIsLoading] = useState(true);
	// When the section is disabled its command list collapses away; this lets the
	// user reveal it anyway to edit prompts without re-enabling the section.
	const [revealWhileDisabled, setRevealWhileDisabled] = useState(false);
	const showCommands = enabled || revealWhileDisabled;

	const panelRef = useRef<HTMLDivElement>(null);
	const editCommandTextareaRef = useRef<HTMLTextAreaElement>(null);
	const Icon = config.icon;

	// Template autocomplete for edit command prompt
	const {
		autocompleteState: editAutocompleteState,
		handleKeyDown: handleEditAutocompleteKeyDown,
		handleChange: handleEditAutocompleteChange,
		selectVariable: selectEditVariable,
		autocompleteRef: editAutocompleteRef,
	} = useTemplateAutocomplete({
		textareaRef: editCommandTextareaRef,
		value: editingCommand?.prompt || '',
		onChange: (value) => editingCommand && setEditingCommand({ ...editingCommand, prompt: value }),
	});

	const editPromptResize = useResizableTextarea({
		sizeKey: config.resizeKey,
		minHeight: 300,
		externalRef: editCommandTextareaRef,
	});

	// Load commands and metadata on mount
	useEffect(() => {
		const loadData = async () => {
			setIsLoading(true);
			try {
				const api = config.getApi();
				const [promptsResult, metadataResult] = await Promise.all([
					api.getPrompts(),
					api.getMetadata(),
				]);

				if (promptsResult.success && promptsResult.commands) {
					setCommands(promptsResult.commands);
				}
				if (metadataResult.success && metadataResult.metadata) {
					setMetadata(metadataResult.metadata);
				}
			} catch (error) {
				logger.error(config.loadErrorMessage, undefined, error);
				captureException(error, {
					extra: { context: `${config.sectionName} commands panel: load` },
				});
			} finally {
				setIsLoading(false);
			}
		};

		loadData();
	}, [config]);

	// Re-collapse whenever the section is toggled, so disabling always hides the list
	useEffect(() => {
		setRevealWhileDisabled(false);
	}, [enabled]);

	const handleSaveEdit = async () => {
		if (!editingCommand) return;
		const submitted = editingCommand;

		try {
			const result = await config.getApi().savePrompt(submitted.id, submitted.prompt);
			if (result.success) {
				setCommands((prev) =>
					prev.map((cmd) =>
						cmd.id === submitted.id ? { ...cmd, prompt: submitted.prompt, isModified: true } : cmd
					)
				);
				setEditingCommand((current) =>
					current?.id === submitted.id && current.prompt === submitted.prompt ? null : current
				);
			}
		} catch (error) {
			logger.error('Failed to save prompt:', undefined, error);
			captureException(error, {
				extra: { context: `${config.sectionName} commands panel: save` },
			});
		}
	};

	useSaveShortcut(handleSaveEdit, Boolean(editingCommand), { scopeRef: panelRef });

	const handleReset = async (id: string) => {
		try {
			const result = await config.getApi().resetPrompt(id);
			if (result.success && result.prompt) {
				setCommands((prev) =>
					prev.map((cmd) =>
						cmd.id === id ? { ...cmd, prompt: result.prompt!, isModified: false } : cmd
					)
				);
			}
		} catch (error) {
			logger.error('Failed to reset prompt:', undefined, error);
			captureException(error, {
				extra: { context: `${config.sectionName} commands panel: reset` },
			});
		}
	};

	const handleRefresh = async () => {
		if (!config.updates.enabled) return;

		setIsRefreshing(true);
		try {
			const api = config.getApi();
			const result = await api.refresh();
			if (result.success && result.metadata) {
				setMetadata(result.metadata);
				// Reload prompts after refresh
				const promptsResult = await api.getPrompts();
				if (promptsResult.success && promptsResult.commands) {
					setCommands(promptsResult.commands);
				}
			}
		} catch (error) {
			logger.error(config.updates.refreshErrorMessage, undefined, error);
		} finally {
			setIsRefreshing(false);
		}
	};

	const handleCancelEdit = () => {
		setEditingCommand(null);
	};

	const toggleExpanded = (id: string) => {
		const newExpanded = new Set(expandedCommands);
		if (newExpanded.has(id)) {
			newExpanded.delete(id);
		} else {
			newExpanded.add(id);
		}
		setExpandedCommands(newExpanded);
	};

	const formatDate = (isoDate: string) => {
		try {
			return new Date(isoDate).toLocaleDateString(undefined, {
				year: 'numeric',
				month: 'short',
				day: 'numeric',
			});
		} catch {
			return isoDate;
		}
	};

	const enabledToggle = (
		<ToggleSwitch
			checked={enabled}
			onChange={onEnabledChange}
			theme={theme}
			ariaLabel={config.toggleAriaLabel}
			title={
				enabled ? 'Hide from slash command autocomplete' : 'Show in slash command autocomplete'
			}
		/>
	);

	const headerLabel = (
		<label
			className={
				Icon
					? 'text-xs font-bold opacity-70 uppercase flex items-center gap-2'
					: 'text-xs font-bold opacity-70 uppercase'
			}
		>
			{Icon && <Icon className="w-3 h-3" />}
			{config.title}
		</label>
	);

	const metadataSummary = metadata && (
		<div className="text-xs" style={{ color: theme.colors.textDim }}>
			<span>Version: </span>
			<span className="font-mono" style={{ color: theme.colors.textMain }}>
				{metadata.sourceVersion}
			</span>
			<span className="mx-2">•</span>
			<span>Updated: </span>
			<span style={{ color: theme.colors.textMain }}>{formatDate(metadata.lastRefreshed)}</span>
		</div>
	);

	if (isLoading) {
		return (
			<div ref={panelRef} className="space-y-4">
				<div>
					<div className="flex items-start justify-between gap-3 mb-1">
						{headerLabel}
						{enabledToggle}
					</div>
					<p className="text-xs opacity-50" style={{ color: theme.colors.textDim }}>
						{config.loadingText}
					</p>
				</div>
			</div>
		);
	}

	return (
		<div ref={panelRef} className="space-y-4">
			<div>
				<div className="flex items-start justify-between gap-3 mb-1">
					{headerLabel}
					{enabledToggle}
				</div>
				<p className="text-xs opacity-50" style={{ color: theme.colors.textDim }}>
					{config.descriptionPrefix}{' '}
					<button
						onClick={() => openUrl(config.repoUrl)}
						className="underline hover:opacity-80 inline-flex items-center gap-1"
						style={{
							color: theme.colors.accent,
							background: 'none',
							border: 'none',
							cursor: 'pointer',
							padding: 0,
						}}
					>
						{config.repoLabel}
						<ExternalLink className="w-2.5 h-2.5" />
					</button>{' '}
					{config.descriptionSuffix}{' '}
					{!enabled && (
						<span style={{ color: theme.colors.warning }}>
							Hidden from slash command autocomplete.
						</span>
					)}
				</p>
			</div>

			{/* Collapsed placeholder while the section is disabled */}
			{!enabled && commands.length > 0 && (
				<CollapsedCommandsNotice
					theme={theme}
					count={commands.length}
					expanded={revealWhileDisabled}
					onToggle={() => setRevealWhileDisabled((prev) => !prev)}
					sectionName={config.sectionName}
				/>
			)}

			{/* Metadata and refresh / frozen notice */}
			{showCommands &&
				metadata &&
				(config.updates.enabled ? (
					<div
						className="flex items-center justify-between p-3 rounded-lg border"
						style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
					>
						{metadataSummary}
						<button
							onClick={handleRefresh}
							disabled={isRefreshing}
							className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-all disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textMain,
								border: `1px solid ${theme.colors.border}`,
							}}
						>
							<RefreshCw className={`w-3 h-3 ${isRefreshing ? 'animate-spin' : ''}`} />
							{isRefreshing ? 'Checking...' : 'Check for Updates'}
						</button>
					</div>
				) : (
					<div
						className="p-3 rounded-lg border space-y-2"
						style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
					>
						<div className="flex items-center justify-between">
							{metadataSummary}
							<span
								className="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium flex-shrink-0"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
									border: `1px solid ${theme.colors.border}`,
								}}
								title={config.updates.title}
							>
								<Lock className="w-3 h-3" />
								{config.updates.label}
							</span>
						</div>
						<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
							{config.updates.description}
						</p>
					</div>
				))}

			{/* Commands list */}
			{showCommands && (
				<div className="space-y-2 max-h-[500px] overflow-y-auto pr-1 scrollbar-thin">
					{commands.map((cmd) => (
						<div
							key={cmd.id}
							className="rounded-lg border overflow-hidden"
							style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
						>
							{/* Non-null check, not `?.` - see AICommandsPanel for why. */}
							{editingCommand !== null && editingCommand.id === cmd.id ? (
								// Editing mode
								<div className="p-3 space-y-3">
									<div className="flex items-center justify-between">
										<span
											className="font-mono font-bold text-sm"
											style={{ color: theme.colors.accent }}
										>
											{cmd.command}
										</span>
										<div className="flex items-center gap-1">
											<button
												onClick={handleCancelEdit}
												className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all"
												style={{
													backgroundColor: theme.colors.bgActivity,
													color: theme.colors.textMain,
													border: `1px solid ${theme.colors.border}`,
												}}
											>
												<X className="w-3 h-3" />
												Cancel
											</button>
											<button
												onClick={handleSaveEdit}
												className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all"
												style={{
													backgroundColor: theme.colors.success,
													color: '#000000',
												}}
											>
												<Save className="w-3 h-3" />
												Save
											</button>
										</div>
									</div>
									<div className="relative">
										<textarea
											ref={editCommandTextareaRef}
											value={editingCommand.prompt}
											onChange={handleEditAutocompleteChange}
											onKeyDown={(e) => {
												if (handleEditAutocompleteKeyDown(e)) {
													return;
												}
												if (e.key === 'Tab') {
													e.preventDefault();
													const textarea = e.currentTarget;
													const start = textarea.selectionStart;
													const end = textarea.selectionEnd;
													const value = textarea.value;
													const newValue = value.substring(0, start) + '\t' + value.substring(end);
													setEditingCommand({ ...editingCommand, prompt: newValue });
													setTimeout(() => {
														textarea.selectionStart = textarea.selectionEnd = start + 1;
													}, 0);
												}
											}}
											rows={15}
											className="w-full p-2 rounded border bg-transparent outline-none text-sm resize-y scrollbar-thin min-h-[300px] font-mono"
											style={{
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
												...editPromptResize.style,
											}}
										/>
										<TemplateAutocompleteDropdown
											ref={editAutocompleteRef}
											theme={theme}
											state={editAutocompleteState}
											onSelect={selectEditVariable}
										/>
									</div>
								</div>
							) : (
								// Display mode
								<>
									<button
										onClick={() => toggleExpanded(cmd.id)}
										className="w-full px-3 py-2.5 flex items-center justify-between hover:bg-white/5 transition-colors"
									>
										<div className="flex items-center gap-2">
											{expandedCommands.has(cmd.id) ? (
												<ChevronDown
													className="w-3.5 h-3.5"
													style={{ color: theme.colors.textDim }}
												/>
											) : (
												<ChevronRight
													className="w-3.5 h-3.5"
													style={{ color: theme.colors.textDim }}
												/>
											)}
											<span
												className="font-mono font-bold text-sm"
												style={{ color: theme.colors.accent }}
											>
												{cmd.command}
											</span>
											{cmd.isCustom && (
												<span
													className="px-1.5 py-0.5 rounded text-2xs font-medium"
													style={{
														backgroundColor: theme.colors.accent + '20',
														color: theme.colors.accent,
													}}
												>
													Maestro
												</span>
											)}
											{cmd.isModified && (
												<span
													className="px-1.5 py-0.5 rounded text-2xs font-medium"
													style={{
														backgroundColor: theme.colors.warning + '20',
														color: theme.colors.warning,
													}}
												>
													Modified
												</span>
											)}
										</div>
										<span
											className="text-xs truncate max-w-[300px]"
											style={{ color: theme.colors.textDim }}
										>
											{cmd.description}
										</span>
									</button>
									{expandedCommands.has(cmd.id) && (
										<div
											className="px-3 pb-3 pt-1 border-t"
											style={{ borderColor: theme.colors.border }}
										>
											<div className="flex items-center justify-end gap-1 mb-2">
												{cmd.isModified && (
													<button
														onClick={() => handleReset(cmd.id)}
														className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all hover:bg-white/10"
														style={{ color: theme.colors.textDim }}
														title="Reset to bundled default"
													>
														<RotateCcw className="w-3 h-3" />
														Reset
													</button>
												)}
												<button
													onClick={() => setEditingCommand({ id: cmd.id, prompt: cmd.prompt })}
													className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all hover:bg-white/10"
													style={{ color: theme.colors.textDim }}
													title="Edit prompt"
												>
													<Edit2 className="w-3 h-3" />
													Edit
												</button>
											</div>
											<div
												className="text-xs p-2 rounded font-mono overflow-y-auto max-h-48 scrollbar-thin whitespace-pre-wrap"
												style={{
													backgroundColor: theme.colors.bgActivity,
													color: theme.colors.textMain,
												}}
											>
												{cmd.prompt.length > 500
													? cmd.prompt.substring(0, 500) + '...'
													: cmd.prompt}
											</div>
										</div>
									)}
								</>
							)}
						</div>
					))}
				</div>
			)}

			{commands.length === 0 && (
				<div
					className="p-6 rounded-lg border border-dashed text-center"
					style={{ borderColor: theme.colors.border }}
				>
					{Icon && <Icon className="w-8 h-8 mx-auto mb-2 opacity-30" />}
					<p className="text-sm opacity-50" style={{ color: theme.colors.textDim }}>
						{config.emptyText}
					</p>
				</div>
			)}
		</div>
	);
}
