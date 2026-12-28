/**
 * useMarkdownDataview - Dataview for the shared `<Markdown>` component (both the chat and the document preset).
 *
 * Active when a `DataviewSourceProvider` above names an agent, the Encore Feature is on, and the text holds
 * Dataview syntax. File Preview and Auto Run render through their own `ReactMarkdown` and wire
 * `dataviewSurface.ts` themselves; a `<Markdown>` inside a Dataview result (a markdown cell) already sits in a
 * document scope and stays inactive, so a result never queries again.
 *
 * The renderers (Luxon, the DQL value model, the DataviewJS host) load on the first message that needs them, so
 * a chat without Dataview pays nothing. Until they arrive the fence shows as code.
 */

import { useEffect, useMemo, useState } from 'react';
import { hasNoteEmbedSyntax } from '../../../shared/obsidian/noteEmbed';
import { useStableCallback } from '../../hooks/utils/useStableCallback';
import { openAgentFile } from '../../services/openAgentFile';
import { toggleDataviewTaskInFile } from '../../services/dataviewTaskToggle';
import { logger } from '../../utils/logger';
import {
	useDataviewDocument,
	useDataviewEnabled,
	type DataviewDocumentScope,
} from './components/DataviewDocumentContext';
import { useDataviewSource } from './components/DataviewSourceContext';

type DataviewSurfaceModule = typeof import('./components/dataviewSurface');

let loadedSurface: DataviewSurfaceModule | null = null;
let surfacePromise: Promise<DataviewSurfaceModule> | null = null;

function loadSurface(): Promise<DataviewSurfaceModule> {
	surfacePromise ??= import('./components/dataviewSurface').then(
		(module) => (loadedSurface = module),
		(error) => {
			// A later message tries again.
			surfacePromise = null;
			throw error;
		}
	);
	return surfacePromise;
}

/** A `dataview`, `dataviewjs`, or Obsidian Tasks `tasks` fence, or an inline code span that opens with `=` or `$=`. */
const DATAVIEW_SYNTAX = /(?:`{3,}|~{3,})[ \t]*(?:dataview|tasks\b)|`[ \t]?\$?=/;

export function hasDataviewSyntax(content: string): boolean {
	return DATAVIEW_SYNTAX.test(content);
}

export interface MarkdownDataview {
	surface: DataviewSurfaceModule;
	scope: DataviewDocumentScope;
}

export function useMarkdownDataview({
	content,
	onFileClick,
	sshRemoteId,
	noteEmbeds = false,
}: {
	content: string;
	onFileClick?: (path: string, options?: { openInNewTab?: boolean }) => void;
	sshRemoteId?: string;
	/** Whether this markdown draws Obsidian note embeds, where it is a note on disk. */
	noteEmbeds?: boolean;
}): MarkdownDataview | null {
	const source = useDataviewSource();
	const enabled = useDataviewEnabled();
	const nested = useDataviewDocument() !== null;
	const wanted = useMemo(
		() =>
			source !== null &&
			enabled &&
			!nested &&
			(hasDataviewSyntax(content) ||
				(noteEmbeds && Boolean(source.filePath) && hasNoteEmbedSyntax(content))),
		[source, enabled, nested, noteEmbeds, content]
	);

	const [surface, setSurface] = useState(loadedSurface);
	useEffect(() => {
		if (!wanted || surface) return;
		let live = true;
		loadSurface().then(
			(module) => {
				if (live) setSurface(module);
			},
			(error) => logger.warn('Dataview could not load', 'Dataview', error)
		);
		return () => {
			live = false;
		};
	}, [wanted, surface]);

	const openLink = useStableCallback(
		(absolutePath: string, options?: { openInNewTab?: boolean }) => {
			if (onFileClick) onFileClick(absolutePath, options);
			else if (source) (source.openFile ?? openAgentFile)(source.agentId, absolutePath);
		}
	);
	// Checked against the task's text in the file, never this markdown's own lines: it may be one section of the
	// note.
	const toggleOwnTask = useStableCallback(async (line: number, text: string): Promise<boolean> => {
		if (!source?.filePath) return false;
		return toggleDataviewTaskInFile({
			filePath: source.filePath,
			line,
			text,
			sshRemoteId: sshRemoteId ?? source.sshRemoteId,
		});
	});

	const scope = useMemo<DataviewDocumentScope | null>(
		() =>
			source && {
				agentId: source.agentId,
				filePath: source.filePath ?? null,
				sshRemoteId: sshRemoteId ?? source.sshRemoteId,
				openLink,
				toggleOwnTask,
				scripts: source.scripts,
				// The document preset loads them itself.
				showRemoteImages: true,
				background: source.background,
			},
		[source, sshRemoteId, openLink, toggleOwnTask]
	);

	return useMemo(
		() => (wanted && surface && scope ? { surface, scope } : null),
		[wanted, surface, scope]
	);
}
