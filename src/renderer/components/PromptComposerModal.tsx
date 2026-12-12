import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	X,
	PenLine,
	Send,
	ImageIcon,
	History,
	Eye,
	Keyboard,
	Brain,
	Pin,
	Users,
	File,
	Folder,
	Maximize2,
	Minimize2,
} from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import type { Theme, ThinkingMode, Session, Group } from '../types';
import { useModalLayer } from '../hooks/ui/useModalLayer';
import { useResizableModal } from '../hooks/ui/useResizableModal';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { CrewSquadDraftPicker } from './Crew/CrewSquadDraftPicker';
import { useCrewStore } from '../stores/crewStore';
import { useSettingsStore } from '../stores/settingsStore';
import { computeCrewWorkspaceHash, useResolvedCrewWorkspaceHash } from '../utils/crewWorkspaceHash';
import { isSessionRemote } from '../utils/sessionHelpers';
import { estimateTokenCount } from '../../shared/formatters';
import { getReadOnlyModeLabel, getReadOnlyModeTooltip } from '../../shared/agentMetadata';
import {
	formatShortcutKeys,
	formatEnterToSend,
	formatEnterToSendTooltip,
} from '../utils/shortcutFormatter';
import {
	normalizeMentionName,
	getMentionNameForContext,
	formatGroupMentionExpansion,
} from '../utils/participantColors';
import { formatFileMention } from '../../shared/mentionPatterns';
import { useAtMentionCompletion } from '../hooks/input/useAtMentionCompletion';
import { useModalStore } from '../stores/modalStore';
import { ResizeHandles } from './ui/ResizeHandles';
import { displayImageSrc } from '../utils/sessionImageSrc';
import { isImeComposing } from '../utils/ime';
import { pasteTextWithoutBlankLineEdges } from '../utils/pasteText';

const EMPTY_STAGED_IMAGES: string[] = [];

/** Union type for items shown in the @ mention dropdown */
type MentionItem =
	| { type: 'agent'; name: string; mentionName: string; agentId: string; sessionId: string }
	| {
			type: 'group';
			group: Group;
			mentionName: string;
			memberCount: number;
			/** Insert-ready expansion: every member's `@name` token (see `formatGroupMentionExpansion`). */
			memberMentions: string;
	  }
	| {
			type: 'file';
			fileType: 'file' | 'folder';
			displayText: string;
			fullPath: string;
			source?: 'project' | 'autorun';
	  };

interface PromptComposerModalProps {
	isOpen: boolean;
	onClose: () => void;
	theme: Theme;
	initialValue: string;
	onSubmit: (value: string) => void;
	onSend: (value: string) => void;
	sessionName?: string;
	// Image attachment props
	stagedImages?: string[];
	setStagedImages?: React.Dispatch<React.SetStateAction<string[]>>;
	onImageAttachBlocked?: () => void;
	onOpenLightbox?: (image: string, contextImages?: string[], source?: 'staged' | 'history') => void;
	// Bottom bar toggles
	tabSaveToHistory?: boolean;
	onToggleTabSaveToHistory?: () => void;
	tabReadOnlyMode?: boolean;
	onToggleTabReadOnlyMode?: () => void;
	agentId?: string;
	tabShowThinking?: ThinkingMode;
	onToggleTabShowThinking?: () => void;
	supportsThinking?: boolean;
	enterToSend?: boolean;
	onToggleEnterToSend?: () => void;
	// @mention autocomplete
	activeSession?: Session | null;
	sessions?: Session[];
	groups?: Group[];
}

