import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
	Search,
	File,
	FileAudio,
	FileCode,
	FileImage,
	FileJson,
	FileText,
	FileVideo,
	FolderOpen,
	FileQuestion,
} from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Theme, Shortcut } from '../types';
import type { FileNode } from '../types/fileTree';
import { fuzzyMatchWithScore } from '../utils/search';
import { useModalLayer } from '../hooks/ui/useModalLayer';
import { useBracketCycle } from '../hooks/utils/useBracketTabCycle';
import { useFocusOnMount } from '../hooks/utils/useFocusAfterRender';
import { useResizableModal } from '../hooks/ui/useResizableModal';
import { useDebouncedValue } from '../hooks/utils/useThrottle';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { formatMetaKey } from '../utils/shortcutFormatter';
import { isAbsolutePath, getBasename, formatNumber } from '../../shared/formatters';
import {
	FILE_CATEGORIES,
	FILE_CATEGORY_LABELS,
	getFileCategory,
	isPreviewableFile,
	type FileCategory,
	type FileCategoryFilter,
} from '../../shared/fileCategories';
import { getMediaKind } from '../../shared/mediaTypes';
import { ResizeHandles } from './ui/ResizeHandles';
import { EscCloseButton } from './ui/EscCloseButton';
import { ShortcutHint } from './ui/ShortcutHint';
import { KeycapLegend } from './ui/Keycap';

/** Flattened file item for the search list */
export interface FlatFileItem {
	name: string;
	fullPath: string;
	isFolder: boolean;
	depth: number;
}

interface FileSearchModalProps {
	theme: Theme;
	fileTree: FileNode[];
	shortcut?: Shortcut;
	onFileSelect: (item: FlatFileItem) => void;
	onClose: () => void;
}

/**
 * Icon for a file, chosen from its category so the list reads as buckets
 * rather than as one undifferentiated file glyph.
 */
function getFileIcon(filename: string): typeof File {
	const category = getFileCategory(filename);
	if (category === 'media') {
		const kind = getMediaKind(filename);
		if (kind === 'audio') return FileAudio;
		if (kind === 'video') return FileVideo;
		return FileImage;
	}
	if (category === 'code') return FileCode;
	if (category === 'docs') return FileText;
	if (category === 'data') return FileJson;
	return File;
}

/**
 * Recursively flatten the whole file tree down to previewable files.
 *
 * The search always spans the entire tree. It used to offer a second
 * "Visible Files" scope that mirrored which folders were expanded in the file
 * explorer, which meant the same query returned different results depending on
 * state the user could not see from inside this modal. Extension-based
 * category pills replaced it: they narrow the list by something the query
 * itself can be reasoned about.
 */
export function flattenPreviewableFiles(
	nodes: FileNode[],
	currentPath = '',
	depth = 0
): FlatFileItem[] {
	const result: FlatFileItem[] = [];

	for (const node of nodes) {
		const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;

		if (node.type === 'folder' && node.children) {
			result.push(...flattenPreviewableFiles(node.children, fullPath, depth + 1));
		} else if (node.type === 'file' && isPreviewableFile(node.name)) {
			// Only add files that can be previewed/opened
			result.push({
				name: node.name,
				fullPath,
				isFolder: false,
				depth,
			});
		}
	}

	return result;
}

/**
 * Result of probing an absolute filesystem path typed into the search box.
 * Drives the "Open <file> in Maestro" affordance that replaces the file list.
 */
type AbsPathState =
	| { status: 'checking' }
	| { status: 'file'; name: string }
	| { status: 'folder' }
	| { status: 'missing' };

// Starting guess only. Rows measure themselves (see `measureElement` below), so
// a proportional UI font - whose two stacked lines need more than 44px - gets
// the room it needs instead of being crammed, and a fixed-pitch font keeps its
// tighter box instead of being padded out to match.
const ROW_HEIGHT = 44;

/**
 * Fuzzy File Search Modal - Quick navigation to any file in the file tree.
 * Supports fuzzy search, arrow key navigation, and Cmd+1-9,0 quick select.
 * Uses virtualized rendering to handle large file trees efficiently.
 */
