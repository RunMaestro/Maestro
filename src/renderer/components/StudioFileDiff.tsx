import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
	Decoration,
	expandFromRawCode,
	getChangeKey,
	Diff,
	Hunk,
	markEdits,
	tokenize,
	type HunkData,
	type HunkTokens,
	type TokenNode,
} from 'react-diff-view';
import type { Theme } from '../types';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { notifyToast } from '../stores/notificationStore';
import type { ParsedFileDiff } from '../utils/gitDiffParser';
import { studioCodeColor } from '../utils/studioTheme';
import { languageFromFilePath } from './TerminalOutput/utils/toolPresentation';
import {
	highlightCodeToTokenLines,
	shikiTokenStyle,
	type ShikiToken,
} from '../utils/shiki/tokenize';
import type { GitDiffViewType } from './GitDiffViewer';
import type { StudioDiffReviewProps } from './StudioDiffStack';

/** Past this many lines a diff renders plain: the colors are not worth the wait. */
const MAX_TOKENIZED_CHANGES = 4000;

type Side = 'old' | 'new';

/** One side of a diff as source text, with blank lines where the diff skips ahead. */
function sideText(hunks: HunkData[], side: Side): string {
	const lines: string[] = [];
	for (const hunk of hunks) {
		for (const change of hunk.changes) {
			const line =
				change.type === 'normal'
					? side === 'old'
						? change.oldLineNumber
						: change.newLineNumber
					: change.type === (side === 'old' ? 'delete' : 'insert')
						? change.lineNumber
						: 0;
			if (line) lines[line - 1] = change.content;
		}
	}
	return Array.from(lines, (line) => line ?? '').join('\n');
}

interface DiffToken extends TokenNode {
	type: 'studio';
	value: string;
	token: ShikiToken;
	edited: boolean;
}

/** Cuts a line's syntax tokens where its changed ranges start and end. */
function mergeLine(marked: TokenNode[], colored: readonly ShikiToken[]): TokenNode[] {
	const edges: Array<{ end: number; edited: boolean }> = [];
	let end = 0;
	for (const node of marked) {
		const edited = node.type === 'edit';
		const text = edited
			? (node.children ?? []).map((child) => String(child.value ?? '')).join('')
			: String(node.value ?? '');
		end += text.length;
		edges.push({ end, edited });
	}
	const merged: DiffToken[] = [];
	let at = 0;
	let edge = 0;
	for (const token of colored) {
		let rest = token.content;
		while (rest) {
			while (edge < edges.length - 1 && edges[edge].end <= at) edge++;
			const room = edges[edge] ? edges[edge].end - at : rest.length;
			const value = room > 0 ? rest.slice(0, room) : rest;
			merged.push({ type: 'studio', value, token, edited: edges[edge]?.edited ?? false });
			at += value.length;
			rest = rest.slice(value.length);
		}
	}
	return merged;
}

const tokenRenderer =
	(theme: Theme) =>
	(node: TokenNode, renderDefault: (n: TokenNode, i: number) => unknown, i: number) => {
		if (node.type !== 'studio') return renderDefault(node, i) as JSX.Element;
		const { value, token, edited } = node as DiffToken;
		const style = shikiTokenStyle(token);
		return (
			<span
				key={i}
				style={
					token.color ? { ...style, color: studioCodeColor(token.color, theme, edited) } : style
				}
				data-diff-edit={edited || undefined}
			>
				{value}
			</span>
		);
	};

/** Whether a text is the one these hunks were cut from: a commit since then moves the lines. */
function isBaseOf(text: string, hunks: HunkData[]): boolean {
	const lines = text.split('\n');
	return hunks.every((hunk) =>
		hunk.changes.every((change) => {
			if (change.type === 'insert') return true;
			const at = change.type === 'normal' ? change.oldLineNumber : change.lineNumber;
			return lines[at - 1]?.replace(/\r$/, '') === change.content.replace(/\r$/, '');
		})
	);
}

/** Hidden lines shown per click, so a long file never opens at once. */
const EXPAND_LINES = 60;

