/**
 * DataviewDocumentContext - the document a `dataview` block belongs to (D7).
 *
 * A `customLanguageRenderers` entry receives only `{ code, theme }`, so the note's
 * path, the owning agent, and the surface's own link and task handlers reach the
 * block through this context instead. File Preview (Rich and Fast tiers) and the
 * Auto Run preview each wrap their rendered markdown in a provider; the shared
 * `<Markdown>` component provides one when a `DataviewSourceProvider` names an agent
 * above it (`useMarkdownDataview`). With no provider, the block renders the fence as
 * ordinary code, which is what keeps Dataview out of markdown that belongs to no
 * agent (release notes, Marketplace and Symphony pages).
 *
 * A context rather than a renderer closed over the path: Auto Run's component map
 * does not rebuild on a same-folder document switch, so a closed-over path would go
 * stale, while a context value change re-renders the blocks in place.
 */

import { createContext, useContext, useMemo } from 'react';
import { dataviewContentHash } from '../../../../shared/dataview/renderCache';
import { useSettingsStore } from '../../../stores/settingsStore';

export interface DataviewDocumentScope {
	/**
	 * Absolute path of the note on screen. It binds `this` for every block in it. Null when the markdown is no
	 * note (an agent's message): queries run in the agent's vault with an empty `this`. Empty for an untitled
	 * buffer, which renders no Dataview.
	 */
	filePath: string | null;
	/** The agent that owns the note: its cwd is the fallback vault root, its SSH remote the host. */
	agentId: string;
	/** The agent's SSH remote, when the note lives on one. */
	sshRemoteId?: string | null;
	/** Open a file the way a clicked `[[link]]` in this surface opens it. Takes an ABSOLUTE path. */
	openLink: (absolutePath: string, options?: { openInNewTab?: boolean }) => void;
	/**
	 * Toggle a task in the note on screen through the surface's own checkbox path
	 * (its unsaved-edit guard and write queue). Takes the 1-based source line and
	 * the task's text, and resolves false when nothing was written.
	 */
	toggleOwnTask?: (sourceLine: number, text: string) => Promise<boolean>;
	/** False where this window cannot host the DataviewJS guest: scripts stay code. Default true. */
	scripts?: boolean;
	/** Whether the surface loads images from the web. An embedded note follows it. Default false. */
	showRemoteImages?: boolean;
	/** The color behind the note, where it is not the theme's `bgMain`. The DataviewJS guest paints it. */
	background?: string;
	/**
	 * `dataviewContentHash()` of the note's text as it renders. Set, it keys the on-disk render cache: a block
	 * of a note that opens unchanged shows its last output without running. Unset (an agent's message), blocks
	 * always run.
	 */
	contentHash?: string;
}

export const DataviewDocumentContext = createContext<DataviewDocumentScope | null>(null);

/** The surrounding document scope, or null outside a Dataview surface. */
export function useDataviewDocument(): DataviewDocumentScope | null {
	return useContext(DataviewDocumentContext);
}

/** The note's {@link DataviewDocumentScope.contentHash}, recomputed only when its text changes. */
export function useDataviewContentHash(content: string, enabled: boolean): string | undefined {
	return useMemo(() => (enabled ? dataviewContentHash(content) : undefined), [content, enabled]);
}

/** Whether the Dataview Encore Feature is on. */
export function useDataviewEnabled(): boolean {
	return useSettingsStore((s) => s.encoreFeatures?.dataview === true);
}

/**
 * The scope a block or span renders its result for, or null where it stays plain code: outside a provider, with
 * the Encore Feature off, or in an untitled buffer.
 */
export function useActiveDataviewDocument(): DataviewDocumentScope | null {
	const doc = useDataviewDocument();
	const enabled = useDataviewEnabled();
	return enabled && doc && doc.filePath !== '' ? doc : null;
}
