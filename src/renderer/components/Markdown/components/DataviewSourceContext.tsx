/**
 * DataviewSourceContext - whose vault the markdown below it may query.
 *
 * A surface that renders markdown for ONE agent wraps it in `DataviewSourceProvider`, and every `<Markdown>`
 * inside renders `dataview` and `dataviewjs` fences and inline `= expr` / `$= expr` spans (`useMarkdownDataview`).
 * Name the note too (`filePath`) when the markdown is a file on disk: it binds `this`. Without one, as for a chat
 * message, queries run in the agent's vault and `this` is empty.
 *
 * Markdown with no agent behind it (release notes, third-party Marketplace and Symphony pages, digests over many
 * agents) has no vault to query, gets no provider, and keeps the fence as code.
 *
 * This module is light on purpose: every chat surface imports it, and the Dataview renderers load on demand.
 */

import { createContext, useContext, useMemo } from 'react';

export interface DataviewSource {
	agentId: string;
	/** Absolute path of the note the markdown is, if it is one. */
	filePath?: string | null;
	sshRemoteId?: string | null;
	/** Open a result's link when the markdown has no `onFileClick`. Defaults to the agent's File Preview. */
	openFile?: (agentId: string, absolutePath: string) => void;
	/**
	 * False in a window that cannot host the DataviewJS guest (Quick Chat and the cadenza HUD have no
	 * `webviewTag`): scripts stay code there. Default true.
	 */
	scripts?: boolean;
	/** What the surface paints behind its markdown, when that is not `bgMain`: the DataviewJS guest sits on it. */
	background?: string;
}

const DataviewSourceContext = createContext<DataviewSource | null>(null);

export function useDataviewSource(): DataviewSource | null {
	return useContext(DataviewSourceContext);
}

/** Names the agent (and note) of the markdown inside. No `agentId` yet means no Dataview. */
export function DataviewSourceProvider({
	agentId,
	filePath = null,
	sshRemoteId = null,
	openFile,
	scripts = true,
	background,
	children,
}: Omit<DataviewSource, 'agentId'> & {
	agentId: string | null | undefined;
	children: React.ReactNode;
}) {
	const source = useMemo<DataviewSource | null>(
		() => (agentId ? { agentId, filePath, sshRemoteId, openFile, scripts, background } : null),
		[agentId, filePath, sshRemoteId, openFile, scripts, background]
	);
	return <DataviewSourceContext.Provider value={source}>{children}</DataviewSourceContext.Provider>;
}