/** One hunk set in Studio's diff: syntax colors, and the changed words of each line marked. */
export const StudioFileDiff = memo(function StudioFileDiff({
	file,
	diffIndex,
	theme,
	viewType,
	review,
	readBase,
}: {
	file: ParsedFileDiff;
	diffIndex: number;
	theme: Theme;
	viewType: GitDiffViewType;
	review?: StudioDiffReviewProps;
	/** Reads the text the old side was taken from. Left out, hidden lines stay hidden. */
	readBase?: (path: string) => Promise<{ content?: string; error?: string }>;
}) {
	const diff = file.parsedDiff[diffIndex];
	const [source, setSource] = useState<string>();
	const [expanded, setExpanded] = useState<HunkData[] | null>(null);
	useEffect(() => {
		setExpanded(null);
		setSource(undefined);
	}, [diff]);
	const hunks = expanded ?? diff.hunks;
	const latest = useRef({ diff, hunks });
	latest.current = { diff, hunks };
	const plain = useMemo<HunkTokens | null>(() => {
		const changes = hunks.reduce((sum, hunk) => sum + hunk.changes.length, 0);
		if (changes > MAX_TOKENIZED_CHANGES) return null;
		return tokenize(hunks, { enhancers: [markEdits(hunks, { type: 'block' })] });
	}, [hunks]);
	const [colored, setColored] = useState<HunkTokens | null>(null);
	const language = languageFromFilePath(file.isDeletedFile ? file.oldPath : file.newPath);

	useEffect(() => {
		setColored(null);
		if (!plain) return;
		let stale = false;
		const side = (name: Side) =>
			highlightCodeToTokenLines(sideText(hunks, name), language, theme.mode, 'StudioFileDiff').then(
				(lines) =>
					lines ? plain[name].map((marked, i) => mergeLine(marked, lines[i] ?? [])) : plain[name]
			);
		void Promise.all([side('old'), side('new')]).then(([old, next]) => {
			if (!stale) setColored({ old, new: next });
		});
		return () => {
			stale = true;
		};
	}, [plain, hunks, language, theme.mode]);
	const renderToken = useMemo(() => tokenRenderer(theme), [theme]);
	const phone = usePhoneLayout();
	const commentable = useMemo(
		() => new Set(diff.hunks.flatMap((hunk) => hunk.changes.map((change) => getChangeKey(change)))),
		[diff.hunks]
	);

	// The lines between two changes, read when asked for.
	const canExpand = !!readBase && !file.isNewFile && !file.isDeletedFile;
	const sourceLines = source?.replace(/\n$/, '').split('\n').length;
	const expand = async (from: number, to?: number) => {
		let text = source;
		if (text === undefined) {
			const base = await readBase!(file.oldPath);
			if (latest.current.diff !== diff) return;
			text = base.content;
			if (text === undefined || !isBaseOf(text, diff.hunks)) {
				notifyToast({
					color: 'yellow',
					title: 'Hidden lines not shown',
					message:
						text === undefined
							? base.error || 'The file could not be read.'
							: 'The file was committed since this comparison was made. Open the review again.',
				});
				return;
			}
			setSource(text);
		}
		const end = to ?? Math.min(from + EXPAND_LINES, text.replace(/\n$/, '').split('\n').length + 1);
		// The lines nearest the change below come first; at the end of a file, the next ones do.
		const start = to === undefined ? from : Math.max(from, to - EXPAND_LINES);
		// A value, not an updater: React may replay an updater on every render, and a new
		// array each time would tokenize, color and render again without end.
		latest.current.hunks = expandFromRawCode(latest.current.hunks, text, start, end);
		setExpanded(latest.current.hunks);
	};
	const gap = (from: number, to?: number) => {
		if (!canExpand || (to !== undefined && to <= from)) return null;
		const hidden = to === undefined ? undefined : to - from;
		return (
			<Decoration key={`gap-${from}`}>
				<button
					type="button"
					data-studio-diff-expand
					onClick={() => void expand(from, to)}
					style={{ color: theme.colors.textDim }}
				>
					{hidden === undefined
						? 'Show lines below'
						: hidden > EXPAND_LINES
							? `Show ${EXPAND_LINES} of ${hidden} hidden lines`
							: `Show ${hidden} hidden ${hidden === 1 ? 'line' : 'lines'}`}
				</button>
			</Decoration>
		);
	};

	return (
		<Diff
			viewType={viewType}
			diffType={diff.type}
			hunks={hunks}
			tokens={colored ?? plain}
			renderToken={renderToken}
			widgets={review?.getWidgets(file)}
			selectedChanges={review?.getSelectedChanges(file)}
			gutterEvents={review?.getGutterEvents(file)}
			renderGutter={
				review &&
				((options) => {
					// A phone draws one number column, so a removed line shows its old number there.
					if (phone && options.change.type === 'delete' && options.side === 'new') {
						return options.change.lineNumber;
					}
					return commentable.has(getChangeKey(options.change))
						? review.renderGutter(options)
						: options.renderDefault();
				})
			}
		>
			{(items) => {
				const rows = items.flatMap((hunk, index) => {
					const previous = items[index - 1];
					const from = previous ? previous.oldStart + previous.oldLines : 1;
					return [gap(from, hunk.oldStart), <Hunk key={hunk.oldStart} hunk={hunk} />];
				});
				const last = items[items.length - 1];
				if (last) rows.push(gap(last.oldStart + last.oldLines, sourceLines && sourceLines + 1));
				return rows.filter((row) => row !== null);
			}}
		</Diff>
	);
});