export function FileSearchModal({
	theme,
	fileTree,
	shortcut,
	onFileSelect,
	onClose,
}: FileSearchModalProps) {
	const [search, setSearch] = useState('');
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [category, setCategory] = useState<FileCategoryFilter>('all');
	const inputRef = useRef<HTMLInputElement>(null);
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const onCloseRef = useRef(onClose);

	const handleSearchChange = useCallback((value: string) => {
		setSearch(value);
		setSelectedIndex(0);
	}, []);

	const handleCategoryChange = useCallback((next: FileCategoryFilter) => {
		setCategory(next);
		setSelectedIndex(0);
	}, []);

	// --- Absolute-path open mode ---------------------------------------------
	// When the query is an absolute filesystem path, the file list is replaced
	// by a single "Open <file> in Maestro" affordance. This lets the user jump
	// straight to any file on disk, not just files inside the project tree.
	const trimmedSearch = search.trim();
	const isAbsoluteQuery = isAbsolutePath(trimmedSearch);
	const debouncedPath = useDebouncedValue(trimmedSearch, 150);
	const [absPathState, setAbsPathState] = useState<AbsPathState>({ status: 'checking' });

	useEffect(() => {
		if (!isAbsolutePath(debouncedPath)) return;
		let cancelled = false;
		setAbsPathState({ status: 'checking' });
		window.maestro.fs
			.stat(debouncedPath)
			.then((stat) => {
				if (cancelled) return;
				// stat returns null for a path that doesn't exist (ENOENT/ENOTDIR).
				if (!stat) {
					setAbsPathState({ status: 'missing' });
					return;
				}
				setAbsPathState(
					stat.isFile ? { status: 'file', name: getBasename(debouncedPath) } : { status: 'folder' }
				);
			})
			.catch(() => {
				// stat still throws for an unreadable path (permissions, etc.).
				if (!cancelled) setAbsPathState({ status: 'missing' });
			});
		return () => {
			cancelled = true;
		};
	}, [debouncedPath]);

	// While the debounced value lags the input, force "checking" so a stale
	// result from a previously-typed path is never shown for the current query.
	const absDisplay: AbsPathState =
		isAbsoluteQuery && debouncedPath === trimmedSearch ? absPathState : { status: 'checking' };

	// Keep onClose ref up to date
	useEffect(() => {
		onCloseRef.current = onClose;
	});

	useModalLayer(MODAL_PRIORITIES.FUZZY_FILE_SEARCH, 'Fuzzy File Search', () =>
		onCloseRef.current()
	);

	// Focus input on mount
	useFocusOnMount(inputRef);

	// Flatten the file tree to only previewable files
	const allFiles = useMemo(() => {
		return flattenPreviewableFiles(fileTree);
	}, [fileTree]);

	// Bucket every file once per tree rather than re-classifying on each
	// keystroke. Both the pill counts and the active list read this.
	const filesByCategory = useMemo(() => {
		const buckets = {} as Record<FileCategory, FlatFileItem[]>;
		for (const key of FILE_CATEGORIES) buckets[key] = [];
		for (const file of allFiles) {
			const bucket = getFileCategory(file.name);
			if (bucket) buckets[bucket].push(file);
		}
		return buckets;
	}, [allFiles]);

	// Counts for the pill badges, including the unfiltered total.
	const categoryCounts = useMemo(() => {
		const counts = { all: allFiles.length } as Record<FileCategoryFilter, number>;
		for (const key of FILE_CATEGORIES) counts[key] = filesByCategory[key].length;
		return counts;
	}, [allFiles, filesByCategory]);

	// Categories worth drawing a pill for. A bucket with nothing in it is a
	// dead end, so it is dropped rather than shown as a zero the user can click.
	const visibleCategories = useMemo<FileCategoryFilter[]>(() => {
		return ['all', ...FILE_CATEGORIES.filter((key) => categoryCounts[key] > 0)];
	}, [categoryCounts]);

	// The selected pill can empty out when the tree reloads. Fall back to All
	// rather than leaving the user staring at a list filtered by a pill that is
	// no longer on screen.
	useEffect(() => {
		if (category !== 'all' && categoryCounts[category] === 0) setCategory('all');
	}, [category, categoryCounts]);

	// Filter files based on category and search query
	const filteredFiles = useMemo(() => {
		const files = category === 'all' ? allFiles : filesByCategory[category];

		if (!search.trim()) {
			// No search - show files sorted alphabetically by path
			return [...files].sort((a, b) => a.fullPath.localeCompare(b.fullPath));
		}

		// Fuzzy search on both name and full path
		const results = files.map((file) => {
			const nameResult = fuzzyMatchWithScore(file.name, search);
			const pathResult = fuzzyMatchWithScore(file.fullPath, search);
			const bestScore = Math.max(nameResult.score, pathResult.score);
			const matches = nameResult.matches || pathResult.matches;

			return { file, score: bestScore, matches };
		});

		return results
			.filter((r) => r.matches)
			.sort((a, b) => b.score - a.score)
			.map((r) => r.file);
	}, [allFiles, filesByCategory, search, category]);

	// Virtualizer for efficient rendering
	const virtualizer = useVirtualizer({
		count: filteredFiles.length,
		getScrollElement: () => scrollContainerRef.current,
		estimateSize: () => ROW_HEIGHT,
		overscan: 10,
	});
	const measureRow = virtualizer.measureElement;

	// Tab walks the pills forward, Shift+Tab back, both wrapping. Keeps the
	// caret in the search box, so the filter is reachable without a mouse.
	const stepCategory = useCallback(
		(delta: number) => {
			if (visibleCategories.length < 2) return;
			const current = Math.max(0, visibleCategories.indexOf(category));
			const next = (current + delta + visibleCategories.length * 2) % visibleCategories.length;
			handleCategoryChange(visibleCategories[next]);
		},
		[category, handleCategoryChange, visibleCategories]
	);
	// The category pills are tabs, so the app-wide tab chord walks them too.
	useBracketCycle(stepCategory, visibleCategories.length > 1);

	// Scroll the selection into view. This is the ONLY thing allowed to move this
	// list on its own, and it fires only when `selectedIndex` actually changes -
	// the virtualizer instance is stable, so a scroll does not re-run it.
	//
	// The selected row used to carry `ref={(el) => el?.scrollIntoView(...)}` as
	// well. An inline arrow is a new identity every render, so React detached and
	// reattached it on EVERY render and scrolled the list each time; the
	// virtualizer re-renders (in `flushSync`) on every scroll-offset change, so a
	// wheel tick scrolled the list and then immediately snapped it back inside the
	// same event. The wheel was never broken. Do not reintroduce a ref here: use
	// `scrollToIndex`, which is also the API that understands the virtual window.
	//
	// No `behavior: 'smooth'` either. Over thousands of rows the animation to a
	// distant index runs long enough for the next wheel gesture to fight it.
	useEffect(() => {
		virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
	}, [selectedIndex, virtualizer]);

	// Derive first visible index from virtualizer for Cmd+1-9 badges
	const firstVisibleIndex = useMemo(() => {
		const items = virtualizer.getVirtualItems();
		return items.length > 0 ? items[0].index : 0;
	}, [virtualizer.getVirtualItems()]);

	const handleItemSelect = useCallback(
		(file: FlatFileItem) => {
			onFileSelect(file);
			onClose();
		},
		[onFileSelect, onClose]
	);

	// Open the absolute path currently typed in the search box. No-op unless it
	// has resolved to an existing file - folders and missing paths can't preview.
	const handleAbsoluteOpen = useCallback(() => {
		if (absDisplay.status !== 'file') return;
		onFileSelect({
			name: absDisplay.name,
			fullPath: trimmedSearch,
			isFolder: false,
			depth: 0,
		});
		onClose();
	}, [absDisplay, trimmedSearch, onFileSelect, onClose]);

	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (e.key === 'Tab') {
				e.preventDefault();
				stepCategory(e.shiftKey ? -1 : 1);
			} else if (e.key === 'ArrowDown') {
				e.preventDefault();
				setSelectedIndex((prev) => Math.min(prev + 1, filteredFiles.length - 1));
			} else if (e.key === 'ArrowUp') {
				e.preventDefault();
				setSelectedIndex((prev) => Math.max(prev - 1, 0));
			} else if (e.key === 'Enter') {
				e.preventDefault();
				e.stopPropagation();
				if (isAbsoluteQuery) {
					handleAbsoluteOpen();
				} else if (filteredFiles[selectedIndex]) {
					handleItemSelect(filteredFiles[selectedIndex]);
				}
			} else if (e.metaKey && ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].includes(e.key)) {
				e.preventDefault();
				// 1-9 map to positions 1-9, 0 maps to position 10
				const number = e.key === '0' ? 10 : parseInt(e.key);
				// Cap firstVisibleIndex so hotkeys always work for the last 10 items
				const maxFirstIndex = Math.max(0, filteredFiles.length - 10);
				const effectiveFirstIndex = Math.min(firstVisibleIndex, maxFirstIndex);
				const targetIndex = effectiveFirstIndex + number - 1;
				if (filteredFiles[targetIndex]) {
					handleItemSelect(filteredFiles[targetIndex]);
				}
			}
		},
		[
			filteredFiles,
			selectedIndex,
			firstVisibleIndex,
			handleItemSelect,
			stepCategory,
			isAbsoluteQuery,
			handleAbsoluteOpen,
		]
	);

	// Get the directory part of a path (everything before the last /)
	const getDirectory = (fullPath: string): string => {
		const lastSlash = fullPath.lastIndexOf('/');
		return lastSlash > 0 ? fullPath.substring(0, lastSlash) : '';
	};
	const resizableModal = useResizableModal({
		resizeKey: 'file-search',
		defaultSize: { width: 600, height: 550 },
		minSize: { width: 420, height: 320 },
	});

	return (
		<div className="fixed inset-0 modal-overlay flex items-center justify-center p-8 z-[9999] animate-in fade-in duration-100">
			<div
				ref={resizableModal.modalRef}
				role="dialog"
				aria-modal="true"
				aria-label="Fuzzy File Search"
				tabIndex={-1}
				className="relative rounded-xl shadow-2xl border overflow-hidden flex flex-col outline-none select-none"
				style={{
					...resizableModal.style,
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				data-modal-resize-key="file-search"
			>
				<ResizeHandles
					onResizeStart={resizableModal.onResizeStart}
					accentColor={theme.colors.accent}
					onResetSize={resizableModal.onResetSize}
					canReset={resizableModal.canReset}
				/>

				{/* Search Header */}
				<div
					className="p-4 border-b flex items-center gap-3"
					style={{ borderColor: theme.colors.border }}
				>
					<Search className="w-5 h-5" style={{ color: theme.colors.textDim }} />
					<input
						ref={inputRef}
						className="flex-1 bg-transparent outline-none text-lg placeholder-opacity-50"
						placeholder="Search files..."
						style={{ color: theme.colors.textMain }}
						value={search}
						onChange={(e) => handleSearchChange(e.target.value)}
						onKeyDown={handleKeyDown}
					/>
					<div className="flex items-center gap-2">
						{shortcut && <ShortcutHint theme={theme} keys={shortcut.keys} />}
						<EscCloseButton theme={theme} onClose={onClose} />
					</div>
				</div>

				{/* Category filter pills - hidden in absolute-path mode (no list to scope) */}
				{!isAbsoluteQuery && (
					<div
						className="px-4 py-2 flex items-center gap-2 border-b flex-wrap"
						style={{ borderColor: theme.colors.border }}
					>
						{visibleCategories.map((key) => {
							const isActive = key === category;
							return (
								<button
									key={key}
									type="button"
									aria-pressed={isActive}
									data-testid={`file-search-category-${key}`}
									onClick={() => handleCategoryChange(key)}
									className="px-3 py-1 rounded-full text-xs font-medium transition-colors"
									style={{
										backgroundColor: isActive ? theme.colors.accent : theme.colors.bgMain,
										color: isActive ? theme.colors.accentForeground : theme.colors.textDim,
									}}
								>
									{FILE_CATEGORY_LABELS[key]} ({formatNumber(categoryCounts[key])})
								</button>
							);
						})}
						{visibleCategories.length > 1 && (
							<span className="text-2xs opacity-50 ml-auto" style={{ color: theme.colors.textDim }}>
								Tab to switch
							</span>
						)}
					</div>
				)}

				{/* Absolute-path open panel - replaces the file list when the query
				    is a full filesystem path that points at an existing file. */}
				{isAbsoluteQuery && (
					<div className="flex-1 flex flex-col items-center justify-center px-8 py-12 text-center gap-3">
						{absDisplay.status === 'checking' && (
							<span className="text-sm" style={{ color: theme.colors.textDim }}>
								Checking path…
							</span>
						)}
						{absDisplay.status === 'file' &&
							(() => {
								const Icon = getFileIcon(absDisplay.name);
								return (
									<button
										onClick={handleAbsoluteOpen}
										className="flex flex-col items-center gap-3 outline-none"
									>
										<Icon className="w-10 h-10" style={{ color: theme.colors.accent }} />
										<div className="text-base font-medium" style={{ color: theme.colors.textMain }}>
											Open <span style={{ color: theme.colors.accent }}>{absDisplay.name}</span> in
											Maestro
										</div>
										<span className="text-xs" style={{ color: theme.colors.textDim }}>
											Press Enter to open in a new file preview tab
										</span>
									</button>
								);
							})()}
						{absDisplay.status === 'folder' && (
							<>
								<FolderOpen className="w-10 h-10" style={{ color: theme.colors.textDim }} />
								<div className="text-sm" style={{ color: theme.colors.textMain }}>
									That path is a folder
								</div>
								<span className="text-xs" style={{ color: theme.colors.textDim }}>
									Enter a path to a file to open it
								</span>
							</>
						)}
						{absDisplay.status === 'missing' && (
							<>
								<FileQuestion className="w-10 h-10" style={{ color: theme.colors.textDim }} />
								<div className="text-sm" style={{ color: theme.colors.textMain }}>
									No file found at that path
								</div>
							</>
						)}
					</div>
				)}

				{/* Virtualized File List */}
				{!isAbsoluteQuery && (
					<div ref={scrollContainerRef} className="overflow-y-auto py-2 scrollbar-thin flex-1">
						<div
							style={{
								height: `${virtualizer.getTotalSize()}px`,
								width: '100%',
								position: 'relative',
							}}
						>
							{virtualizer.getVirtualItems().map((virtualRow) => {
								const file = filteredFiles[virtualRow.index];
								if (!file) return null;
								const i = virtualRow.index;
								const isSelected = i === selectedIndex;

								// Calculate dynamic number badge based on virtualizer scroll
								const maxFirstIndex = Math.max(0, filteredFiles.length - 10);
								const effectiveFirstIndex = Math.min(firstVisibleIndex, maxFirstIndex);
								const distanceFromFirstVisible = i - effectiveFirstIndex;
								const showNumber = distanceFromFirstVisible >= 0 && distanceFromFirstVisible < 10;
								const numberBadge =
									distanceFromFirstVisible === 9 ? 0 : distanceFromFirstVisible + 1;

								const directory = getDirectory(file.fullPath);

								return (
									<button
										key={file.fullPath}
										data-index={virtualRow.index}
										ref={measureRow}
										onClick={() => handleItemSelect(file)}
										className="absolute top-0 left-0 w-full text-left px-4 py-2.5 flex items-center gap-3 row-hover"
										style={{
											transform: `translateY(${virtualRow.start}px)`,
											backgroundColor: isSelected ? theme.colors.accent : 'transparent',
											color: isSelected ? theme.colors.accentForeground : theme.colors.textMain,
										}}
									>
										{/* Number Badge */}
										{showNumber ? (
											<div
												className="flex-shrink-0 w-5 h-5 rounded flex items-center justify-center text-xs font-bold"
												style={{
													backgroundColor: theme.colors.bgMain,
													color: theme.colors.textDim,
												}}
											>
												{numberBadge}
											</div>
										) : (
											<div className="flex-shrink-0 w-5 h-5" />
										)}

										{/* File icon, chosen from the file's category */}
										{(() => {
											const Icon = getFileIcon(file.name);
											return (
												<Icon
													className="w-4 h-4 flex-shrink-0"
													style={{
														color: isSelected
															? theme.colors.accentForeground
															: theme.colors.textDim,
													}}
												/>
											);
										})()}

										{/* File Info */}
										<div className="flex flex-col flex-1 min-w-0 gap-0.5">
											<span className="font-medium truncate">{file.name}</span>
											{directory && (
												<span
													className="text-2xs truncate"
													style={{
														color: isSelected
															? theme.colors.accentForeground
															: theme.colors.textDim,
														opacity: 0.7,
													}}
												>
													{directory}
												</span>
											)}
										</div>
									</button>
								);
							})}
						</div>

						{filteredFiles.length === 0 && (
							<div
								className="px-4 py-4 text-center opacity-50 text-sm"
								style={{ color: theme.colors.textDim }}
							>
								{search ? 'No files match your search' : 'No files to search'}
							</div>
						)}
					</div>
				)}

				{/* Footer with stats */}
				<div
					className="px-4 py-2 border-t text-xs flex items-center justify-between"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					{isAbsoluteQuery ? (
						<>
							<span>Absolute path</span>
							<span>
								{absDisplay.status === 'file' ? 'Enter to open file' : 'Type a full path to a file'}
							</span>
						</>
					) : (
						<>
							<span>{filteredFiles.length} files</span>
							<KeycapLegend
								theme={theme}
								items={[
									{ keys: ['↑', '↓'], label: 'navigate' },
									{ keys: ['↩'], label: 'select' },
									{ keys: [formatMetaKey(), '1-9'], label: 'quick select' },
								]}
							/>
						</>
					)}
				</div>
			</div>
		</div>
	);
}
