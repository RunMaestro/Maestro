import { memo, useEffect, useMemo, useState } from 'react';
import {
	Diff,
	Hunk,
	markEdits,
	tokenize,
	type HunkData,
	type HunkTokens,
	type TokenNode,
} from 'react-diff-view';
import type { Theme } from '../types';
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

/** One hunk set in Studio's diff: syntax colors, and the changed words of each line marked. */
export const StudioFileDiff = memo(function StudioFileDiff({
	file,
	diffIndex,
	theme,
	viewType,
	review,
}: {
	file: ParsedFileDiff;
	diffIndex: number;
	theme: Theme;
	viewType: GitDiffViewType;
	review?: StudioDiffReviewProps;
}) {
	const diff = file.parsedDiff[diffIndex];
	const { hunks } = diff;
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
			renderGutter={review?.renderGutter}
		>
			{(items) => items.map((hunk) => <Hunk key={hunk.content} hunk={hunk} />)}
		</Diff>
	);
});
