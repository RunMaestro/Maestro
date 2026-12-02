import { useEffect, useMemo, useState, useRef } from 'react';
import {
	Plus,
	Trash2,
	Edit2,
	Save,
	X,
	Terminal,
	Lock,
	ChevronDown,
	ChevronRight,
	Variable,
} from 'lucide-react';
import {
	MEMORY_COMMAND_DIAGNOSTICS,
	type MemoryCommandPreview,
	type MemoryCommandDraft,
} from '../../shared/memoryCommandDraft';
import { createCustomAICommand, type CustomAICommandMutation } from '../../shared/customAICommands';
import type { Theme, CustomAICommand } from '../types';
import { TEMPLATE_VARIABLES_GENERAL } from '../utils/templateVariables';
import { useAvailableTemplateVariables } from '../hooks/input/useAvailableTemplateVariables';
import { useSaveShortcut, useTemplateAutocomplete } from '../hooks';
import { TemplateAutocompleteDropdown } from './TemplateAutocompleteDropdown';
import { useResizableTextarea } from '../hooks/ui/useResizableTextarea';
import { FilterInput } from './ui/FilterInput';
import {
	fuzzyMatchWithIndices,
	fuzzyMatchWithScore,
	highlightSlashCommand,
	renderFuzzyHighlight,
} from '../utils/search';

interface AICommandsPanelProps {
	theme: Theme;
	customAICommands: CustomAICommand[];
	mutateCustomAICommand: (mutation: CustomAICommandMutation) => Promise<boolean> | boolean;
	getCustomAICommands?: () => CustomAICommand[];
	/** Active draft changes only after explicit adoption; keep the normal form mounted. */
	memoryCommandDraft?: MemoryCommandPreview;
	stagedMemoryCommandDraft?: MemoryCommandPreview;
	onReviewMemoryCommandDraft?: (requestId: string) => void;
	saveMemoryCommandDraft?: (draft: MemoryCommandDraft) => Promise<boolean>;
	onMemoryCommandDraftChange?: (requestId: string, draft: MemoryCommandDraft) => void;
	onDraftComplete?: (status: 'saved' | 'cancelled') => void;
}

interface EditingCommand {
	id: string;
	command: string;
	description: string;
	prompt: string;
}

/** Any title hit outranks a body-only hit. */
const PROMPT_BODY_MATCH_SCORE = 1;

/**
 * Drop a leading slash from the filter query.
 *
 * These ARE slash commands, so typing `/dep` is the natural way to look for
 * `/deploy` - but the names are matched with the slash already stripped, so the
 * `/` would find nothing and the panel would claim no command matches. The
 * composer's own slash popover normalizes the same way (see `InputArea`), which
 * is what makes the two surfaces agree on what a query means.
 */
