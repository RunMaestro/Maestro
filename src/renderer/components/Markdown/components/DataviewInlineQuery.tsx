/**
 * DataviewInlineQuery - an inline `` `= expr` `` code span evaluated by Dataview
 * (DV-1, DV-7, DV-9, DV-10, D7).
 *
 * The surface opts in by passing `createDataviewInlineCodeRenderer(theme)` as its
 * `renderInlineCode` option. Inside, the same guards as `DataviewBlock` apply:
 * outside a `DataviewDocumentContext`, with the Encore Feature off, or in an
 * untitled buffer the span renders as the plain code it was. In markdown that is
 * no note (a chat message), a span without an answer stays code too.
 *
 * The expression runs in main (`window.maestro.dataview.queryInline`) with `this`
 * bound to the note on screen, and the value renders through `DataviewValue`, so
 * links, dates, and lists look the way they do in a block's table. The answer is
 * cached and refreshed on `dataview:changed` like a block's.
 */

import React, { useCallback } from 'react';
import type { Theme } from '../../../types';
import {
	DataviewSettings,
	reviveDataviewInlineResult,
	type DataviewQueryResponse,
	type RevivedDataviewInlineResult,
} from '../../../../shared/dataview';
import { useLiveDataviewResult } from '../../../hooks/file/useLiveDataviewResult';
import { ipcErrorMessage } from '../../../utils/ipcErrorMessage';
import { useActiveDataviewDocument, type DataviewDocumentScope } from './DataviewDocumentContext';
import { DataviewValue, DataviewValueProvider } from './DataviewValue';
import { DataviewInlineRefreshing } from './DataviewLoading';

type DataviewInlineData = DataviewQueryResponse<RevivedDataviewInlineResult>;

/**
 * The expression of an inline query span (`= this.file.name` gives
 * `this.file.name`), or null when the span is not one: no `=` prefix, or
 * nothing after it.
 */
export function parseDataviewInlineQuery(code: string): string | null {
	const prefix = DataviewSettings.inlineQueryPrefix;
	if (!code.startsWith(prefix)) return null;
	const expression = code.slice(prefix.length).trim();
	return expression || null;
}

/** The cache key of one inline span's value. */
export function dataviewInlineCacheKey(
	agentId: string,
	filePath: string | null,
	expression: string
): string {
	return JSON.stringify(['dataview:inline', agentId, filePath, expression]);
}

/** The `renderInlineCode` option of `createMarkdownComponents()` for a Dataview surface. */
export function createDataviewInlineCodeRenderer(
	theme: Theme
): (code: string, fallback: React.ReactElement) => React.ReactNode | null {
	return (code, fallback) => {
		const expression = parseDataviewInlineQuery(code);
		return expression === null ? null : (
			<DataviewInlineQuery expression={expression} theme={theme} fallback={fallback} />
		);
	};
}

export interface DataviewInlineQueryProps {
	/** The expression, without its `=` prefix. */
	expression: string;
	theme: Theme;
	/** The span as plain code, shown wherever Dataview does not apply. */
	fallback: React.ReactElement;
}

export function DataviewInlineQuery({ expression, theme, fallback }: DataviewInlineQueryProps) {
	const doc = useActiveDataviewDocument();
	if (!doc) return fallback;
	return <InlineQueryView expression={expression} theme={theme} fallback={fallback} doc={doc} />;
}

function hasInlineAnswer(data: DataviewInlineData | undefined): boolean {
	return data?.result.kind === 'value' && data.result.value !== null;
}

function InlineQueryView({
	expression,
	theme,
	fallback,
	doc,
}: DataviewInlineQueryProps & { doc: DataviewDocumentScope }) {
	const { agentId, filePath } = doc;
	const key = dataviewInlineCacheKey(agentId, filePath, expression);
	const fetchValue = useCallback(async (): Promise<DataviewInlineData> => {
		try {
			const response = await window.maestro.dataview.queryInline({
				filePath,
				expression,
				agentId,
			});
			return { ...response, result: reviveDataviewInlineResult(response.result) };
		} catch (error) {
			throw new Error(ipcErrorMessage(error));
		}
	}, [agentId, filePath, expression]);
	const { data, error, loading, refreshing } = useLiveDataviewResult(key, fetchValue);

	// Markdown that is no note is usually about code, where `=>`, `== null`, or a spreadsheet's `=A1+1` is
	// text, not a query. Only an expression with an answer replaces its source there.
	if (filePath === null && !loading && !hasInlineAnswer(data)) return fallback;

	if (data?.result.kind === 'value') {
		return (
			<span
				className="dataview dataview-inline-query"
				data-dataview-inline=""
				title={filePath === null ? `= ${expression}` : undefined}
			>
				<DataviewInlineRefreshing refreshing={refreshing}>
					<DataviewValueProvider root={data.root} theme={theme}>
						<DataviewValue value={data.result.value} />
					</DataviewValueProvider>
				</DataviewInlineRefreshing>
			</span>
		);
	}
	const message = data?.result.kind === 'error' ? data.result.message : !loading ? error : null;
	if (message) {
		// Upstream's wording.
		return (
			<DataviewInlineError theme={theme} title={message}>
				Dataview (for inline query &apos;{expression}&apos;): {message}
			</DataviewInlineError>
		);
	}
	// While the first answer is on its way, the span keeps its source in place, dimmed.
	return (
		<span data-dataview-inline-placeholder="" aria-busy="true" style={{ opacity: 0.5 }}>
			{fallback}
		</span>
	);
}

/** An inline span's error text: a themed chip, since a block callout would break the line. */
export function DataviewInlineError({
	theme,
	title,
	children,
}: {
	theme: Theme;
	title: string;
	children: React.ReactNode;
}) {
	return (
		<span
			data-dataview-inline-error=""
			title={title}
			style={{
				color: theme.colors.error,
				fontFamily: 'var(--maestro-font-mono, ui-monospace, SFMono-Regular, monospace)',
				fontSize: '0.85em',
			}}
		>
			{children}
		</span>
	);
}