export function PromptComposerModal({
	isOpen,
	onClose,
	theme,
	initialValue,
	onSubmit,
	onSend,
	sessionName = 'Claude',
	stagedImages = EMPTY_STAGED_IMAGES,
	setStagedImages,
	onImageAttachBlocked,
	onOpenLightbox,
	tabSaveToHistory = false,
	onToggleTabSaveToHistory,
	tabReadOnlyMode = false,
	onToggleTabReadOnlyMode,
	agentId,
	tabShowThinking = 'off',
	onToggleTabShowThinking,
	supportsThinking = false,
	enterToSend = false,
	onToggleEnterToSend,
	activeSession,
	sessions,
	groups,
}: PromptComposerModalProps) {
	const [value, setValue] = useState('');
	// Full-screen state lives in the modal store so the open-composer hotkey can
	// cycle sizes while the modal is open (see cyclePromptComposer in modalStore).
	const isFullscreen = useModalStore((s) => s.promptComposerFullscreen);
	const toggleFullscreen = useModalStore((s) => s.togglePromptComposerFullscreen);
	const [showMentions, setShowMentions] = useState(false);
	const [mentionFilter, setMentionFilter] = useState('');
	const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const mentionListRef = useRef<HTMLDivElement>(null);
	const selectedMentionRef = useRef<HTMLButtonElement>(null);
	const hasAgentMentions = sessions != null && sessions.length > 0;
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const composerWorkspacePath = activeSession?.cwd || activeSession?.projectRoot || null;
	const composerWorkspaceScopeKey = activeSession
		? `${activeSession.id}::${composerWorkspacePath ?? ''}`
		: '';
	const composerSessionIsRemote = isSessionRemote(activeSession);
	const { hash: resolvedComposerWorkspaceHash } = useResolvedCrewWorkspaceHash({
		path: composerWorkspacePath,
		isRemote: composerSessionIsRemote,
		enabled: crewEnabled && isOpen && Boolean(activeSession),
	});
	const composerWorkspaceHash = resolvedComposerWorkspaceHash ?? null;
	const mountedRef = useRef(true);
	const isOpenRef = useRef(isOpen);
	isOpenRef.current = isOpen;
	const composerScopeKeyRef = useRef(composerWorkspaceScopeKey);
	composerScopeKeyRef.current = composerWorkspaceScopeKey;
	const pendingSendRef = useRef(false);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			pendingSendRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (!isOpen) {
			pendingSendRef.current = false;
		}
	}, [isOpen]);

	// Invalidate any stale or in-flight shared squad draft when the recipient session/workspace changes.
	const prevComposerScopeRef = useRef<string>(composerWorkspaceScopeKey);
	useEffect(() => {
		if (prevComposerScopeRef.current === composerWorkspaceScopeKey) return;
		prevComposerScopeRef.current = composerWorkspaceScopeKey;
		if (crewEnabled && isOpen && activeSession) {
			useCrewStore.getState().clearActiveDraft();
		}
	}, [crewEnabled, isOpen, activeSession, composerWorkspaceScopeKey]);

	// File @mention completion (same as InputArea)
	const { getSuggestions: getFileSuggestions } = useAtMentionCompletion(activeSession ?? null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const onSubmitRef = useRef(onSubmit);
	onSubmitRef.current = onSubmit;
	const onSendRef = useRef(onSend);
	onSendRef.current = onSend;
	const valueRef = useRef(value);
	valueRef.current = value;
	const showMentionsRef = useRef(showMentions);
	showMentionsRef.current = showMentions;

	// Sync value when the modal opens. While open, the composer owns the
	// value and syncs each edit back to the parent via onSubmit.
	// Excluding initialValue prevents parent draft updates from overwriting edits.
	useEffect(() => {
		if (isOpen) {
			setValue(initialValue);
			setShowMentions(false);
		}
	}, [isOpen]);

	// Focus textarea when modal opens
	useEffect(() => {
		if (isOpen && textareaRef.current) {
			textareaRef.current.focus();
			// Move cursor to end
			textareaRef.current.selectionStart = textareaRef.current.value.length;
			textareaRef.current.selectionEnd = textareaRef.current.value.length;
		}
	}, [isOpen]);

	// Register with layer stack for Escape handling
	useModalLayer(
		MODAL_PRIORITIES.PROMPT_COMPOSER,
		undefined,
		() => {
			// If mention dropdown is open, close it instead of the modal
			if (showMentionsRef.current) {
				setShowMentions(false);
				return;
			}
			// Save the current value back before closing
			onSubmitRef.current(valueRef.current);
			onCloseRef.current();
		},
		{ enabled: isOpen }
	);

	// Build agent/group mentionable items (group chat mode)
	const agentMentionItems = useMemo(() => {
		if (!sessions) return [];
		const items: MentionItem[] = [];
		const sessionNamesForMentions = sessions
			.filter((s) => s.toolType !== 'terminal')
			.map((s) => s.name);
		if (groups) {
			for (const group of groups) {
				const members = sessions.filter((s) => s.groupId === group.id && s.toolType !== 'terminal');
				if (members.length > 0) {
					items.push({
						type: 'group',
						group,
						mentionName: normalizeMentionName(group.name),
						memberCount: members.length,
						memberMentions: formatGroupMentionExpansion(
							members.map((m) => m.name),
							sessionNamesForMentions
						),
					});
				}
			}
		}
		for (const s of sessions) {
			if (s.toolType !== 'terminal') {
				items.push({
					type: 'agent',
					name: s.name,
					mentionName: getMentionNameForContext(s.name, sessionNamesForMentions),
					agentId: s.toolType,
					sessionId: s.id,
				});
			}
		}
		return items;
	}, [sessions, groups]);

	// Filtered mentions: file suggestions (agent chat) OR agent/group suggestions (group chat)
	const filteredMentions = useMemo(() => {
		// Group chat mode: show agent/group mentions only
		if (hasAgentMentions) {
			if (!mentionFilter) return agentMentionItems;
			const filterLower = mentionFilter.toLowerCase();
			return agentMentionItems.filter((item) => {
				if (item.type === 'group') {
					return (
						item.group.name.toLowerCase().includes(filterLower) ||
						item.mentionName.toLowerCase().includes(filterLower)
					);
				}
				if (item.type === 'agent') {
					return (
						item.name.toLowerCase().includes(filterLower) ||
						item.mentionName.toLowerCase().includes(filterLower)
					);
				}
				return false;
			});
		}

		// Agent chat mode: show file suggestions only
		const fileSuggestions = getFileSuggestions(mentionFilter);
		return fileSuggestions.map(
			(s): MentionItem => ({
				type: 'file',
				fileType: s.type,
				displayText: s.displayText,
				fullPath: s.fullPath,
				source: s.source,
			})
		);
	}, [mentionFilter, getFileSuggestions, hasAgentMentions, agentMentionItems]);

	// Scroll selected mention into view
	useEffect(() => {
		if (showMentions) {
			requestAnimationFrame(() => {
				if (selectedMentionRef.current) {
					selectedMentionRef.current.scrollIntoView({
						block: 'nearest',
						behavior: 'smooth',
					});
				}
			});
		}
	}, [selectedMentionIndex, showMentions]);

	const insertMention = useCallback(
		(item: MentionItem) => {
			const lastAtIndex = value.lastIndexOf('@');
			const prefix = value.slice(0, lastAtIndex);
			let insertion: string;
			if (item.type === 'group') {
				insertion = item.memberMentions;
			} else if (item.type === 'file') {
				insertion = `${formatFileMention(item.fullPath)} `;
			} else {
				insertion = `@${item.mentionName} `;
			}
			const newValue = prefix + insertion;
			setValue(newValue);
			// Persist the draft so the mention survives an abrupt modal close
			onSubmitRef.current(newValue);
			setShowMentions(false);
			textareaRef.current?.focus();
		},
		[value]
	);

	const handleValueChange = useCallback((newValue: string) => {
		setValue(newValue);
		// Sync every keystroke to parent so the composer is transparent -
		// typing here is equivalent to typing in the standard input box
		onSubmitRef.current(newValue);

		// Check for @mention trigger (cursor-aware, same as InputArea)
		const cursorPos = textareaRef.current?.selectionStart ?? newValue.length;
		const textBeforeCursor = newValue.substring(0, cursorPos);
		const lastAtIndex = textBeforeCursor.lastIndexOf('@');

		if (lastAtIndex === -1) {
			setShowMentions(false);
		} else {
			const isValidTrigger = lastAtIndex === 0 || /\s/.test(newValue[lastAtIndex - 1]);
			const textAfterAt = newValue.substring(lastAtIndex + 1, cursorPos);
			const hasSpaceAfterAt = textAfterAt.includes(' ');

			if (isValidTrigger && !hasSpaceAfterAt) {
				setShowMentions(true);
				setMentionFilter(textAfterAt);
				setSelectedMentionIndex(0);
			} else {
				setShowMentions(false);
			}
		}
	}, []);
	// Fullscreen and compact modes persist independent sizes so the pre-existing
	// Expand/Collapse toggle keeps switching between two distinct footprints even
	// after the user has manually resized one of them (a single shared key would
	// let the first manual resize permanently override the other mode's default).
	const promptComposerResizeKey = isFullscreen
		? 'prompt-composer-fullscreen'
		: 'prompt-composer-compact';
	const resizableModal = useResizableModal({
		resizeKey: promptComposerResizeKey,
		defaultSize: isFullscreen ? { width: 1200, height: 760 } : { width: 960, height: 680 },
		minSize: { width: 680, height: 440 },
		enabled: isOpen,
	});

	if (!isOpen) return null;

	const handleSend = () => {
		if (!value.trim() || pendingSendRef.current) return;

		const finishSend = (resolvedHash: string | null, hadWorkspacePath: boolean) => {
			// Verify shared Crew draft ownership before direct send consumes activeDraft.
			if (crewEnabled && activeSession) {
				const crewState = useCrewStore.getState();
				const draft = crewState.activeDraft;
				if (draft?.workspaceHash) {
					if (hadWorkspacePath && !resolvedHash) {
						// Ownership could not be verified: keep the modal open and preserve the draft
						// rather than silently discarding the squad selection and sending without Crew.
						return;
					}
					if (!resolvedHash || draft.workspaceHash !== resolvedHash) {
						crewState.clearActiveDraft();
					}
				}
			}
			onSendRef.current(valueRef.current);
			onCloseRef.current();
		};

		// If a workspace-bound draft is present while the expanded composer's canonical
		// workspace hash is still resolving, await resolution before deciding ownership
		// instead of silently clearing a valid matching draft.
		if (crewEnabled && activeSession) {
			const draft = useCrewStore.getState().activeDraft;
			if (draft?.workspaceHash && !composerWorkspaceHash && composerWorkspacePath) {
				const sendScopeKey = composerWorkspaceScopeKey;
				pendingSendRef.current = true;
				void computeCrewWorkspaceHash(composerWorkspacePath, undefined, {
					resolveOnHost: !composerSessionIsRemote,
				})
					.then((resolved) => {
						if (!mountedRef.current || !isOpenRef.current) return;
						if (composerScopeKeyRef.current !== sendScopeKey) return;
						finishSend(resolved ?? null, true);
					})
					.catch(() => {
						// Preserve draft and keep modal open on resolution failure.
					})
					.finally(() => {
						pendingSendRef.current = false;
					});
				return;
			}
		}

		finishSend(composerWorkspaceHash, Boolean(composerWorkspacePath));
	};

	const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === 'Enter' && isImeComposing(e)) return;
		// Handle mention dropdown navigation
		if (showMentions && filteredMentions.length > 0) {
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				setSelectedMentionIndex((prev) => (prev < filteredMentions.length - 1 ? prev + 1 : 0));
				return;
			}
			if (e.key === 'ArrowUp') {
				e.preventDefault();
				setSelectedMentionIndex((prev) => (prev > 0 ? prev - 1 : filteredMentions.length - 1));
				return;
			}
			if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
				e.preventDefault();
				insertMention(filteredMentions[selectedMentionIndex]);
				return;
			}
		}

		// Send the message. Honors the Expanded AI Interaction Mode setting passed in via `enterToSend`.
		// When enterToSend === true: plain Enter sends; Shift+Enter inserts newline.
		// When enterToSend === false: Cmd/Ctrl+Enter sends; plain Enter inserts newline.
		if (e.key === 'Enter') {
			if (enterToSend && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
				e.preventDefault();
				handleSend();
				return;
			}
			if (!enterToSend && (e.metaKey || e.ctrlKey)) {
				e.preventDefault();
				handleSend();
				return;
			}
		}

		// Tab key inserts a tab character instead of moving focus
		if (e.key === 'Tab') {
			e.preventDefault();
			const textarea = e.currentTarget;
			const start = textarea.selectionStart;
			const end = textarea.selectionEnd;
			const newValue = value.substring(0, start) + '\t' + value.substring(end);
			handleValueChange(newValue);
			// Restore cursor position after the tab
			requestAnimationFrame(() => {
				textarea.selectionStart = start + 1;
				textarea.selectionEnd = start + 1;
			});
			return;
		}

		// Cmd/Ctrl + Shift + L to open lightbox (if images are staged)
		if (e.key === 'l' && (e.metaKey || e.ctrlKey) && e.shiftKey) {
			e.preventDefault();
			if (stagedImages.length > 0 && onOpenLightbox) {
				onOpenLightbox(stagedImages[0], stagedImages, 'staged');
			}
			return;
		}

		// Cmd/Ctrl + S to toggle Save to History
		if (e.key === 's' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
			e.preventDefault();
			onToggleTabSaveToHistory?.();
			return;
		}

		// Cmd/Ctrl + R to toggle Read-only mode
		if (e.key === 'r' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
			e.preventDefault();
			onToggleTabReadOnlyMode?.();
			return;
		}
	};

	// Handle paste for images. A text paste loses only the blank lines around
	// it (no full trim: dictation tools append a trailing space on purpose).
	const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const items = e.clipboardData.items;
		const hasImage = Array.from(items).some((item) => item.type.startsWith('image/'));
		if (!hasImage) {
			pasteTextWithoutBlankLineEdges(e);
			return;
		}

		if (!setStagedImages) {
			if (hasImage) {
				e.preventDefault();
				onImageAttachBlocked?.();
			}
			return;
		}

		for (let i = 0; i < items.length; i++) {
			if (items[i].type.indexOf('image') !== -1) {
				e.preventDefault();
				const blob = items[i].getAsFile();
				if (blob) {
					const reader = new FileReader();
					reader.onload = (event) => {
						if (event.target?.result) {
							setStagedImages((prev) => [...prev, event.target!.result as string]);
						}
					};
					reader.readAsDataURL(blob);
				}
			}
		}
	};

	// Handle file input change for image attachment
	const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		if (!setStagedImages) return;

		const files = Array.from(e.target.files || []);
		files.forEach((file) => {
			const reader = new FileReader();
			reader.onload = (event) => {
				if (event.target?.result) {
					setStagedImages((prev) => [...prev, event.target!.result as string]);
				}
			};
			reader.readAsDataURL(file);
		});
		e.target.value = '';
	};

	const tokenCount = estimateTokenCount(value);

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center"
			style={{ backgroundColor: 'rgba(0,0,0,0.7)' }}
			onClick={() => {
				onSubmit(value);
				onClose();
			}}
		>
			<button
				type="button"
				className="absolute inset-0"
				tabIndex={-1}
				onClick={(e) => {
					e.stopPropagation();
					onSubmit(value);
					onClose();
				}}
				aria-label="Close prompt composer"
			/>
			<div
				ref={resizableModal.modalRef}
				className="relative z-10 shadow-2xl flex flex-col overflow-hidden rounded-xl border"
				onClick={(e) => e.stopPropagation()}
				style={{
					...resizableModal.style,
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
				data-modal-resize-key={promptComposerResizeKey}
			>
				<ResizeHandles
					onResizeStart={resizableModal.onResizeStart}
					accentColor={theme.colors.accent}
					onResetSize={resizableModal.onResetSize}
					canReset={resizableModal.canReset}
				/>

				{/* Header */}
				<div
					className="flex items-center justify-between px-4 py-3 border-b"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
				>
					<div className="flex items-center gap-2">
						<PenLine className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<span className="font-medium" style={{ color: theme.colors.textMain }}>
							Prompt Composer
						</span>
						<span className="text-sm opacity-60" style={{ color: theme.colors.textDim }}>
							- {sessionName}
						</span>
					</div>
					<div className="flex items-center gap-1">
						<GhostIconButton
							onClick={toggleFullscreen}
							padding="p-1.5"
							title={isFullscreen ? 'Collapse' : 'Expand to full screen'}
						>
							{isFullscreen ? (
								<Minimize2 className="w-5 h-5" style={{ color: theme.colors.textDim }} />
							) : (
								<Maximize2 className="w-5 h-5" style={{ color: theme.colors.textDim }} />
							)}
						</GhostIconButton>
						<GhostIconButton
							onClick={() => {
								onSubmit(value);
								onClose();
							}}
							padding="p-1.5"
							title="Close (Escape)"
						>
							<X className="w-5 h-5" style={{ color: theme.colors.textDim }} />
						</GhostIconButton>
					</div>
				</div>

				{/* Staged Images Thumbnails */}
				{stagedImages.length > 0 && (
					<div
						className="flex gap-2 px-4 py-3 overflow-x-auto overflow-y-visible scrollbar-thin border-b"
						style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
					>
						{stagedImages.map((img, idx) => (
							<div key={img} className="relative group shrink-0">
								<img
									src={displayImageSrc(img)}
									alt={`Prompt composer staged image ${idx + 1}`}
									className="h-16 rounded border cursor-pointer hover:opacity-80 transition-opacity"
									style={{
										borderColor: theme.colors.border,
										objectFit: 'contain',
										maxWidth: '200px',
									}}
									role="button"
									tabIndex={0}
									onClick={() => onOpenLightbox?.(img, stagedImages, 'staged')}
									onKeyDown={(e) => {
										if (e.key === 'Enter' || e.key === ' ') {
											e.preventDefault();
											onOpenLightbox?.(img, stagedImages, 'staged');
										}
									}}
									title={`Click to view (${formatShortcutKeys(['Meta', 'Shift', 'l'])})`}
								/>
								{setStagedImages && (
									<button
										onClick={(e) => {
											e.stopPropagation();
											setStagedImages((prev) => prev.filter((_, i) => i !== idx));
										}}
										className="absolute top-0.5 right-0.5 bg-red-500 text-white rounded-full p-1 shadow-md hover:bg-red-600 transition-colors opacity-90 hover:opacity-100"
									>
										<X className="w-3 h-3" />
									</button>
								)}
							</div>
						))}
					</div>
				)}

				{/* Textarea */}
				<div className="flex-1 p-4 overflow-hidden relative flex flex-col">
					{/* Mention dropdown (positioned above textarea) */}
					{showMentions && filteredMentions.length > 0 && (
						<div
							ref={mentionListRef}
							className="rounded-lg border p-1 max-h-48 overflow-y-auto mb-2 shrink-0"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							{filteredMentions.map((item, index) => {
								const key =
									item.type === 'group'
										? `group-${item.group.id}`
										: item.type === 'file'
											? `file-${item.fullPath}`
											: item.sessionId;
								return (
									<button
										key={key}
										ref={index === selectedMentionIndex ? selectedMentionRef : null}
										onClick={() => insertMention(item)}
										className="w-full text-left px-3 py-1.5 rounded text-sm transition-colors flex items-center gap-2"
										style={{
											color: theme.colors.textMain,
											backgroundColor:
												index === selectedMentionIndex ? `${theme.colors.accent}20` : 'transparent',
										}}
									>
										{item.type === 'file' ? (
											<>
												{item.fileType === 'folder' ? (
													<Folder
														className="w-3.5 h-3.5 shrink-0"
														style={{ color: theme.colors.warning }}
													/>
												) : (
													<File
														className="w-3.5 h-3.5 shrink-0"
														style={{ color: theme.colors.textDim }}
													/>
												)}
												<span className="flex-1 truncate font-mono">{item.fullPath}</span>
												{item.source === 'autorun' && (
													<span
														className="text-3xs px-1 py-0.5 rounded shrink-0"
														style={{
															backgroundColor: `${theme.colors.accent}30`,
															color: theme.colors.accent,
														}}
													>
														Auto Run
													</span>
												)}
												<span className="text-2xs opacity-40 shrink-0">{item.fileType}</span>
											</>
										) : item.type === 'group' ? (
											<>
												<Users
													className="w-3.5 h-3.5 shrink-0"
													style={{ color: theme.colors.accent }}
												/>
												<span>{item.group.emoji}</span>
												<span>@{item.mentionName}</span>
												<span
													className="ml-auto text-2xs px-1.5 py-0.5 rounded-full"
													style={{
														backgroundColor: `${theme.colors.accent}20`,
														color: theme.colors.accent,
													}}
												>
													group · {item.memberCount}
												</span>
											</>
										) : (
											<>
												<span>@{item.mentionName}</span>
												{item.name !== item.mentionName && (
													<span className="text-xs" style={{ color: theme.colors.textDim }}>
														({item.name})
													</span>
												)}
												<span className="ml-auto text-xs" style={{ color: theme.colors.textDim }}>
													{item.agentId}
												</span>
											</>
										)}
									</button>
								);
							})}
						</div>
					)}
					<textarea
						ref={textareaRef}
						value={value}
						onChange={(e) => handleValueChange(e.target.value)}
						onKeyDown={handleKeyDown}
						onPaste={handlePaste}
						className="w-full h-full bg-transparent resize-none outline-none text-base leading-relaxed scrollbar-thin"
						style={{ color: theme.colors.textMain }}
						placeholder={
							hasAgentMentions
								? 'Write your prompt here... (@ to mention agents)'
								: 'Write your prompt here... (@ to reference files)'
						}
					/>
				</div>

				{/* Footer */}
				<div
					className="flex items-center justify-between px-4 py-3 border-t"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgSidebar }}
				>
					{/* Left side: stats and image button */}
					<div className="flex items-center gap-3">
						{/* Image attachment button */}
						{setStagedImages && (
							<>
								<button
									onClick={() => fileInputRef.current?.click()}
									className="p-1.5 rounded hover:bg-white/10 transition-colors opacity-60 hover:opacity-100"
									title="Attach Image"
								>
									<ImageIcon className="w-4 h-4" style={{ color: theme.colors.textDim }} />
								</button>
								<input
									ref={fileInputRef}
									type="file"
									accept="image/*"
									multiple
									className="hidden"
									onChange={handleFileInputChange}
								/>
							</>
						)}
						<div
							className="text-xs flex items-center gap-3"
							style={{ color: theme.colors.textDim }}
						>
							<span>{value.length} characters</span>
							<span>~{tokenCount.toLocaleString('en-US')} tokens</span>
						</div>
					</div>

					{/* Right side: toggles and send button */}
					<div className="flex items-center gap-2">
						{/* Save to History toggle */}
						{onToggleTabSaveToHistory && (
							<button
								onClick={onToggleTabSaveToHistory}
								className={`flex items-center gap-1.5 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all ${
									tabSaveToHistory ? '' : 'opacity-40 hover:opacity-70'
								}`}
								style={{
									backgroundColor: tabSaveToHistory ? `${theme.colors.accent}25` : 'transparent',
									color: tabSaveToHistory ? theme.colors.accent : theme.colors.textDim,
									border: tabSaveToHistory
										? `1px solid ${theme.colors.accent}50`
										: '1px solid transparent',
								}}
								title={`Save to History (${formatShortcutKeys(['Meta', 's'])}) - Synopsis added after each completion`}
							>
								<History className="w-3 h-3" />
								<span>History</span>
							</button>
						)}

						{/* Read-only mode toggle */}
						{onToggleTabReadOnlyMode && (
							<button
								onClick={onToggleTabReadOnlyMode}
								className={`flex items-center gap-1.5 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all ${
									tabReadOnlyMode ? '' : 'opacity-40 hover:opacity-70'
								}`}
								style={{
									backgroundColor: tabReadOnlyMode ? `${theme.colors.warning}25` : 'transparent',
									color: tabReadOnlyMode ? theme.colors.warning : theme.colors.textDim,
									border: tabReadOnlyMode
										? `1px solid ${theme.colors.warning}50`
										: '1px solid transparent',
								}}
								title={
									agentId
										? getReadOnlyModeTooltip(agentId)
										: "Toggle Read-Only mode (agent won't modify files)"
								}
							>
								<Eye className="w-3 h-3" />
								<span>{agentId ? getReadOnlyModeLabel(agentId) : 'Read-Only'}</span>
							</button>
						)}

						{/* Show Thinking toggle - three states: 'off' | 'on' | 'sticky' */}
						{supportsThinking && onToggleTabShowThinking && (
							<button
								onClick={onToggleTabShowThinking}
								className={`flex items-center gap-1.5 text-2xs px-2 py-1 rounded-full cursor-pointer transition-all ${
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
								title={
									tabShowThinking === 'off'
										? 'Show Thinking - Click to stream AI reasoning'
										: tabShowThinking === 'on'
											? 'Thinking (temporary) - Click for sticky mode'
											: 'Thinking (sticky) - Click to turn off'
								}
							>
								<Brain className="w-3 h-3" />
								<span>Thinking</span>
								{tabShowThinking === 'sticky' && <Pin className="w-2.5 h-2.5" />}
							</button>
						)}

						{/* Crew Squad Draft Picker (hidden unless encoreFeatures.crew is enabled; attached seamlessly on send) */}
						<CrewSquadDraftPicker
							theme={theme}
							surface="prompt-modal"
							{...(activeSession
								? {
										workspaceHash: composerWorkspaceHash,
										workspacePath: composerWorkspacePath,
										workspaceScopeKey: composerWorkspaceScopeKey,
									}
								: {})}
						/>

						{/* Enter to send toggle */}
						{onToggleEnterToSend && (
							<button
								onClick={onToggleEnterToSend}
								className="flex items-center gap-1 text-2xs opacity-50 hover:opacity-100 px-2 py-1 rounded hover:bg-white/5"
								title={formatEnterToSendTooltip(enterToSend)}
							>
								<Keyboard className="w-3 h-3" style={{ color: theme.colors.textDim }} />
								<span style={{ color: theme.colors.textDim }}>
									{formatEnterToSend(enterToSend)}
								</span>
							</button>
						)}

						{/* Send button */}
						<button
							onClick={handleSend}
							disabled={!value.trim()}
							className="flex items-center gap-2 px-4 py-2 rounded-lg font-medium transition-all hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed ml-2"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
						>
							<Send className="w-4 h-4" />
							Send
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
