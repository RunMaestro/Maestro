import React, { memo } from 'react';
import type { MutableRefObject } from 'react';
import { Bot, File, Folder, MessageSquare, Users } from 'lucide-react';
import type { Theme } from '../../../types';
import {
	buildMentionAccept,
	MENTION_CATEGORY_CYCLE,
	type MentionCategory,
	type MentionPickerItem,
} from '../../../hooks/input/useMentionPicker';
import { getAgentIcon } from '../../../constants/agentIcons';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { AgentModePill } from '../../SessionList/AgentModePill';
import { selectSessionById, useSessionStore } from '../../../stores/sessionStore';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { isConversationSession } from '../../../utils/studioThreads';
import { isSessionRemote } from '../../../utils/sessionHelpers';
import { ComposerPopoverFrame, ComposerPopoverRow } from './ComposerPopoverFrame';

interface AtMentionPopoverProps {
	isOpen: boolean;
	isTerminalMode: boolean;
	/** Unified picker rows for the active category. */
	items: MentionPickerItem[];
	/** Per-category totals for the category bar labels. */
	counts?: Record<MentionCategory, number>;
	/** Active filter scope. */
	category: MentionCategory;
	setCategory?: (category: MentionCategory) => void;
	selectedIndex: number;
	filter: string;
	startIndex: number;
	inputValue: string;
	itemRefs: MutableRefObject<(HTMLButtonElement | null)[]>;
	theme: Theme;
	setInputValue: (value: string) => void;
	setOpen?: (open: boolean) => void;
	setFilter?: (filter: string) => void;
	setStartIndex?: (index: number) => void;
	setSelectedIndex?: (index: number) => void;
	inputRef: React.RefObject<HTMLTextAreaElement>;
	/**
	 * Show the All/Files/Directories/Agents category bar. Defaults to true (InputArea's
	 * behavior, unchanged). A caller that locks `category` to a single scope with no
	 * `setCategory` (Group Chat, which has no file mentions) passes `false` so the bar
	 * doesn't show three permanently-empty, non-functional tabs.
	 */
	showCategoryBar?: boolean;
}

/** Human labels for the category bar segments. */
const CATEGORY_LABELS: Record<MentionCategory, string> = {
	all: 'All',
	files: 'Files',
	directories: 'Directories',
	agents: 'Agents',
};

/** Empty-state copy per category. */
const EMPTY_LABELS: Record<MentionCategory, string> = {
	all: 'No matches',
	files: 'No files',
	directories: 'No directories',
	agents: 'No agents available',
};

/**
 * Guidance shown for the Agents category when there are genuinely no other
 * agents to consult (empty filter + zero rows), rather than a filter miss.
 */
const NO_OTHER_AGENTS_LABEL =
	'No other agents available - open another agent in the Left Bar to consult it.';

/**
 * An agent row's mode: the target agent's own `LOCAL` / `REMOTE` / `HOSTED` pill, the one the Left
 * Bar and header draw for it, so the picker shows mode exactly as they do.
 */
const MentionAgentModePill = memo(function MentionAgentModePill({
	theme,
	sessionId,
}: {
	theme: Theme;
	sessionId: string;
}) {
	const session = useSessionStore(selectSessionById(sessionId));
	return session ? <AgentModePill theme={theme} session={session} /> : null;
});

/** Studio: a thread and an agent look and read here as they do in the Left Bar. */
const StudioMentionKind = memo(function StudioMentionKind({
	theme,
	sessionId,
	part,
}: {
	theme: Theme;
	sessionId: string | undefined;
	part: 'icon' | 'word';
}) {
	const session = useSessionStore((s) => (sessionId ? selectSessionById(sessionId)(s) : undefined));
	const thread = isConversationSession(session);
	if (part === 'icon') {
		const Icon = thread ? MessageSquare : Bot;
		return <Icon className="w-3.5 h-3.5 flex-shrink-0" style={{ color: theme.colors.textDim }} />;
	}
	return (
		<>
			{session && isSessionRemote(session) && <AgentModePill theme={theme} session={session} />}
			<span className="text-2xs flex-shrink-0" style={{ color: theme.colors.textDim }}>
				{thread ? 'thread' : 'agent'}
			</span>
		</>
	);
});

