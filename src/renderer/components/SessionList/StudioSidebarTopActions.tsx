import {
	Fragment,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import {
	Bell,
	Bot,
	Check,
	ChevronDown,
	Folder,
	FolderPlus,
	GitBranch,
	Search,
	PenSquare,
	Terminal,
} from 'lucide-react';
import type { Theme, ToolType } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { useAgentStore } from '../../stores/agentStore';
import { useStudioThreadsStore } from '../../stores/studioThreadsStore';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { usePickableProviderIds } from '../../hooks/agent/usePickableProviderIds';
import { getParentDir, truncatePath } from '../../../shared/formatters';
import { pickDirectory } from '../../services/pathPicker';
import { createQuickConversation } from '../../services/studioProviderSwitch';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import {
	collectProjectFolders,
	resolveDefaultConversationProvider,
} from '../../utils/studioThreads';
import { logger } from '../../utils/logger';
import { isImeComposing } from '../../utils/ime';
import { shortcutSuffix } from '../ui/ShortcutHint';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { revealActiveProps, useRevealActiveItem } from '../../hooks/ui/useRevealActiveItem';

interface StudioSidebarTopActionsProps {
	theme: Theme;
	/** Same action as the footer's New Agent button (long-lasting configured agent). */
	onNewAgent: () => void;
	/** Opens the Left Bar's agent/thread filter. */
	onSearch: () => void;
	/** The list shows only what is unread, working or failed. */
	showUnreadOnly: boolean;
	/** Something is unread, working or failed. */
	hasNews: boolean;
	onToggleUnreadOnly: () => void;
	unreadOnlyKeys?: string[];
}

function focusComposerTextarea() {
	const textarea = document.querySelector<HTMLTextAreaElement>('[data-tour="input-area"] textarea');
	textarea?.focus();
}

/**
 * Studio's top Left Bar actions:
 * - "New thread": fast inline project picker popover -> 1-click zero-config conversation
 *   with your default CLI, straight into typing.
 *   Its last row starts a long-lasting agent instead.
 * - "Search": filters both threads and agents.
 */
export const StudioSidebarTopActions = memo(function StudioSidebarTopActions({
	theme,
	onNewAgent,
	onSearch,
	showUnreadOnly,
	hasNews,
	onToggleUnreadOnly,
	unreadOnlyKeys,
}: StudioSidebarTopActionsProps) {
	const [pickerOpen, setPickerOpen] = useState(false);
	const [cliMenuOpen, setCliMenuOpen] = useState(false);
	const [query, setQuery] = useState('');
	const [highlightedIndex, setHighlightedIndex] = useState(0);
	const [creating, setCreating] = useState(false);

	const containerRef = useRef<HTMLDivElement>(null);
	const newThreadBtnRef = useRef<HTMLButtonElement>(null);
	const defaultCliBtnRef = useRef<HTMLButtonElement>(null);
	const filterInputRef = useRef<HTMLInputElement>(null);
	const optionsRef = useRevealActiveItem<HTMLDivElement>(highlightedIndex);

	const windowCtx = useWindowContextOptional();

	const savedFolders = useStudioThreadsStore((s) => s.projectFolders);
	const savedDefaultCli = useStudioThreadsStore((s) => s.defaultCli);
	const setDefaultCli = useStudioThreadsStore((s) => s.setDefaultCli);
	const availableAgents = useAgentStore((s) => s.availableAgents);
	const agentsDetected = useAgentStore((s) => s.agentsDetected);
	const refreshAgents = useAgentStore((s) => s.refreshAgents);

	// Read sessions imperatively only while the picker is open so 200ms streaming
	// session flushes never re-render Studio's top sidebar actions.
	const projects = useMemo(
		() =>
			pickerOpen ? collectProjectFolders(useSessionStore.getState().sessions, savedFolders) : [],
		[pickerOpen, savedFolders]
	);

	const filteredProjects = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return projects;
		return projects.filter(
			(p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
		);
	}, [projects, query]);

	const pickableIds = usePickableProviderIds();
	const installedClis = useMemo(() => {
		const pickableSet = new Set<string>(pickableIds);
		const list = availableAgents
			.filter(
				(a) =>
					a.available &&
					a.id !== 'terminal' &&
					!a.id.startsWith('__') &&
					(pickableSet.has(a.id) || a.id === savedDefaultCli)
			)
			.map((a) => a.id as ToolType);
		if (list.length > 0) return list;
		if (agentsDetected) return [];
		return savedDefaultCli ? [savedDefaultCli] : (['claude-code'] as ToolType[]);
	}, [availableAgents, agentsDetected, pickableIds, savedDefaultCli]);

	const effectiveDefaultCli = useMemo(
		() => resolveDefaultConversationProvider(savedDefaultCli, availableAgents, agentsDetected),
		[savedDefaultCli, availableAgents, agentsDetected]
	);

	// Reset filter when the popover opens (never when async CLI detection finishes).
	useEffect(() => {
		if (!pickerOpen) return;
		setQuery('');
		setHighlightedIndex(0);
		setCliMenuOpen(false);
	}, [pickerOpen]);

	// Focus the filter input only when `pickerOpen` transitions to true (keyed
	// on `[pickerOpen]` so StrictMode double-renders and closing the Default CLI
	// menu with Escape never drop or steal focus).
	useLayoutEffect(() => {
		if (pickerOpen) {
			filterInputRef.current?.focus();
		}
	}, [pickerOpen]);

	// Detect CLIs lazily when the picker opens.
	useEffect(() => {
		if (!pickerOpen || agentsDetected) return;
		void refreshAgents().catch((error) => {
			logger.warn('[StudioSidebarTopActions] Failed to refresh agents:', undefined, error);
		});
	}, [pickerOpen, agentsDetected, refreshAgents]);

	// Close on outside click or Escape (restoring focus to trigger on Escape).
	useEventListener(
		'mousedown',
		(e) => {
			if (!containerRef.current?.contains(e.target as Node)) {
				setPickerOpen(false);
				setCliMenuOpen(false);
			}
		},
		{ target: document, enabled: pickerOpen }
	);
	useEventListener(
		'keydown',
		(e) => {
			if ((e as KeyboardEvent).key === 'Escape') {
				e.stopPropagation();
				if (cliMenuOpen) {
					setCliMenuOpen(false);
					defaultCliBtnRef.current?.focus();
				} else {
					setPickerOpen(false);
					newThreadBtnRef.current?.focus();
				}
			}
		},
		{ target: document, enabled: pickerOpen, capture: true }
	);

	const launchThreadInFolder = useCallback(
		async (folderPath: string) => {
			if (creating) return;
			setCreating(true);
			try {
				setPickerOpen(false);
				setCliMenuOpen(false);
				await createQuickConversation({
					workingDir: folderPath,
					provider: effectiveDefaultCli ?? undefined,
					onFocusComposer: focusComposerTextarea,
					registerNewSession: windowCtx?.registerNewSession,
					isOwnedHere: windowCtx ? (id) => !windowCtx.getSessionWindow(id) : undefined,
				});
			} finally {
				setCreating(false);
			}
		},
		[creating, effectiveDefaultCli, windowCtx]
	);

	const handleChooseFolder = useCallback(async () => {
		const picked = await pickDirectory({
			title: 'Choose Project Folder for New Thread',
			startPath: projects[0]?.path,
		});
		if (picked) {
			await launchThreadInFolder(picked);
		}
	}, [projects, launchThreadInFolder]);

	const startAgent = useCallback(() => {
		setPickerOpen(false);
		onNewAgent();
	}, [onNewAgent]);

	const handleFilterKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLInputElement>) => {
			if (isImeComposing(e)) return;
			const totalOptions = filteredProjects.length + 2; // "Choose folder…" and "New agent…"
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				setHighlightedIndex((idx) => (idx + 1) % totalOptions);
			} else if (e.key === 'ArrowUp') {
				e.preventDefault();
				setHighlightedIndex((idx) => (idx - 1 + totalOptions) % totalOptions);
			} else if (e.key === 'Enter') {
				e.preventDefault();
				const pickedProject = filteredProjects[highlightedIndex];
				if (pickedProject) {
					void launchThreadInFolder(pickedProject.path);
				} else if (highlightedIndex === filteredProjects.length + 1) {
					startAgent();
				} else {
					void handleChooseFolder();
				}
			}
		},
		[filteredProjects, highlightedIndex, launchThreadInFolder, handleChooseFolder, startAgent]
	);

	return (
		<div ref={containerRef} data-studio-sidebar-actions>
			<button
				ref={newThreadBtnRef}
				type="button"
				onClick={() => setPickerOpen((v) => !v)}
				aria-haspopup="dialog"
				aria-expanded={pickerOpen}
				data-studio-new-thread-button
				data-studio-sidebar-action
			>
				<PenSquare size={16} aria-hidden="true" />
				<span>New thread</span>
			</button>
			<div>
				<button
					type="button"
					onClick={onSearch}
					title="Search threads and agents"
					aria-label="Search threads and agents"
					data-studio-sidebar-action
				>
					<Search size={16} aria-hidden="true" />
					<span>Search</span>
				</button>
				<button
					type="button"
					data-studio-unread-filter
					aria-pressed={showUnreadOnly}
					onClick={onToggleUnreadOnly}
					title={`${
						showUnreadOnly
							? 'Show every row'
							: hasNews
								? 'There is news. Show only what is unread, working or failed'
								: 'Show only what is unread, working or failed'
					}${shortcutSuffix(unreadOnlyKeys)}`}
					aria-label={`Only unread, working or failed${hasNews ? ', there is news' : ''}`}
				>
					<Bell size={15} aria-hidden="true" />
					{hasNews && !showUnreadOnly && <i aria-hidden="true" />}
					{showUnreadOnly && <span>Unread only</span>}
				</button>
			</div>

			{pickerOpen && (
				<div
					role="dialog"
					aria-label="New thread project picker"
					data-studio-new-thread-popover
					className="absolute left-3 right-3 top-[2.35rem] z-50 rounded-lg overflow-hidden"
					style={{ ...elevatedSurfaceStyle(theme) }}
				>
					<div className="px-2.5 py-2 border-b" style={{ borderColor: theme.colors.border }}>
						<input
							ref={filterInputRef}
							type="text"
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
								setHighlightedIndex(0);
							}}
							onKeyDown={handleFilterKeyDown}
							placeholder="Pick a project folder…"
							aria-label="Filter projects"
							className="w-full px-2 py-1 text-xs rounded border bg-transparent outline-none"
							style={{
								color: theme.colors.textMain,
								borderColor: theme.colors.border,
							}}
						/>
					</div>

					<div ref={optionsRef} className="max-h-56 overflow-y-auto scrollbar-thin py-1">
						{filteredProjects.length === 0 && (
							<div className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
								{projects.length === 0
									? 'No recent projects yet - choose a folder below.'
									: 'No matching projects.'}
							</div>
						)}

						{filteredProjects.map((project, index) => {
							const isHighlighted = index === highlightedIndex;
							const parentDir = getParentDir(project.path);
							const Icon = project.isWorktree ? GitBranch : Folder;
							return (
								<button
									key={project.key}
									type="button"
									{...revealActiveProps(isHighlighted)}
									data-studio-project-option={project.name}
									onMouseEnter={() => setHighlightedIndex(index)}
									onClick={() => void launchThreadInFolder(project.path)}
									className="w-full px-2.5 py-1.5 text-left flex items-center gap-2 transition-colors"
									style={{
										color: theme.colors.textMain,
										backgroundColor: isHighlighted ? `${theme.colors.textMain}12` : undefined,
									}}
									title={project.path}
								>
									<Icon className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
									<span className="min-w-0 flex-1 flex flex-col">
										<span className="text-xs font-medium truncate">{project.name}</span>
										{parentDir && (
											<span className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
												{project.isWorktree && 'Worktree · '}
												{truncatePath(parentDir, 34)
													.split(/(?<=[\\/])/)
													.map((part, i) => (
														<Fragment key={i}>
															{part}
															<wbr />
														</Fragment>
													))}
											</span>
										)}
									</span>
									{project.threadCount > 0 && (
										<span
											className="text-2xs tabular-nums shrink-0"
											style={{ color: theme.colors.textDim }}
										>
											{project.threadCount}
										</span>
									)}
								</button>
							);
						})}

						<button
							type="button"
							data-studio-choose-folder
							{...revealActiveProps(highlightedIndex === filteredProjects.length)}
							onMouseEnter={() => setHighlightedIndex(filteredProjects.length)}
							onClick={() => void handleChooseFolder()}
							className="w-full px-2.5 py-1.5 text-left flex items-center gap-2 text-xs font-medium border-t mt-1 pt-2 transition-colors"
							style={{
								color: theme.colors.textMain,
								borderColor: theme.colors.border,
								backgroundColor:
									highlightedIndex === filteredProjects.length
										? `${theme.colors.textMain}12`
										: undefined,
							}}
						>
							<FolderPlus
								className="w-3.5 h-3.5 shrink-0"
								style={{ color: theme.colors.textDim }}
							/>
							<span>Choose folder…</span>
						</button>
						<button
							type="button"
							data-studio-new-agent
							{...revealActiveProps(highlightedIndex === filteredProjects.length + 1)}
							onMouseEnter={() => setHighlightedIndex(filteredProjects.length + 1)}
							onClick={startAgent}
							className="w-full px-2.5 py-1.5 text-left flex items-center gap-2 text-xs font-medium transition-colors"
							style={{
								color: theme.colors.textMain,
								backgroundColor:
									highlightedIndex === filteredProjects.length + 1
										? `${theme.colors.textMain}12`
										: undefined,
							}}
							title="An agent keeps many chats under one name and setup"
						>
							<Bot className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
							<span>New agent…</span>
						</button>
					</div>

					{/* Compact Default CLI footer so you never hunt through Settings */}
					<div
						data-studio-menu-muted
						className="px-2.5 py-1.5 border-t flex items-center justify-between gap-2 text-xs-plus"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					>
						<span className="shrink-0">Default CLI</span>
						<button
							ref={defaultCliBtnRef}
							type="button"
							data-studio-default-cli-toggle
							data-studio-hover-btn
							disabled={installedClis.length === 0}
							onClick={() => setCliMenuOpen((v) => !v)}
							className="flex items-center gap-1 px-1.5 py-0.5 rounded transition-colors min-w-0 disabled:opacity-50"
							style={{ color: theme.colors.textMain }}
						>
							<Terminal className="w-3 h-3 shrink-0 opacity-70" />
							<span className="truncate font-medium">
								{effectiveDefaultCli ? getAgentDisplayName(effectiveDefaultCli) : 'None detected'}
							</span>
							{installedClis.length > 0 && (
								<ChevronDown
									className={`w-3 h-3 shrink-0 opacity-60 transition-transform ${cliMenuOpen ? 'rotate-180' : ''}`}
								/>
							)}
						</button>
					</div>

					{cliMenuOpen && installedClis.length > 0 && (
						<div
							className="border-t py-1 max-h-60 overflow-y-auto scrollbar-thin"
							style={{ borderColor: theme.colors.border }}
							data-studio-default-cli-list
						>
							{installedClis.map((cliId) => {
								const selected = cliId === effectiveDefaultCli;
								return (
									<button
										key={cliId}
										type="button"
										onClick={() => {
											setDefaultCli(cliId);
											setCliMenuOpen(false);
										}}
										className="w-full px-3 py-1 text-left flex items-center gap-2 text-xs transition-colors"
										style={{
											color: selected ? theme.colors.accent : theme.colors.textMain,
										}}
									>
										<span className="w-3 h-3 flex items-center justify-center shrink-0">
											{selected && <Check className="w-3 h-3" />}
										</span>
										<span className="truncate">{getAgentDisplayName(cliId)}</span>
									</button>
								);
							})}
						</div>
					)}
				</div>
			)}
		</div>
	);
});
