import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type Convert from 'ansi-to-html';
import {
	Check,
	CheckCircle2,
	Circle,
	CircleDot,
	Code2,
	Copy,
	ExternalLink,
	FileCode2,
	FileText,
	ListChecks,
} from 'lucide-react';
import type { Theme } from '../../../types';
import { safeClipboardWrite } from '../../../utils/clipboard';
import { studioCodeColor } from '../../../utils/studioTheme';
import { splitOnMatches } from '../../../utils/highlightMatches';
import { useAnsiConverter } from '../../../hooks/ui/useAnsiConverter';
import { getCachedAnsiHtml } from '../../../utils/textProcessing';
import {
	ensureLanguage,
	getHighlighter,
	resolveLanguage,
	themeNameForMode,
} from '../../../utils/shiki/highlighterManager';
import {
	compactDisplayPath,
	languageFromFilePath,
	parseBashResult,
	parseEditDiff,
	replacementStartLine,
	type ParsedEditDiff,
	parseReadOutput,
	parseSearchResult,
	parseTodoResult,
	type DiffRow,
	type ToolArchetype,
} from '../utils/toolPresentation';
import { extractReadableToolOutput, formatToolInputSections } from '../utils/toolSummaries';

const DEFAULT_CLAMP_LINES = 14;

/** Quiet hover-revealed copy button (icon + brief checkmark feedback). */
export const SubtleCopyButton = React.memo(
	({ text, theme, label = 'Copy' }: { text: string; theme: Theme; label?: string }) => {
		const [copied, setCopied] = useState(false);
		const handleCopy = useCallback(
			(e: React.MouseEvent) => {
				e.stopPropagation();
				void safeClipboardWrite(text).then((ok) => {
					if (!ok) return;
					setCopied(true);
					setTimeout(() => setCopied(false), 1200);
				});
			},
			[text]
		);

		return (
			<button
				type="button"
				onClick={handleCopy}
				className="flex items-center gap-1 px-1.5 py-0.5 rounded text-3xs transition-opacity cursor-pointer"
				data-studio-tool-action
				style={{ color: copied ? theme.colors.success : theme.colors.textDim }}
				title={label}
				aria-label={label}
			>
				{copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
			</button>
		);
	}
);
SubtleCopyButton.displayName = 'SubtleCopyButton';

/**
 * Clamp long output to `limit` lines with a soft bottom fade and a
 * "Show all N lines" button - avoids nested vertical scrollboxes trapping
 * the main transcript wheel.
 */
const ClampableLines = React.memo(
	({
		totalLines,
		limit = DEFAULT_CLAMP_LINES,
		expanded,
		onToggle,
		theme,
		children,
	}: {
		totalLines: number;
		limit?: number;
		expanded: boolean;
		onToggle: () => void;
		theme: Theme;
		children: React.ReactNode;
	}) => {
		const isClamped = !expanded && totalLines > limit;
		return (
			<div className="relative">
				<div
					className={isClamped ? 'overflow-hidden relative' : undefined}
					data-studio-clamped={isClamped || undefined}
				>
					{children}
					{isClamped && <div className="pointer-events-none" data-studio-clamp-fade />}
				</div>
				{totalLines > limit && (
					<div className="flex items-center px-3 py-1" data-studio-clamp-bar>
						<button
							type="button"
							onClick={onToggle}
							className="text-3xs font-medium transition-colors cursor-pointer hover:underline"
							style={{ color: theme.colors.textDim }}
						>
							{expanded ? 'Show less' : `Show all ${totalLines} lines`}
						</button>
					</div>
				)}
			</div>
		);
	}
);
ClampableLines.displayName = 'ClampableLines';

/** Tokenize an array of source lines with Maestro's shared Shiki highlighter. */
function useShikiLines(lines: string[], language: string, theme: Theme): string[] | null {
	const [highlightedLines, setHighlightedLines] = useState<string[] | null>(null);
	const codeStr = useMemo(() => lines.join('\n'), [lines]);
	const shikiTheme = themeNameForMode(theme.mode);

	useEffect(() => {
		if (!language || language === 'text' || !codeStr) {
			setHighlightedLines(null);
			return;
		}
		let cancelled = false;
		void (async () => {
			try {
				const resolved = await resolveLanguage(language);
				if (cancelled || !resolved || resolved === 'text') {
					if (!cancelled) setHighlightedLines(null);
					return;
				}
				const highlighter = await getHighlighter();
				if (cancelled) return;
				await ensureLanguage(highlighter, resolved);
				if (cancelled) return;
				const tokens = highlighter.codeToTokensBase(codeStr, {
					lang: resolved as never,
					theme: shikiTheme,
				});
				if (cancelled) return;
				const htmlLines = tokens.map((lineTokens) =>
					lineTokens
						.map((tok) => {
							const escaped = tok.content
								.replace(/&/g, '&amp;')
								.replace(/</g, '&lt;')
								.replace(/>/g, '&gt;');
							return tok.color
								? `<span style="color:${studioCodeColor(tok.color, theme)}">${escaped}</span>`
								: escaped;
						})
						.join('')
				);
				setHighlightedLines(htmlLines);
			} catch {
				if (!cancelled) setHighlightedLines(null);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [codeStr, language, shikiTheme, theme]);

	return highlightedLines;
}

const MAX_HIGHLIGHT_CHARS = 400;
const MAX_HIGHLIGHT_MATCHES = 12;

/** Highlight literal query occurrences inside a single search hit line via shared `splitOnMatches`. */
function renderHighlightedHit(text: string, query: string): React.ReactNode {
	if (!query || query.length > 80) return text;
	const head = text.length > MAX_HIGHLIGHT_CHARS ? text.slice(0, MAX_HIGHLIGHT_CHARS) : text;
	const tail = text.length > MAX_HIGHLIGHT_CHARS ? text.slice(MAX_HIGHLIGHT_CHARS) : '';
	const segments = splitOnMatches(head, query);
	if (segments.length <= 1) return text;
	const nodes: React.ReactNode[] = [];
	let highlighted = 0;
	for (const segment of segments) {
		if (segment.isMatch && highlighted < MAX_HIGHLIGHT_MATCHES) {
			highlighted++;
			nodes.push(
				<mark key={segment.start} className="rounded-xs px-0.5" data-studio-search-match>
					{segment.text}
				</mark>
			);
		} else {
			nodes.push(<React.Fragment key={segment.start}>{segment.text}</React.Fragment>);
		}
	}
	if (tail) nodes.push(<React.Fragment key="tail">{tail}</React.Fragment>);
	return nodes;
}

/**
 * Shiki syntax-highlighted code viewer with an optional real line-number gutter.
 * Falls back cleanly to plain monospace while Shiki loads or for unsupported grammars.
 */
export const ToolCodeView = React.memo(
	({
		lines,
		lineNumbers,
		language,
		theme,
		clampLines = DEFAULT_CLAMP_LINES,
	}: {
		lines: string[];
		lineNumbers?: Array<number | null>;
		language: string;
		theme: Theme;
		clampLines?: number;
	}) => {
		const [showAll, setShowAll] = useState(false);

		const visibleLines = useMemo(
			() => (showAll || lines.length <= clampLines ? lines : lines.slice(0, clampLines)),
			[lines, showAll, clampLines]
		);
		const visibleNumbers = useMemo(
			() =>
				lineNumbers
					? showAll || lineNumbers.length <= clampLines
						? lineNumbers
						: lineNumbers.slice(0, clampLines)
					: undefined,
			[lineNumbers, showAll, clampLines]
		);

		const highlightedLines = useShikiLines(visibleLines, language, theme);

		const hasGutter = !!visibleNumbers && visibleNumbers.some((n) => n !== null);

		return (
			<ClampableLines
				totalLines={lines.length}
				limit={clampLines}
				expanded={showAll}
				onToggle={() => setShowAll((v) => !v)}
				theme={theme}
			>
				<div className="overflow-x-auto scrollbar-thin py-2" data-studio-code-view>
					<table className="w-full border-collapse font-mono text-xs" style={{ lineHeight: 1.5 }}>
						<tbody>
							{visibleLines.map((line, idx) => {
								const num = visibleNumbers?.[idx];
								const html = highlightedLines?.[idx];
								return (
									<tr key={idx}>
										{hasGutter && (
											<td
												className="select-none text-right pr-3 pl-3 align-top tabular-nums whitespace-nowrap"
												data-studio-gutter-cell
											>
												{num !== null && num !== undefined ? num : ''}
											</td>
										)}
										<td
											className={`pr-3 align-top whitespace-pre ${hasGutter ? '' : 'pl-3'}`}
											data-studio-code-cell
										>
											{html !== undefined ? (
												<span dangerouslySetInnerHTML={{ __html: html || ' ' }} />
											) : (
												line || ' '
											)}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			</ClampableLines>
		);
	}
);
ToolCodeView.displayName = 'ToolCodeView';

export interface ToolDetailSurfaceProps {
	archetype: ToolArchetype;
	toolName: string;
	input: unknown;
	output: unknown;
	status?: string;
	theme: Theme;
	ansiConverter?: Convert;
	onFileClick?: (path: string) => void;
	/** The remote the agent's files are on, when it works over SSH. */
	sshRemoteId?: string;
}

/** Shiki syntax-highlighted diff table for a single file section of an Edit/Patch card. */
const EditDiffTable = React.memo(
	({
		rows,
		filePath,
		added,
		removed,
		showFileHeader,
		theme,
		onFileClick,
	}: {
		rows: DiffRow[];
		filePath?: string;
		added?: number;
		removed?: number;
		showFileHeader?: boolean;
		theme: Theme;
		onFileClick?: (path: string) => void;
	}) => {
		const codeLines = useMemo(() => rows.map((r) => (r.kind === 'hunk' ? '' : r.text)), [rows]);
		const lang = useMemo(() => languageFromFilePath(filePath), [filePath]);
		const highlightedLines = useShikiLines(codeLines, lang, theme);
		const hasOldGutter = rows.some((r) => r.oldLine !== undefined);
		const hasNewGutter = rows.some((r) => r.newLine !== undefined);
		const colCount = (hasOldGutter ? 1 : 0) + (hasNewGutter ? 1 : 0) + 1;

		return (
			<div data-studio-edit-file-section>
				{showFileHeader && (
					<div
						className="flex items-center justify-between gap-2 px-3 py-1 border-b"
						style={{ borderColor: 'var(--studio-line)' }}
						data-studio-edit-subfile
					>
						{filePath && onFileClick ? (
							<button
								type="button"
								onClick={() => onFileClick(filePath)}
								className="flex items-center gap-1 font-mono text-xs truncate hover:underline cursor-pointer"
								style={{ color: theme.colors.textMain }}
								title={`Open ${filePath}`}
							>
								<span className="truncate">{compactDisplayPath(filePath)}</span>
								<ExternalLink
									className="w-3 h-3 shrink-0"
									style={{ color: theme.colors.textDim }}
								/>
							</button>
						) : (
							<span className="font-mono text-xs truncate" style={{ color: theme.colors.textMain }}>
								{filePath ? compactDisplayPath(filePath) : 'Patch'}
							</span>
						)}
						{((added ?? 0) > 0 || (removed ?? 0) > 0) && (
							<span className="flex items-center gap-1.5 text-3xs font-mono tabular-nums shrink-0">
								{(added ?? 0) > 0 && <span style={{ color: theme.colors.success }}>+{added}</span>}
								{(removed ?? 0) > 0 && (
									<span style={{ color: theme.colors.error }}>-{removed}</span>
								)}
							</span>
						)}
					</div>
				)}
				<div className="overflow-x-auto scrollbar-thin py-1" data-studio-tool-diff>
					<table className="w-full border-collapse font-mono text-xs" style={{ lineHeight: 1.5 }}>
						<tbody>
							{rows.map((row, idx) =>
								row.kind === 'hunk' ? (
									<tr key={idx} data-diff-line="meta">
										<td colSpan={colCount} className="px-3 py-0.5 text-3xs font-sans">
											{row.text}
										</td>
									</tr>
								) : (
									<tr key={idx} data-diff-line={row.kind}>
										{hasOldGutter && (
											<td
												className={`select-none text-right pl-2.5 ${hasNewGutter ? 'pr-1.5' : 'pr-2.5'} tabular-nums whitespace-nowrap align-top`}
												data-studio-gutter-cell
											>
												{row.oldLine ?? ''}
											</td>
										)}
										{hasNewGutter && (
											<td
												className={`select-none text-right ${hasOldGutter ? '' : 'pl-2.5'} pr-2.5 tabular-nums whitespace-nowrap align-top`}
												data-studio-gutter-cell
											>
												{row.newLine ?? ''}
											</td>
										)}
										<td
											className={`pr-3 whitespace-pre align-top ${!hasOldGutter && !hasNewGutter ? 'pl-3' : ''}`}
										>
											<span
												className="select-none inline-block w-3.5 font-medium"
												style={{
													color:
														row.kind === 'add'
															? theme.colors.success
															: row.kind === 'remove'
																? theme.colors.error
																: theme.colors.textDim,
												}}
											>
												{row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}
											</span>
											{highlightedLines?.[idx] !== undefined ? (
												<span
													dangerouslySetInnerHTML={{
														__html: highlightedLines[idx] || ' ',
													}}
												/>
											) : (
												row.text || ' '
											)}
										</td>
									</tr>
								)
							)}
						</tbody>
					</table>
				</div>
			</div>
		);
	}
);
EditDiffTable.displayName = 'EditDiffTable';

/**
 * An edit as diff rows numbered by the lines of its file. An edit that only names its text is
 * placed by `replacementStartLine()`; until it is, and when it cannot be, it shows no numbers.
 */
function useNumberedEdit(
	isEdit: boolean,
	input: unknown,
	output: unknown,
	sshRemoteId: string | undefined
): ParsedEditDiff | null {
	const parsed = useMemo(
		() => (isEdit ? parseEditDiff(input, output) : null),
		[isEdit, input, output]
	);
	const [fileText, setFileText] = useState<string | null>(null);
	const replacement = parsed?.replacement;
	const inOutput = useMemo(
		() => (replacement === undefined ? null : replacementStartLine(replacement, output, null)),
		[replacement, output]
	);
	const filePath = parsed?.filePath;
	const readsFile = replacement !== undefined && inOutput === null && !!filePath;
	useEffect(() => {
		if (!readsFile || !filePath) return;
		let cancelled = false;
		window.maestro.fs
			.readFile(filePath, sshRemoteId)
			.then((text) => {
				if (!cancelled) setFileText(text);
			})
			// The file is gone or out of reach: the diff stands without line numbers.
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [readsFile, filePath, sshRemoteId]);

	return useMemo(() => {
		if (!parsed || replacement === undefined) return parsed;
		const start = inOutput ?? replacementStartLine(replacement, undefined, fileText);
		const place = (line: number | undefined) =>
			start === null || line === undefined ? undefined : line + start - 1;
		const rows = parsed.rows.map((row) => ({
			...row,
			oldLine: place(row.oldLine),
			newLine: place(row.newLine),
		}));
		return { ...parsed, rows, files: [{ ...parsed.files[0], rows }] };
	}, [parsed, replacement, inOutput, fileText]);
}

/**
 * Purpose-built Studio detail view for each tool archetype:
 * - Bash: unified terminal surface ($ command + ANSI output + exit badge, calm 2px error rail)
 * - Read: clickable path + syntax-highlighted source with real line-number gutter
 * - Edit: file-first unified diff with old/new gutters + Raw patch toggle
 * - Eval: result-first output + View script toggle
 * - Search: file-grouped clickable hits with highlighted match spans
 * - Generic: clean frameless key/value + output
 */
export const ToolDetailSurface = React.memo(function ToolDetailSurface({
	archetype,
	toolName,
	input,
	output,
	status,
	theme,
	ansiConverter,
	onFileClick,
	sshRemoteId,
}: ToolDetailSurfaceProps) {
	const isFailed = status === 'failed' || status === 'error';
	const isRunning = status === 'running';
	const [showAll, setShowAll] = useState(false);
	const [showScript, setShowScript] = useState(false);
	const [showRaw, setShowRaw] = useState(false);

	// Compute Bash ANSI HTML and Edit diff unconditionally so hooks never run conditionally.
	const bashParsed = useMemo(
		() => (archetype === 'bash' ? parseBashResult(input, output) : null),
		[archetype, input, output]
	);
	const editParsed = useNumberedEdit(archetype === 'edit', input, output, sshRemoteId);
	const bashOutputLines = useMemo(
		() => (bashParsed?.cleanOutput ? bashParsed.cleanOutput.split(/\r?\n/) : []),
		[bashParsed]
	);
	const bashVisibleText = useMemo(() => {
		if (bashOutputLines.length === 0) return '';
		const lines =
			showAll || bashOutputLines.length <= DEFAULT_CLAMP_LINES
				? bashOutputLines
				: bashOutputLines.slice(0, DEFAULT_CLAMP_LINES);
		return lines.join('\n');
	}, [bashOutputLines, showAll]);
	const fallbackAnsiConverter = useAnsiConverter(theme);
	const effectiveAnsiConverter = ansiConverter ?? fallbackAnsiConverter;
	const bashRenderedHtml = useMemo(() => {
		if (!bashVisibleText) return null;
		return getCachedAnsiHtml(bashVisibleText, theme.id, effectiveAnsiConverter);
	}, [bashVisibleText, theme.id, effectiveAnsiConverter]);

	// ------------------------------------------------------------------------
	// BASH / TERMINAL
	// ------------------------------------------------------------------------
	if (archetype === 'bash' && bashParsed) {
		const parsed = bashParsed;
		const outputLines = bashOutputLines;
		const visibleText = bashVisibleText;
		const renderedHtml = bashRenderedHtml;

		return (
			<div
				className="rounded-lg border overflow-hidden"
				data-studio-tool-card="bash"
				data-tool-failed={isFailed || undefined}
			>
				<div
					className="flex items-start gap-2 px-3 py-2 font-mono text-xs"
					data-studio-terminal-cmd
				>
					<span className="select-none shrink-0" style={{ color: theme.colors.textDim }}>
						$
					</span>
					<span
						className="flex-1 min-w-0 whitespace-pre-wrap break-words"
						data-studio-terminal-cmd-text
					>
						{parsed.command}
					</span>
					<div className="flex items-center gap-1.5 shrink-0">
						{parsed.cwd && (
							<span className="text-3xs" style={{ color: theme.colors.textDim }} title={parsed.cwd}>
								{compactDisplayPath(parsed.cwd)}
							</span>
						)}
						{parsed.exitCode !== undefined && (
							<span
								className="text-3xs font-medium px-1.5 py-0.5 rounded tabular-nums"
								style={
									isFailed
										? {
												color: theme.colors.error,
												backgroundColor: `${theme.colors.error}18`,
											}
										: { color: theme.colors.textDim }
								}
							>
								exit {parsed.exitCode}
							</span>
						)}
						<SubtleCopyButton
							text={
								parsed.cleanOutput ? `${parsed.command}\n\n${parsed.cleanOutput}` : parsed.command
							}
							theme={theme}
							label="Copy command and output"
						/>
					</div>
				</div>

				{outputLines.length > 0 && (
					<ClampableLines
						totalLines={outputLines.length}
						limit={DEFAULT_CLAMP_LINES}
						expanded={showAll}
						onToggle={() => setShowAll((v) => !v)}
						theme={theme}
					>
						<pre
							className="px-3 pb-2.5 pt-1 m-0 font-mono text-xs whitespace-pre-wrap break-words overflow-x-auto scrollbar-thin"
							data-studio-terminal-out
						>
							{renderedHtml !== null ? (
								<span dangerouslySetInnerHTML={{ __html: renderedHtml }} />
							) : (
								visibleText
							)}
						</pre>
					</ClampableLines>
				)}
			</div>
		);
	}

	// ------------------------------------------------------------------------
	// READ (syntax-highlighted code with real line-number gutter)
	// ------------------------------------------------------------------------
	if (archetype === 'read') {
		const parsed = parseReadOutput(output, input);
		const filePath = parsed?.filePath;
		const lang = languageFromFilePath(filePath);

		if (isFailed) {
			const errText = extractReadableToolOutput(output) ?? 'Failed to read file';
			return (
				<div
					className="rounded-lg border overflow-hidden"
					data-studio-tool-card="read"
					data-tool-failed
				>
					<div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
						<span className="font-mono break-words" data-studio-error-line>
							{errText}
						</span>
						<SubtleCopyButton text={errText} theme={theme} />
					</div>
				</div>
			);
		}

		if (!parsed) {
			return (
				<div className="rounded-lg border px-3 py-2 text-xs" data-studio-tool-card="read">
					<span style={{ color: theme.colors.textDim }}>
						{isRunning ? 'Reading file...' : 'Empty file'}
					</span>
				</div>
			);
		}

		return (
			<div className="rounded-lg border overflow-hidden" data-studio-tool-card="read">
				<div className="flex items-center justify-between gap-2 px-3 py-1.5" data-studio-card-strip>
					<div className="flex items-center gap-2 min-w-0">
						<FileCode2 className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
						{filePath && onFileClick ? (
							<button
								type="button"
								onClick={() => onFileClick(filePath)}
								className="flex items-center gap-1 font-mono text-xs truncate hover:underline cursor-pointer"
								style={{ color: theme.colors.textMain }}
								title={`Open ${filePath}`}
							>
								<span className="truncate">{compactDisplayPath(filePath)}</span>
								<ExternalLink
									className="w-3 h-3 shrink-0"
									style={{ color: theme.colors.textDim }}
								/>
							</button>
						) : (
							<span className="font-mono text-xs truncate" style={{ color: theme.colors.textMain }}>
								{filePath ? compactDisplayPath(filePath) : 'File'}
							</span>
						)}
						{parsed.rangeLabel && (
							<span
								className="text-3xs tabular-nums shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								{parsed.rangeLabel}
								{parsed.truncationNote ? ` ${parsed.truncationNote}` : ''}
							</span>
						)}
					</div>
					<SubtleCopyButton
						text={parsed.lines.join('\n')}
						theme={theme}
						label="Copy file content"
					/>
				</div>
				<ToolCodeView
					lines={parsed.lines}
					lineNumbers={parsed.lineNumbers}
					language={lang}
					theme={theme}
				/>
			</div>
		);
	}

	// ------------------------------------------------------------------------
	// EDIT / PATCH (syntax-highlighted unified diff + smart gutters + Raw toggle)
	// ------------------------------------------------------------------------
	if (archetype === 'edit') {
		const diff = editParsed;
		const rawOut = extractReadableToolOutput(output);

		if (!diff) {
			return (
				<div
					className="rounded-lg border px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words"
					data-studio-tool-card="edit"
					data-tool-failed={isFailed || undefined}
				>
					{rawOut || (isRunning ? 'Applying edit...' : 'Edit completed')}
				</div>
			);
		}

		const isMultiFile = diff.files.length > 1;
		// Clamp total visible diff rows across file sections while preserving file boundaries.
		let remainingBudget = showAll ? Number.POSITIVE_INFINITY : DEFAULT_CLAMP_LINES;
		const visibleFileSections: Array<{
			filePath?: string;
			rows: DiffRow[];
			added: number;
			removed: number;
		}> = [];
		for (const section of diff.files) {
			if (remainingBudget <= 0) break;
			const slice =
				section.rows.length <= remainingBudget
					? section.rows
					: section.rows.slice(0, remainingBudget);
			remainingBudget -= slice.length;
			visibleFileSections.push({
				filePath: section.filePath,
				rows: slice,
				added: section.added,
				removed: section.removed,
			});
		}

		return (
			<div
				className="rounded-lg border overflow-hidden"
				data-studio-tool-card="edit"
				data-tool-failed={isFailed || undefined}
			>
				<div className="flex items-center justify-between gap-2 px-3 py-1.5" data-studio-card-strip>
					<div className="flex items-center gap-2 min-w-0">
						{isMultiFile ? (
							<span className="font-mono text-xs truncate" style={{ color: theme.colors.textMain }}>
								{diff.files.length} files
							</span>
						) : diff.filePath && onFileClick ? (
							<button
								type="button"
								onClick={() => onFileClick(diff.filePath!)}
								className="flex items-center gap-1 font-mono text-xs truncate hover:underline cursor-pointer"
								style={{ color: theme.colors.textMain }}
								title={`Open ${diff.filePath}`}
							>
								<span className="truncate">{compactDisplayPath(diff.filePath)}</span>
								<ExternalLink
									className="w-3 h-3 shrink-0"
									style={{ color: theme.colors.textDim }}
								/>
							</button>
						) : (
							<span className="font-mono text-xs truncate" style={{ color: theme.colors.textMain }}>
								{diff.filePath ? compactDisplayPath(diff.filePath) : 'Patch'}
							</span>
						)}
						{(diff.added > 0 || diff.removed > 0) && (
							<span className="flex items-center gap-1.5 text-3xs font-mono tabular-nums shrink-0">
								{diff.added > 0 && (
									<span style={{ color: theme.colors.success }}>+{diff.added}</span>
								)}
								{diff.removed > 0 && (
									<span style={{ color: theme.colors.error }}>-{diff.removed}</span>
								)}
							</span>
						)}
						{!diff.isVerifiedDiff && (
							<span className="text-3xs" style={{ color: theme.colors.textDim }}>
								raw patch
							</span>
						)}
					</div>
					<div className="flex items-center gap-2 shrink-0">
						<button
							type="button"
							onClick={() => setShowRaw((v) => !v)}
							className="text-3xs cursor-pointer hover:underline"
							style={{ color: theme.colors.textDim }}
						>
							{showRaw ? 'View diff' : 'Raw'}
						</button>
						<SubtleCopyButton text={diff.rawPatch} theme={theme} label="Copy patch" />
					</div>
				</div>

				{isFailed && rawOut && (
					<div
						className="px-3 py-1.5 font-mono text-xs border-b"
						data-studio-error-banner
						style={{ color: theme.colors.error }}
					>
						{rawOut.split(/\r?\n/)[0]}
					</div>
				)}

				{showRaw ? (
					<pre className="px-3 py-2 m-0 font-mono text-xs whitespace-pre-wrap break-words overflow-x-auto scrollbar-thin">
						{diff.rawPatch}
					</pre>
				) : (
					<ClampableLines
						totalLines={diff.rows.length}
						limit={DEFAULT_CLAMP_LINES}
						expanded={showAll}
						onToggle={() => setShowAll((v) => !v)}
						theme={theme}
					>
						<div className="divide-y" style={{ borderColor: 'var(--studio-line)' }}>
							{visibleFileSections.map((section, idx) => (
								<EditDiffTable
									key={`${section.filePath ?? 'file'}-${idx}`}
									rows={section.rows}
									filePath={section.filePath}
									added={section.added}
									removed={section.removed}
									showFileHeader={isMultiFile}
									theme={theme}
									onFileClick={onFileClick}
								/>
							))}
						</div>
					</ClampableLines>
				)}
			</div>
		);
	}

	// ------------------------------------------------------------------------
	// WRITE (clickable path + syntax-highlighted content)
	// ------------------------------------------------------------------------
	if (archetype === 'write') {
		const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
		const filePath =
			(typeof rec?.path === 'string' && rec.path) ||
			(typeof rec?.file_path === 'string' && rec.file_path) ||
			(typeof rec?.filePath === 'string' && rec.filePath) ||
			undefined;
		const content = typeof rec?.content === 'string' ? rec.content : '';
		const lines = content ? content.split(/\r?\n/) : [];
		const lang = languageFromFilePath(filePath);
		const errorOut = isFailed ? (extractReadableToolOutput(output) ?? '') : '';

		return (
			<div
				className="rounded-lg border overflow-hidden"
				data-studio-tool-card="write"
				data-tool-failed={isFailed || undefined}
			>
				<div className="flex items-center justify-between gap-2 px-3 py-1.5" data-studio-card-strip>
					<div className="flex items-center gap-2 min-w-0">
						<FileText className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
						{filePath && onFileClick ? (
							<button
								type="button"
								onClick={() => onFileClick(filePath)}
								className="flex items-center gap-1 font-mono text-xs truncate hover:underline cursor-pointer"
								style={{ color: theme.colors.textMain }}
								title={`Open ${filePath}`}
							>
								<span className="truncate">{compactDisplayPath(filePath)}</span>
								<ExternalLink
									className="w-3 h-3 shrink-0"
									style={{ color: theme.colors.textDim }}
								/>
							</button>
						) : (
							<span className="font-mono text-xs truncate" style={{ color: theme.colors.textMain }}>
								{filePath ? compactDisplayPath(filePath) : 'New file'}
							</span>
						)}
						{lines.length > 0 && (
							<span
								className="text-3xs tabular-nums shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								{lines.length} lines
							</span>
						)}
					</div>
					{content && <SubtleCopyButton text={content} theme={theme} label="Copy file content" />}
				</div>
				{errorOut && (
					<div
						className="px-3 py-2 border-b font-mono text-xs whitespace-pre-wrap break-words"
						style={{ color: theme.colors.error, borderColor: theme.colors.border }}
						data-studio-write-error
					>
						{errorOut}
					</div>
				)}
				{lines.length > 0 && (
					<ToolCodeView
						lines={lines}
						lineNumbers={lines.map((_, i) => i + 1)}
						language={lang}
						theme={theme}
					/>
				)}
			</div>
		);
	}

	// ------------------------------------------------------------------------
	// EVAL (result-first output + View script toggle)
	// ------------------------------------------------------------------------
	if (archetype === 'eval') {
		const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
		const code = typeof rec?.code === 'string' ? rec.code : '';
		const evalTitle =
			(typeof rec?.title === 'string' && rec.title.trim()) ||
			(typeof rec?.description === 'string' && rec.description.trim()) ||
			undefined;
		const lang =
			(typeof rec?.language === 'string' && rec.language) ||
			(typeof rec?.lang === 'string' && rec.lang) ||
			'javascript';
		const rawOut = extractReadableToolOutput(output) ?? '';
		const outLines = rawOut ? rawOut.split(/\r?\n/) : [];
		const visibleOutLines =
			showAll || outLines.length <= DEFAULT_CLAMP_LINES
				? outLines
				: outLines.slice(0, DEFAULT_CLAMP_LINES);

		return (
			<div
				className="rounded-lg border overflow-hidden"
				data-studio-tool-card="eval"
				data-tool-failed={isFailed || undefined}
			>
				<div className="flex items-center justify-between gap-2 px-3 py-1.5" data-studio-card-strip>
					<div
						className="flex items-center gap-2 text-3xs min-w-0"
						style={{ color: theme.colors.textDim }}
					>
						<span className="font-medium shrink-0">
							{showScript ? `Script (${lang})` : isFailed ? 'Error' : 'Result'}
						</span>
						{evalTitle && <span className="truncate">{evalTitle}</span>}
						{!showScript && outLines.length > 0 && (
							<span className="tabular-nums shrink-0">
								{outLines.length} {outLines.length === 1 ? 'line' : 'lines'}
							</span>
						)}
					</div>
					<div className="flex items-center gap-2 shrink-0">
						{code && (
							<button
								type="button"
								onClick={() => setShowScript((v) => !v)}
								className="flex items-center gap-1 text-3xs cursor-pointer hover:underline"
								style={{ color: theme.colors.textDim }}
							>
								<Code2 className="w-3 h-3" />
								<span>{showScript ? 'View result' : 'View script'}</span>
							</button>
						)}
						{(showScript ? code : rawOut) && (
							<SubtleCopyButton
								text={showScript ? code : rawOut}
								theme={theme}
								label={showScript ? 'Copy script' : 'Copy result'}
							/>
						)}
					</div>
				</div>

				{showScript ? (
					<ToolCodeView lines={code.split(/\r?\n/)} language={lang} theme={theme} />
				) : outLines.length > 0 ? (
					<ClampableLines
						totalLines={outLines.length}
						limit={DEFAULT_CLAMP_LINES}
						expanded={showAll}
						onToggle={() => setShowAll((v) => !v)}
						theme={theme}
					>
						<pre className="px-3 py-2 m-0 font-mono text-xs whitespace-pre-wrap break-words overflow-x-auto scrollbar-thin">
							{visibleOutLines.join('\n')}
						</pre>
					</ClampableLines>
				) : (
					<div className="px-3 py-2 text-xs" style={{ color: theme.colors.textDim }}>
						{isRunning ? 'Running...' : 'No output'}
					</div>
				)}
			</div>
		);
	}

	// ------------------------------------------------------------------------
	// SEARCH (grouped by file with clickable paths & highlighted matches)
	// ------------------------------------------------------------------------
	if (archetype === 'search') {
		const parsed = parseSearchResult(input, output);
		if (parsed.isEmpty) {
			return (
				<div className="rounded-lg border px-3 py-2 text-xs" data-studio-tool-card="search">
					<span style={{ color: theme.colors.textDim }}>No matches found</span>
				</div>
			);
		}
		if (parsed.groups.length > 0) {
			const maxGroups = showAll ? parsed.groups.length : 6;
			const visibleGroups = parsed.groups.slice(0, maxGroups);
			const hasHiddenGroups = parsed.groups.length > 6;
			const hasHiddenHits = visibleGroups.some((group) => group.hits.length > 5);
			const canExpandMore = hasHiddenGroups || hasHiddenHits;
			return (
				<div
					className="rounded-lg border overflow-hidden"
					data-studio-tool-card="search"
					data-tool-failed={isFailed || undefined}
				>
					<div
						className="flex items-center justify-between gap-2 px-3 py-1.5"
						data-studio-card-strip
					>
						<div
							className="flex items-center gap-2 text-3xs min-w-0"
							style={{ color: theme.colors.textDim }}
						>
							{parsed.query && (
								<span className="font-mono truncate" style={{ color: theme.colors.textMain }}>
									&ldquo;{parsed.query}&rdquo;
								</span>
							)}
							<span className="tabular-nums shrink-0">
								{parsed.totalMatches} {parsed.totalMatches === 1 ? 'match' : 'matches'} in{' '}
								{parsed.groups.length} {parsed.groups.length === 1 ? 'file' : 'files'}
							</span>
						</div>
						<SubtleCopyButton text={parsed.rawText} theme={theme} label="Copy search results" />
					</div>
					<div className="divide-y" style={{ borderColor: 'var(--studio-line)' }}>
						{visibleGroups.map((group) => (
							<div key={group.file} className="px-3 py-1.5">
								<div className="flex items-center justify-between gap-2 mb-1">
									{onFileClick ? (
										<button
											type="button"
											onClick={() => onFileClick(group.file)}
											className="flex items-center gap-1 font-mono text-xs font-medium truncate hover:underline cursor-pointer"
											style={{ color: theme.colors.textMain }}
										>
											<span className="truncate">{group.file}</span>
											<ExternalLink
												className="w-3 h-3 shrink-0"
												style={{ color: theme.colors.textDim }}
											/>
										</button>
									) : (
										<span className="font-mono text-xs font-medium truncate">{group.file}</span>
									)}
									<span
										className="text-3xs tabular-nums shrink-0"
										style={{ color: theme.colors.textDim }}
									>
										{group.hits.length}
									</span>
								</div>
								<div className="space-y-0.5 font-mono text-xs">
									{group.hits.slice(0, showAll ? group.hits.length : 5).map((hit, idx) => (
										<div key={idx} className="flex items-baseline gap-2 min-w-0">
											{hit.line !== undefined && (
												<span
													className="text-3xs tabular-nums shrink-0 select-none w-8 text-right"
													style={{ color: theme.colors.textDim }}
												>
													{hit.line}
												</span>
											)}
											<span className="truncate">
												{renderHighlightedHit(hit.text.trim(), parsed.query)}
											</span>
										</div>
									))}
								</div>
							</div>
						))}
					</div>
					{canExpandMore && (
						<div className="px-3 py-1" data-studio-clamp-bar>
							<button
								type="button"
								onClick={() => setShowAll((v) => !v)}
								className="text-3xs font-medium cursor-pointer hover:underline"
								style={{ color: theme.colors.textDim }}
							>
								{showAll
									? 'Show less'
									: hasHiddenGroups
										? `Show all ${parsed.totalMatches} matches across ${parsed.groups.length} files`
										: `Show all ${parsed.totalMatches} matches`}
							</button>
						</div>
					)}
				</div>
			);
		}
		if (parsed.fileList && parsed.fileList.length > 0) {
			const visibleFiles = showAll
				? parsed.fileList
				: parsed.fileList.slice(0, DEFAULT_CLAMP_LINES);
			return (
				<div
					className="rounded-lg border overflow-hidden"
					data-studio-tool-card="search"
					data-tool-failed={isFailed || undefined}
				>
					<div
						className="flex items-center justify-between gap-2 px-3 py-1.5"
						data-studio-card-strip
					>
						<span className="text-3xs tabular-nums" style={{ color: theme.colors.textDim }}>
							{parsed.fileList.length} {parsed.fileList.length === 1 ? 'file' : 'files'}
						</span>
						<SubtleCopyButton text={parsed.rawText} theme={theme} label="Copy file list" />
					</div>
					<div className="px-3 py-2 space-y-1 font-mono text-xs">
						{visibleFiles.map((file) => (
							<div key={file} className="truncate">
								{onFileClick ? (
									<button
										type="button"
										onClick={() => onFileClick(file)}
										className="hover:underline cursor-pointer truncate text-left"
										style={{ color: theme.colors.textMain }}
									>
										{file}
									</button>
								) : (
									<span>{file}</span>
								)}
							</div>
						))}
					</div>
					{parsed.fileList.length > DEFAULT_CLAMP_LINES && (
						<div className="px-3 py-1" data-studio-clamp-bar>
							<button
								type="button"
								onClick={() => setShowAll((v) => !v)}
								className="text-3xs font-medium cursor-pointer hover:underline"
								style={{ color: theme.colors.textDim }}
							>
								{showAll ? 'Show less' : `Show all ${parsed.fileList.length} files`}
							</button>
						</div>
					)}
				</div>
			);
		}
	}

	// ------------------------------------------------------------------------
	// TODO / CHECKLIST (clean structured task progress card)
	// ------------------------------------------------------------------------
	if (archetype === 'todo') {
		const parsed = parseTodoResult(input, output);
		if (parsed.items.length > 0) {
			return (
				<div
					className="rounded-lg border overflow-hidden"
					data-studio-tool-card="todo"
					data-tool-failed={isFailed || undefined}
				>
					<div
						className="flex items-center justify-between gap-2 px-3 py-1.5"
						data-studio-card-strip
					>
						<div
							className="flex items-center gap-1.5 text-3xs"
							style={{ color: theme.colors.textDim }}
						>
							<ListChecks className="w-3.5 h-3.5 shrink-0" />
							<span className="font-medium">Tasks</span>
							<span className="tabular-nums">
								{parsed.doneCount}/{parsed.totalCount} done
							</span>
						</div>
						{parsed.rawText && (
							<SubtleCopyButton text={parsed.rawText} theme={theme} label="Copy tasks" />
						)}
					</div>
					<div className="px-3 py-2 space-y-1.5 text-xs">
						{parsed.items.map((item, idx) => (
							<div key={idx} className="flex items-start gap-2 min-w-0">
								{item.status === 'done' ? (
									<CheckCircle2
										className="w-3.5 h-3.5 shrink-0 mt-0.5"
										style={{ color: theme.colors.success }}
									/>
								) : item.status === 'in_progress' ? (
									<CircleDot
										className="w-3.5 h-3.5 shrink-0 mt-0.5"
										style={{ color: theme.colors.accent }}
									/>
								) : (
									<Circle
										className="w-3.5 h-3.5 shrink-0 mt-0.5"
										style={{ color: theme.colors.textDim }}
									/>
								)}
								<span
									className={`min-w-0 break-words ${item.status === 'done' ? 'line-through' : item.status === 'in_progress' ? 'font-medium' : ''}`}
									style={{
										color: item.status === 'done' ? theme.colors.textDim : theme.colors.textMain,
									}}
								>
									{item.text}
								</span>
							</div>
						))}
					</div>
				</div>
			);
		}
	}

	// ------------------------------------------------------------------------
	// GENERIC FALLBACK (clean single card, no stacked header bars)
	// ------------------------------------------------------------------------
	const inputSections = formatToolInputSections(input);
	const rawOut = extractReadableToolOutput(output) ?? '';
	const outLines = rawOut ? rawOut.split(/\r?\n/) : [];
	const visibleOut =
		showAll || outLines.length <= DEFAULT_CLAMP_LINES
			? outLines
			: outLines.slice(0, DEFAULT_CLAMP_LINES);
	const copyPayload = rawOut || inputSections.map((s) => s.content).join('\n\n') || toolName;

	return (
		<div
			className="rounded-lg border overflow-hidden"
			data-studio-tool-card="generic"
			data-tool-failed={isFailed || undefined}
		>
			<div className="flex items-center justify-between gap-2 px-3 py-1.5" data-studio-card-strip>
				<span className="text-3xs font-medium" style={{ color: theme.colors.textDim }}>
					{isFailed
						? 'Error'
						: rawOut
							? `${outLines.length} ${outLines.length === 1 ? 'line' : 'lines'}`
							: 'Arguments'}
				</span>
				<SubtleCopyButton text={copyPayload} theme={theme} />
			</div>
			{inputSections.length > 0 && (
				<div
					className="px-3 py-2 border-b space-y-1.5"
					style={{ borderColor: 'var(--studio-line)' }}
				>
					{inputSections.map((section, idx) => (
						<pre
							key={idx}
							className="m-0 font-mono text-xs whitespace-pre-wrap break-words"
							style={{ color: theme.colors.textDim }}
						>
							{section.content}
						</pre>
					))}
				</div>
			)}
			{outLines.length > 0 && (
				<ClampableLines
					totalLines={outLines.length}
					limit={DEFAULT_CLAMP_LINES}
					expanded={showAll}
					onToggle={() => setShowAll((v) => !v)}
					theme={theme}
				>
					<pre className="px-3 py-2 m-0 font-mono text-xs whitespace-pre-wrap break-words overflow-x-auto scrollbar-thin">
						{visibleOut.join('\n')}
					</pre>
				</ClampableLines>
			)}
		</div>
	);
});