const ZERO_COUNTS: Record<MentionCategory, number> = {
	all: 0,
	files: 0,
	directories: 0,
	agents: 0,
};

export const AtMentionPopover = memo(function AtMentionPopover({
	isOpen,
	isTerminalMode,
	items,
	counts,
	category,
	setCategory,
	selectedIndex,
	filter,
	startIndex,
	inputValue,
	itemRefs,
	theme,
	setInputValue,
	setOpen,
	setFilter,
	setStartIndex,
	setSelectedIndex,
	inputRef,
	showCategoryBar = true,
}: AtMentionPopoverProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	// The picker stays mounted while open (even with zero rows) so the category
	// bar and empty-state row remain visible - it never silently collapses.
	if (!isOpen || isTerminalMode) {
		return null;
	}

	const safeCounts = counts ?? ZERO_COUNTS;

	const acceptItem = (item: MentionPickerItem) => {
		const accept = buildMentionAccept(inputValue, startIndex, filter, item);
		setInputValue(accept.value);
		if (accept.keepOpen) {
			// Directory drill-in: keep the picker open and re-filter inside it.
			setFilter?.(accept.nextFilter);
			setSelectedIndex?.(0);
		} else {
			setOpen?.(false);
			setFilter?.('');
			setStartIndex?.(-1);
		}
		inputRef.current?.focus();
		// Land the caret right after the inserted token (past its trailing space)
		// so the user keeps typing seamlessly instead of the caret jumping to the
		// end of the whole field on a mid-text insertion. Deferred to a frame so it
		// runs after the controlled value commits.
		requestAnimationFrame(() => {
			const el = inputRef.current;
			if (el) el.selectionStart = el.selectionEnd = accept.caretPos;
		});
	};

	const selectCategory = (next: MentionCategory) => {
		setCategory?.(next);
		setSelectedIndex?.(0);
		inputRef.current?.focus();
	};

	// Distinguish "no other agents exist" (empty filter + zero rows -> actionable
	// guidance) from a plain filter miss.
	const emptyLabel = studio
		? filter
			? `Nothing matches "${filter}"`
			: 'Nothing here yet'
		: category === 'agents' && !filter
			? NO_OTHER_AGENTS_LABEL
			: EMPTY_LABELS[category];

	return (
		<ComposerPopoverFrame
			theme={theme}
			className="left-4 right-4 mb-1 z-50 select-none"
			listClassName="overflow-y-auto max-h-[max(84px,min(14rem,calc(var(--maestro-viewport-height,100dvh)-var(--maestro-top-inset,0px)-265px)))] sm:max-h-56 scrollbar-thin"
			header={
				showCategoryBar && (
					<div
						className="flex items-stretch border-b text-xs"
						style={{ borderColor: theme.colors.border }}
					>
						{MENTION_CATEGORY_CYCLE.map((cat) => {
							const isActive = cat === category;
							return (
								<button
									type="button"
									key={cat}
									onClick={() => selectCategory(cat)}
									className="flex-1 px-2 min-h-[40px] sm:min-h-0 py-1.5 flex items-center justify-center gap-1 transition-colors"
									style={{
										backgroundColor: isActive ? theme.colors.bgActivity : 'transparent',
										color: isActive ? theme.colors.textMain : theme.colors.textDim,
										fontWeight: isActive ? 600 : 400,
										borderBottom: isActive
											? `2px solid ${theme.colors.accent}`
											: '2px solid transparent',
									}}
								>
									<span>
										{studio && cat === 'agents' ? 'Threads and agents' : CATEGORY_LABELS[cat]}
									</span>
									<span
										className="text-2xs px-1 rounded"
										style={{
											backgroundColor: isActive ? `${theme.colors.accent}30` : 'transparent',
											color: isActive ? theme.colors.accent : theme.colors.textDim,
											opacity: safeCounts[cat] === 0 ? 0.4 : 1,
										}}
									>
										{safeCounts[cat]}
									</span>
								</button>
							);
						})}
					</div>
				)
			}
		>
			{items.length === 0 ? (
				<div
					className="px-3 py-3 text-sm italic text-center"
					style={{ color: theme.colors.textDim }}
				>
					{emptyLabel}
					{filter && !studio && <span className="opacity-70"> matching &quot;{filter}&quot;</span>}
				</div>
			) : (
				items.map((item, idx) => {
					const isSelected = idx === selectedIndex;

					// Agent or group row (positive discriminant narrows to the
					// agent-suggestion shape, exposing toolType/displayText).
					if (item.kind === 'agent' || item.kind === 'group') {
						const isGroup = item.kind === 'group';
						return (
							<ComposerPopoverRow
								key={`${item.kind}-${item.value}-${idx}`}
								buttonRef={(el) => (itemRefs.current[idx] = el)}
								theme={theme}
								isSelected={isSelected}
								className="px-3 min-h-[44px] sm:min-h-0 py-2 text-sm flex items-center gap-2"
								onClick={() => acceptItem(item)}
								onMouseEnter={() => setSelectedIndex?.(idx)}
							>
								{isGroup ? (
									<Users
										className="w-3.5 h-3.5 flex-shrink-0"
										style={{ color: theme.colors.accent }}
									/>
								) : studio ? (
									<StudioMentionKind theme={theme} sessionId={item.targetSessionId} part="icon" />
								) : (
									<span className="w-4 flex-shrink-0 text-center leading-none">
										{getAgentIcon(item.toolType ?? '')}
									</span>
								)}
								<span className="flex-1 truncate font-medium" title={item.displayText}>
									{item.displayText}
								</span>
								{!isGroup && !studio && item.targetSessionId && (
									<MentionAgentModePill theme={theme} sessionId={item.targetSessionId} />
								)}
								{!isGroup && !studio && item.toolType && (
									<span className="text-2xs opacity-50 flex-shrink-0">
										{getAgentDisplayName(item.toolType)}
									</span>
								)}
								{/* Groups expand into their members on accept, so say how many
								    agents the row is about to insert. */}
								{isGroup && (
									<span className="text-2xs opacity-50 flex-shrink-0">
										{item.memberSessionIds?.length ?? 0}{' '}
										{item.memberSessionIds?.length === 1 ? 'agent' : 'agents'}
									</span>
								)}
								{studio && !isGroup ? (
									<StudioMentionKind theme={theme} sessionId={item.targetSessionId} part="word" />
								) : (
									<span
										className="text-3xs px-1 py-0.5 rounded flex-shrink-0 uppercase tracking-wide"
										style={{
											backgroundColor: isGroup
												? `${theme.colors.accent}30`
												: `${theme.colors.textDim}25`,
											color: isGroup ? theme.colors.accent : theme.colors.textDim,
										}}
									>
										{isGroup ? 'group' : 'agent'}
									</span>
								)}
							</ComposerPopoverRow>
						);
					}

					// File or directory row (positive discriminant narrows to the
					// file-suggestion shape, exposing fullPath/source).
					if (item.kind === 'file' || item.kind === 'directory') {
						const IconComponent = item.kind === 'directory' ? Folder : File;
						return (
							<ComposerPopoverRow
								key={`${item.kind}-${item.value}-${idx}`}
								buttonRef={(el) => (itemRefs.current[idx] = el)}
								theme={theme}
								isSelected={isSelected}
								className="px-3 min-h-[44px] sm:min-h-0 py-2 text-sm font-mono flex items-center gap-2"
								onClick={() => acceptItem(item)}
								onMouseEnter={() => setSelectedIndex?.(idx)}
							>
								<IconComponent
									className="w-3.5 h-3.5 flex-shrink-0"
									style={{
										color: item.kind === 'directory' ? theme.colors.warning : theme.colors.textDim,
									}}
								/>
								<span className="flex-1 truncate" title={item.fullPath}>
									{item.fullPath}
								</span>
								{item.source === 'autorun' && (
									<span
										className="text-3xs px-1 py-0.5 rounded flex-shrink-0"
										style={{
											backgroundColor: `${theme.colors.accent}30`,
											color: theme.colors.accent,
										}}
									>
										Auto Run
									</span>
								)}
								<span className="text-2xs opacity-40 flex-shrink-0">
									{item.kind === 'directory' ? 'folder' : 'file'}
								</span>
							</ComposerPopoverRow>
						);
					}

					return null;
				})
			)}
		</ComposerPopoverFrame>
	);
});