const normalizeFilterQuery = (query: string): string => query.replace(/^\//, '');

/**
 * Score one command against the filter query.
 *
 * The name and the description are short, so they get the real fuzzy matcher.
 * The prompt body is not: a few thousand characters swallow almost any query
 * as a scattered subsequence, so a fuzzy hit there means nothing. Bodies match
 * on a plain substring instead, and score below every title hit so a name match
 * always sorts first.
 *
 * Returns null when the command does not match at all.
 */
const scoreCommand = (cmd: CustomAICommand, query: string): number | null => {
	const commandHit = fuzzyMatchWithScore(cmd.command.slice(1), query, '.');
	const descriptionHit = fuzzyMatchWithScore(cmd.description, query);
	const bodyHit = cmd.prompt.toLowerCase().includes(query.toLowerCase());

	let best = -1;
	if (commandHit.matches) best = Math.max(best, commandHit.score);
	if (descriptionHit.matches) best = Math.max(best, descriptionHit.score);
	if (bodyHit) best = Math.max(best, PROMPT_BODY_MATCH_SCORE);
	return best === -1 ? null : best;
};

export function AICommandsPanel({
	theme,
	customAICommands,
	mutateCustomAICommand,
	getCustomAICommands,
	memoryCommandDraft,
	stagedMemoryCommandDraft,
	onReviewMemoryCommandDraft,
	saveMemoryCommandDraft,
	onDraftComplete,
	onMemoryCommandDraftChange,
}: AICommandsPanelProps) {
	const templateVariables = useAvailableTemplateVariables(TEMPLATE_VARIABLES_GENERAL);
	const [editingCommand, setEditingCommandState] = useState<EditingCommand | null>(null);
	const [filter, setFilter] = useState('');
	const [isCreating, setIsCreating] = useState(!!memoryCommandDraft);
	const [variablesExpanded, setVariablesExpanded] = useState(false);
	const [expandedCommands, setExpandedCommands] = useState<Set<string>>(new Set());
	const [newCommand, setNewCommandState] = useState<EditingCommand>({
		id: '',
		command: memoryCommandDraft?.draft.command ?? '/',
		description: memoryCommandDraft?.draft.description ?? '',
		prompt: memoryCommandDraft?.draft.prompt ?? '',
	});

	const saving = useRef(false);
	const saveMatchesForm = useRef<() => boolean>(() => true);
	const isFormLocked = () => saving.current && saveMatchesForm.current();
	const setEditingCommand = (value: EditingCommand | null) => {
		if (!isFormLocked()) setEditingCommandState(value);
	};
	const setNewCommand = (value: EditingCommand) => {
		if (isFormLocked()) return;
		setNewCommandState(value);
		if (memoryCommandDraft)
			onMemoryCommandDraftChange?.(memoryCommandDraft.requestId, {
				command: value.command,
				description: value.description,
				prompt: value.prompt,
			});
	};

	const [isSaving, setIsSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const currentDraftId = useRef(memoryCommandDraft?.requestId);
	currentDraftId.current = memoryCommandDraft?.requestId;
	const formLocked = isSaving && saveMatchesForm.current();
	const appliedDraftId = useRef(memoryCommandDraft?.requestId);
	useEffect(() => {
		const requestId = memoryCommandDraft?.requestId;
		if (appliedDraftId.current === requestId) return;
		appliedDraftId.current = requestId;
		setNewCommandState({
			id: '',
			command: '/',
			description: '',
			prompt: '',
			...memoryCommandDraft?.draft,
		});
		setIsCreating(!!memoryCommandDraft);
		setSaveError(null);
	}, [memoryCommandDraft]);
	// Read on click, never from the snapshot captured when generation began.
	const latestCommands = useRef(customAICommands);
	latestCommands.current = customAICommands;
	const currentCommands = () => getCustomAICommands?.() ?? latestCommands.current;
	const persist = async (
		write: () => Promise<boolean> | boolean,
		complete: () => void,
		isCurrent = () => true
	) => {
		if (saving.current) return;
		saving.current = true;
		saveMatchesForm.current = isCurrent;
		setIsSaving(true);
		setSaveError(null);
		try {
			const pending = write();
			// Both synchronous adapters and IPC-backed writes must explicitly confirm success.
			const result = typeof pending === 'boolean' ? pending : await pending;
			if (result !== true) throw new Error('Persistence failed');
			if (isCurrent()) complete();
		} catch (error) {
			const code = error instanceof Error ? error.message : undefined;
			if (isCurrent())
				setSaveError(
					code === 'MemoryCommandCollision'
						? 'A command with this name already exists. Choose another name.'
						: code === 'MemoryCommandInvalidName' || code === 'MemoryCommandReservedName'
							? MEMORY_COMMAND_DIAGNOSTICS[code]
							: 'Could not save command. Your changes are still available; try again.'
				);
		} finally {
			saving.current = false;
			setIsSaving(false);
		}
	};

	// Refs for textareas
	const newCommandTextareaRef = useRef<HTMLTextAreaElement>(null);
	const editCommandTextareaRef = useRef<HTMLTextAreaElement>(null);

	// Template autocomplete for new command prompt
	const {
		autocompleteState: newAutocompleteState,
		handleKeyDown: handleNewAutocompleteKeyDown,
		handleChange: handleNewAutocompleteChange,
		selectVariable: selectNewVariable,
		autocompleteRef: newAutocompleteRef,
	} = useTemplateAutocomplete({
		textareaRef: newCommandTextareaRef,
		value: newCommand.prompt,
		onChange: (value) => setNewCommand({ ...newCommand, prompt: value }),
	});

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

	const newPromptResize = useResizableTextarea({
		sizeKey: 'ai-command-new-prompt',
		minHeight: 150,
		externalRef: newCommandTextareaRef,
	});
	const editPromptResize = useResizableTextarea({
		sizeKey: 'ai-command-edit-prompt',
		minHeight: 300,
		externalRef: editCommandTextareaRef,
	});

	/**
	 * What the user typed, for the empty-state message. The matcher uses
	 * `activeQuery` instead - highlighting has to run on the SAME string the
	 * scoring ran on, or the emphasized characters drift off the letters that
	 * earned the match.
	 */
	const typedQuery = filter.trim();
	const activeQuery = normalizeFilterQuery(typedQuery);

	const visibleCommands = useMemo(() => {
		if (!activeQuery) {
			return [...customAICommands].sort((a, b) => a.command.localeCompare(b.command));
		}
		return customAICommands
			.map((cmd) => ({ cmd, score: scoreCommand(cmd, activeQuery) }))
			.filter((entry): entry is { cmd: CustomAICommand; score: number } => entry.score !== null)
			.sort((a, b) => b.score - a.score || a.cmd.command.localeCompare(b.cmd.command))
			.map((entry) => entry.cmd);
	}, [customAICommands, activeQuery]);

	const toggleExpanded = (id: string) => {
		const newExpanded = new Set(expandedCommands);
		if (newExpanded.has(id)) {
			newExpanded.delete(id);
		} else {
			newExpanded.add(id);
		}
		setExpandedCommands(newExpanded);
	};

	const handleSaveEdit = () => {
		if (!editingCommand || saving.current) return;
		if (
			!editingCommand.command.trim() ||
			!editingCommand.description.trim() ||
			!editingCommand.prompt.trim()
		)
			return;

		// Ensure command starts with /
		const command = editingCommand.command.startsWith('/')
			? editingCommand.command
			: `/${editingCommand.command}`;

		const commands = currentCommands();
		if (commands.some((cmd) => cmd.id !== editingCommand.id && cmd.command === command)) {
			setSaveError('A command with this name already exists. Choose another name.');
			return;
		}
		if (!commands.some((cmd) => cmd.id === editingCommand.id)) {
			setSaveError('This command no longer exists.');
			return;
		}
		void persist(
			() => mutateCustomAICommand({ action: 'edit', command: { ...editingCommand, command } }),
			() => setEditingCommandState(null)
		);
	};

	const handleCreate = () => {
		if (
			saving.current ||
			!newCommand.command.trim() ||
			!newCommand.description.trim() ||
			!newCommand.prompt.trim()
		)
			return;

		// Check for duplicate command
		const commands = currentCommands();
		const newCmd = createCustomAICommand(newCommand, commands);
		if (!newCmd) {
			setSaveError('A command with this name already exists. Choose another name.');
			return;
		}

		void persist(
			memoryCommandDraft && saveMemoryCommandDraft
				? () =>
						saveMemoryCommandDraft({
							command: newCmd.command,
							description: newCmd.description,
							prompt: newCmd.prompt,
						})
				: () => mutateCustomAICommand({ action: 'create', command: newCmd }),
			() => {
				setNewCommandState({ id: '', command: '/', description: '', prompt: '' });
				setIsCreating(false);
				onDraftComplete?.('saved');
			},
			() => currentDraftId.current === memoryCommandDraft?.requestId
		);
	};

	const handleDelete = (id: string) => {
		if (saving.current) return;
		const commands = currentCommands();
		const cmd = commands.find((c) => c.id === id);
		if (!cmd || cmd.isBuiltIn) return;
		void persist(
			() => mutateCustomAICommand({ action: 'delete', id }),
			() => {}
		);
	};

	const handleCancelEdit = () => {
		if (saving.current) return;
		setSaveError(null);
		setEditingCommand(null);
	};

	const handleCancelCreate = () => {
		if (saving.current) return;
		setSaveError(null);
		onDraftComplete?.('cancelled');
		setNewCommand({ id: '', command: '/', description: '', prompt: '' });
		setIsCreating(false);
	};

	const isCreateValid = Boolean(
		newCommand.command.trim() && newCommand.description.trim() && newCommand.prompt.trim()
	);
	useSaveShortcut(
		() => {
			if (editingCommand) handleSaveEdit();
			else if (isCreating && isCreateValid) handleCreate();
		},
		Boolean(editingCommand) || (isCreating && isCreateValid)
	);

	return (
		<div className="space-y-4">
			{stagedMemoryCommandDraft && onReviewMemoryCommandDraft && (
				<div
					className="rounded-lg border p-3 space-y-2"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
				>
					<p className="text-sm" style={{ color: theme.colors.textMain }}>
						Memory command draft ready
					</p>
					{(isCreating || editingCommand) && (
						<p className="text-xs opacity-70">
							Save or cancel your current command before reviewing this draft.
						</p>
					)}
					<button
						disabled={isSaving || isCreating || !!editingCommand}
						onClick={() => {
							if (!saving.current && !isCreating && !editingCommand)
								onReviewMemoryCommandDraft(stagedMemoryCommandDraft.requestId);
						}}
						className="px-3 py-1.5 rounded text-xs font-medium disabled:opacity-50"
						style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
					>
						Review draft
					</button>
				</div>
			)}
			{saveError && <div role="alert">{saveError}</div>}
			{isSaving && <div role="status">Saving command...</div>}
			<div>
				<label className="block text-xs font-bold opacity-70 uppercase mb-1 flex items-center gap-2">
					<Terminal className="w-3 h-3" />
					Custom AI Commands
				</label>
				<p className="text-xs opacity-50" style={{ color: theme.colors.textDim }}>
					Slash commands are available in 1-1 AI chats. Built-in commands can be edited but not
					deleted. Template variables are available.
				</p>
			</div>

			{/* Template Variables Documentation */}
			<div
				className="rounded-lg border overflow-hidden"
				style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
			>
				<button
					onClick={() => setVariablesExpanded(!variablesExpanded)}
					className="w-full px-3 py-2 flex items-center justify-between hover:bg-white/5 transition-colors"
				>
					<div className="flex items-center gap-2">
						<Variable className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
						<span className="text-xs font-bold uppercase" style={{ color: theme.colors.textDim }}>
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
					<div className="px-3 pb-3 pt-1 border-t" style={{ borderColor: theme.colors.border }}>
						<p className="text-2xs mb-2" style={{ color: theme.colors.textDim }}>
							Use these variables in your command prompts. They will be replaced with actual values
							at runtime.
						</p>
						<div className="grid grid-cols-2 gap-x-4 gap-y-1 max-h-48 overflow-y-auto scrollbar-thin">
							{templateVariables.map(({ variable, description }) => (
								<div key={variable} className="flex items-center gap-2 py-0.5">
									<code
										className="text-2xs font-mono px-1 py-0.5 rounded shrink-0"
										style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.accent }}
									>
										{variable}
									</code>
									<span className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
										{description}
									</span>
								</div>
							))}
						</div>
					</div>
				)}
			</div>

			<div className="flex items-center justify-between gap-2">
				{!isCreating ? (
					<button
						onClick={() => {
							if (!isFormLocked()) setIsCreating(true);
						}}
						disabled={formLocked}
						className="flex items-center gap-2 px-4 py-2 rounded text-sm font-medium transition-all"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
					>
						<Plus className="w-4 h-4" />
						Add Command
					</button>
				) : (
					<div />
				)}
				{customAICommands.length > 0 && (
					<FilterInput
						theme={theme}
						value={filter}
						onChange={setFilter}
						placeholder="Filter commands..."
						title="Fuzzy filter on command name, description, and prompt text"
						resultLabel={
							activeQuery ? `${visibleCommands.length} of ${customAICommands.length}` : undefined
						}
						width={260}
					/>
				)}
			</div>

			{/* Create new command form */}
			{isCreating && (
				<div
					className="p-4 rounded-lg border space-y-3"
					style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.accent }}
				>
					<div className="text-xs font-bold uppercase" style={{ color: theme.colors.accent }}>
						New Command
					</div>
					<div className="grid grid-cols-2 gap-3">
						<div>
							<label className="block text-xs font-medium opacity-70 mb-1">Command</label>
							<input
								type="text"
								disabled={formLocked}
								value={newCommand.command}
								onChange={(e) => setNewCommand({ ...newCommand, command: e.target.value })}
								placeholder="/mycommand"
								className="w-full p-2 rounded border bg-transparent outline-none text-sm font-mono"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							/>
						</div>
						<div>
							<label className="block text-xs font-medium opacity-70 mb-1">Description</label>
							<input
								type="text"
								disabled={formLocked}
								value={newCommand.description}
								onChange={(e) => setNewCommand({ ...newCommand, description: e.target.value })}
								placeholder="Short description for autocomplete"
								className="w-full p-2 rounded border bg-transparent outline-none text-sm"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							/>
						</div>
					</div>
					<div className="relative">
						<label className="block text-xs font-medium opacity-70 mb-1">Prompt</label>
						<textarea
							ref={newCommandTextareaRef}
							disabled={formLocked}
							value={newCommand.prompt}
							onChange={handleNewAutocompleteChange}
							onKeyDown={(e) => {
								if (handleNewAutocompleteKeyDown(e)) {
									return;
								}
								// Allow Tab for indentation when autocomplete is not active
								if (e.key === 'Tab') {
									e.preventDefault();
									const textarea = e.currentTarget;
									const start = textarea.selectionStart;
									const end = textarea.selectionEnd;
									const value = textarea.value;
									const newValue = value.substring(0, start) + '\t' + value.substring(end);
									setNewCommand({ ...newCommand, prompt: newValue });
									setTimeout(() => {
										textarea.selectionStart = textarea.selectionEnd = start + 1;
									}, 0);
								}
							}}
							placeholder="The actual prompt sent to the AI agent when this command is invoked... (type {{ for variables)"
							rows={10}
							className="w-full p-2 rounded border bg-transparent outline-none text-sm resize-y scrollbar-thin min-h-[150px]"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								...newPromptResize.style,
							}}
						/>
						<TemplateAutocompleteDropdown
							ref={newAutocompleteRef}
							theme={theme}
							state={newAutocompleteState}
							onSelect={selectNewVariable}
						/>
					</div>
					<div className="flex justify-end gap-2">
						<button
							onClick={handleCancelCreate}
							disabled={isSaving}
							className="flex items-center gap-1 px-3 py-1.5 rounded text-xs font-medium transition-all"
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
							onClick={handleCreate}
							disabled={
								isSaving ||
								!newCommand.command.trim() ||
								!newCommand.description.trim() ||
								!newCommand.prompt.trim()
							}
							className="flex items-center gap-1 px-3 py-1.5 rounded text-xs font-medium transition-all disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.success,
								color: '#000000',
							}}
						>
							<Save className="w-3 h-3" />
							Create
						</button>
					</div>
				</div>
			)}

			{/* Existing commands list - collapsible style */}
			<div className="space-y-2 max-h-[500px] overflow-y-auto pr-1 scrollbar-thin">
				{visibleCommands.map((cmd) => (
					<div
						key={cmd.id}
						className="rounded-lg border overflow-hidden"
						style={{ backgroundColor: theme.colors.bgMain, borderColor: theme.colors.border }}
					>
						{/*
							  Compare only when something is actually being edited. `editingCommand?.id
							  === cmd.id` looks equivalent but evaluates to `undefined === undefined`
							  when nothing is being edited AND the persisted command has no `id`, which
							  entered the editing branch and dereferenced the null `editingCommand`
							  below, blanking the whole Settings modal via the ErrorBoundary.
							*/}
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
											disabled={isSaving}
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
								<div className="grid grid-cols-2 gap-3">
									<div>
										<label className="block text-xs font-medium opacity-70 mb-1">Command</label>
										<input
											type="text"
											disabled={formLocked}
											value={editingCommand.command}
											onChange={(e) =>
												setEditingCommand({ ...editingCommand, command: e.target.value })
											}
											className="w-full p-2 rounded border bg-transparent outline-none text-sm font-mono"
											style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
										/>
									</div>
									<div>
										<label className="block text-xs font-medium opacity-70 mb-1">Description</label>
										<input
											type="text"
											disabled={formLocked}
											value={editingCommand.description}
											onChange={(e) =>
												setEditingCommand({ ...editingCommand, description: e.target.value })
											}
											className="w-full p-2 rounded border bg-transparent outline-none text-sm"
											style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
										/>
									</div>
								</div>
								<div className="relative">
									<textarea
										ref={editCommandTextareaRef}
										disabled={formLocked}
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
							// Display mode - collapsible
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
											{highlightSlashCommand(cmd.command, activeQuery)}
										</span>
										{cmd.isBuiltIn && (
											<span
												className="flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-medium"
												style={{
													backgroundColor: theme.colors.bgActivity,
													color: theme.colors.textDim,
												}}
											>
												<Lock className="w-2.5 h-2.5" />
												Built-in
											</span>
										)}
									</div>
									<span
										className="text-xs truncate max-w-[300px]"
										style={{ color: theme.colors.textDim }}
									>
										{activeQuery
											? renderFuzzyHighlight(
													cmd.description,
													new Set(fuzzyMatchWithIndices(cmd.description, activeQuery))
												)
											: cmd.description}
									</span>
								</button>
								{expandedCommands.has(cmd.id) && (
									<div
										className="px-3 pb-3 pt-1 border-t"
										style={{ borderColor: theme.colors.border }}
									>
										<div className="flex items-center justify-end gap-1 mb-2">
											<button
												onClick={() =>
													setEditingCommand({
														id: cmd.id,
														command: cmd.command,
														description: cmd.description,
														prompt: cmd.prompt,
													})
												}
												className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all hover:bg-white/10"
												style={{ color: theme.colors.textDim }}
												disabled={formLocked}
												title="Edit command"
											>
												<Edit2 className="w-3 h-3" />
												Edit
											</button>
											{!cmd.isBuiltIn && (
												<button
													onClick={() => handleDelete(cmd.id)}
													className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-all hover:bg-white/10"
													style={{ color: theme.colors.error }}
													title="Delete command"
												>
													<Trash2 className="w-3 h-3" />
													Delete
												</button>
											)}
										</div>
										<div
											className="text-xs p-2 rounded font-mono overflow-y-auto max-h-48 scrollbar-thin whitespace-pre-wrap"
											style={{
												backgroundColor: theme.colors.bgActivity,
												color: theme.colors.textMain,
											}}
										>
											{cmd.prompt.length > 500 ? cmd.prompt.substring(0, 500) + '...' : cmd.prompt}
										</div>
									</div>
								)}
							</>
						)}
					</div>
				))}
			</div>

			{customAICommands.length > 0 && activeQuery && visibleCommands.length === 0 && (
				<div
					className="p-6 rounded-lg border border-dashed text-center"
					style={{ borderColor: theme.colors.border }}
				>
					<p className="text-sm opacity-50" style={{ color: theme.colors.textDim }}>
						{/* Echoes what was TYPED, slash and all - quoting back a query the
						    user never entered reads as a bug. */}
						No commands match "{typedQuery}"
					</p>
					<button
						onClick={() => setFilter('')}
						className="mt-2 text-xs font-medium"
						style={{ color: theme.colors.accent }}
					>
						Show all commands
					</button>
				</div>
			)}

			{customAICommands.length === 0 && !isCreating && (
				<div
					className="p-6 rounded-lg border border-dashed text-center"
					style={{ borderColor: theme.colors.border }}
				>
					<Terminal className="w-8 h-8 mx-auto mb-2 opacity-30" />
					<p className="text-sm opacity-50" style={{ color: theme.colors.textDim }}>
						No custom AI commands configured
					</p>
					<button
						onClick={() => {
							if (!isFormLocked()) setIsCreating(true);
						}}
						disabled={formLocked}
						className="mt-2 text-xs font-medium"
						style={{ color: theme.colors.accent }}
					>
						Create your first command
					</button>
				</div>
			)}
		</div>
	);
}
