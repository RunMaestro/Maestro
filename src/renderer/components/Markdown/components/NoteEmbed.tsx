/**
 * NoteEmbed - an Obsidian note embed (`![[Note]]`, `![[Note#Heading]]`, `![[Note#^block]]`) drawn in place: the
 * embedded note, section, or block under a title that opens the note.
 *
 * The `customLanguageRenderers` entry for the fence both preview tiers make of an embed line
 * (`remarkNoteEmbed`, `markdownFast/noteEmbedTagger.ts`). Main resolves the link and reads the note
 * (`dataview:noteEmbed`), so an embed on an SSH remote works like a local one, and it is read again when the
 * vault changes.
 *
 * The content renders as a note of its own: its queries bind `this` to it, its links and images resolve from it,
 * and its own embeds render too, down to {@link MAX_EMBED_DEPTH}. A note never shows inside itself. Its
 * checkboxes are read-only: the note is edited where it lives.
 */

import React, { createContext, useCallback, useContext, useMemo } from 'react';
import { FileText } from 'lucide-react';
import type { Theme } from '../../../types';
import type { DataviewNoteEmbed, DataviewQueryResponse } from '../../../../shared/dataview';
import { isAbsolutePath, joinPath } from '../../../../shared/formatters';
import { parseNoteEmbed } from '../../../../shared/obsidian/noteEmbed';
import { parseWikiReference, wikiReferenceLabel } from '../../../../shared/wikiReference';
import { useLiveDataviewResult } from '../../../hooks/file/useLiveDataviewResult';
import { ipcErrorMessage } from '../../../utils/ipcErrorMessage';
import { pathToFileUrl } from '../../../utils/openFileUrl';
import { MarkdownImage } from '../../FilePreview/MarkdownImage';
import { SkeletonBox } from '../../ui/SkeletonBox';
import { Markdown } from '../Markdown';
import { hardBreakInlineFields } from '../preprocess';
import { remarkDataviewWikiLinks } from '../remarkDataviewCell';
import {
	DataviewDocumentContext,
	useActiveDataviewDocument,
	type DataviewDocumentScope,
} from './DataviewDocumentContext';
import { DataviewSourceProvider } from './DataviewSourceContext';
import { openExternal, openVaultReference } from './DataviewValue';

/** How many embeds deep a note is drawn. A deeper embed shows as a link. */
export const MAX_EMBED_DEPTH = 3;

const EMBED_REMARK_PLUGINS = [remarkDataviewWikiLinks];

interface EmbedTrail {
	/** The note on screen, then each embed on the way down to here ({@link trailKey}). */
	keys: readonly string[];
	showRemoteImages: boolean;
}

const EmbedTrailContext = createContext<EmbedTrail | null>(null);

function trailKey(absolutePath: string, reference: string): string {
	const { headings, blockId } = parseWikiReference(reference);
	return JSON.stringify([absolutePath, headings, blockId ?? null]);
}

export interface NoteEmbedProps {
	/** The text between the embed's brackets. */
	code: string;
	theme: Theme;
}

export function NoteEmbed({ code, theme }: NoteEmbedProps) {
	const doc = useActiveDataviewDocument();
	if (!doc?.filePath) return <p>{`![[${code}]]`}</p>;
	return <NoteEmbedView code={code} theme={theme} doc={doc} filePath={doc.filePath} />;
}

function NoteEmbedView({
	code,
	theme,
	doc,
	filePath,
}: NoteEmbedProps & { doc: DataviewDocumentScope; filePath: string }) {
	const { agentId } = doc;
	const { reference, alias } = useMemo(() => parseNoteEmbed(code), [code]);
	const parentTrail = useContext(EmbedTrailContext);
	const trail = useMemo<EmbedTrail>(
		() =>
			parentTrail ?? {
				keys: [trailKey(filePath, '')],
				showRemoteImages: doc.showRemoteImages ?? false,
			},
		[parentTrail, filePath, doc.showRemoteImages]
	);

	const fetchEmbed = useCallback(async (): Promise<DataviewQueryResponse<DataviewNoteEmbed>> => {
		try {
			return await window.maestro.dataview.noteEmbed({ filePath, agentId, reference });
		} catch (error) {
			throw new Error(ipcErrorMessage(error));
		}
	}, [filePath, agentId, reference]);
	const { data, error, loading } = useLiveDataviewResult(
		`note-embed:${JSON.stringify([agentId, filePath, reference])}`,
		fetchEmbed
	);

	// The Fast tier opens anchors from its container; the links in here open themselves.
	const stopLinkClick = useCallback((event: React.MouseEvent) => {
		if ((event.target as HTMLElement).closest?.('a')) event.stopPropagation();
	}, []);

	const result = data?.result;
	const notePath =
		data && result && 'path' in result ? joinPath(data.root, result.path) : undefined;
	const label = alias ?? wikiReferenceLabel(parseWikiReference(reference));

	let body: React.ReactNode = null;
	if (data && result?.kind === 'note' && notePath) {
		const key = trailKey(notePath, reference);
		if (trail.keys.includes(key)) {
			body = <EmbedNotice theme={theme}>Already shown above</EmbedNotice>;
		} else if (trail.keys.length > MAX_EMBED_DEPTH) {
			body = <EmbedNotice theme={theme}>Open the note to read it</EmbedNotice>;
		} else {
			body = (
				<EmbedTrailContext.Provider value={extendTrail(trail, key)}>
					<EmbeddedNote
						markdown={result.markdown}
						images={result.images}
						notePath={notePath}
						root={data.root}
						theme={theme}
						doc={doc}
						showRemoteImages={trail.showRemoteImages}
					/>
				</EmbedTrailContext.Provider>
			);
		}
	} else if (result?.kind === 'missing-note') {
		body = <EmbedNotice theme={theme}>Note not found</EmbedNotice>;
	} else if (result?.kind === 'missing-section') {
		body = <EmbedNotice theme={theme}>The note has no such heading or block</EmbedNotice>;
	} else if (result?.kind === 'error') {
		body = <EmbedNotice theme={theme}>{result.message}</EmbedNotice>;
	} else if (!result) {
		body =
			error && !loading ? (
				<EmbedNotice theme={theme}>{error}</EmbedNotice>
			) : (
				<div aria-busy="true" aria-label="Loading note">
					<SkeletonBox theme={theme} style={{ height: 10, width: '70%' }} />
				</div>
			);
	}

	return (
		<div
			data-note-embed=""
			onClick={stopLinkClick}
			style={{
				borderLeft: `2px solid ${theme.colors.accent}`,
				padding: '2px 0 2px 14px',
				margin: '0.75em 0',
			}}
		>
			<button
				type="button"
				disabled={!notePath}
				onClick={(event) =>
					notePath && doc.openLink(notePath, { openInNewTab: event.metaKey || event.ctrlKey })
				}
				title={notePath ?? reference}
				className="flex items-center gap-1.5 max-w-full text-xs font-medium"
				style={{
					color: notePath ? theme.colors.accent : theme.colors.textDim,
					cursor: notePath ? 'pointer' : 'default',
				}}
			>
				<FileText className="w-3.5 h-3.5 shrink-0" />
				<span className="truncate">{label}</span>
			</button>
			{body}
		</div>
	);
}

function extendTrail(trail: EmbedTrail, key: string): EmbedTrail {
	return { ...trail, keys: [...trail.keys, key] };
}

function EmbedNotice({ theme, children }: { theme: Theme; children: React.ReactNode }) {
	return (
		<div className="text-xs" style={{ color: theme.colors.textDim }}>
			{children}
		</div>
	);
}

interface EmbeddedNoteProps {
	markdown: string;
	images: Record<string, string>;
	notePath: string;
	root: string;
	theme: Theme;
	doc: DataviewDocumentScope;
	showRemoteImages: boolean;
}

function EmbeddedNote({
	markdown,
	images,
	notePath,
	root,
	theme,
	doc,
	showRemoteImages,
}: EmbeddedNoteProps) {
	const { agentId, openLink } = doc;
	const sshRemoteId = doc.sshRemoteId ?? undefined;

	const openReference = useCallback(
		(target: string, options?: { openInNewTab?: boolean }) => {
			if (isAbsolutePath(target)) openLink(target, options);
			else if (target.startsWith('#')) openLink(notePath, options);
			else
				void openVaultReference({ agentId, filePath: notePath, openLink }, root, target, options);
		},
		[agentId, notePath, openLink, root]
	);

	// Keyed on the text of the map: every vault change brings a new, usually equal, object, and a new component
	// type would remount every image.
	const imagesJson = JSON.stringify(images);
	const imageRenderer = useMemo(() => {
		const paths = JSON.parse(imagesJson) as Record<string, string>;
		return function EmbeddedNoteImage(props: {
			src?: string;
			alt?: string;
			'data-maestro-image'?: string;
			'data-maestro-width'?: string;
		}) {
			// Only an `![[image]]` carries this; its alt text is the name as written.
			const name = props['data-maestro-image'] ? (props.alt ?? '') : '';
			const vaultPath = Object.prototype.hasOwnProperty.call(paths, name) ? paths[name] : undefined;
			return (
				<MarkdownImage
					src={vaultPath ? pathToFileUrl(joinPath(root, vaultPath)) : name || props.src}
					alt={props.alt}
					markdownFilePath={notePath}
					theme={theme}
					showRemoteImages={showRemoteImages}
					projectRoot={root}
					width={Number(props['data-maestro-width']) || undefined}
					onOpenFile={openLink}
					sshRemoteId={sshRemoteId}
				/>
			);
		};
	}, [imagesJson, root, notePath, theme, showRemoteImages, openLink, sshRemoteId]);

	const content = useMemo(() => hardBreakInlineFields(markdown), [markdown]);

	return (
		// The embedded note is its own document. Without the reset, the note around it would stay the one its
		// queries bind to.
		<DataviewDocumentContext.Provider value={null}>
			<DataviewSourceProvider
				agentId={agentId}
				filePath={notePath}
				sshRemoteId={doc.sshRemoteId}
				scripts={doc.scripts}
				background={doc.background}
			>
				<Markdown
					preset="document"
					content={content}
					theme={theme}
					frontmatter={false}
					allowRawHtml
					projectRoot={root}
					sshRemoteId={sshRemoteId}
					onFileClick={openReference}
					onExternalLinkClick={openExternal}
					extraRemarkPlugins={EMBED_REMARK_PLUGINS}
					imageRenderer={imageRenderer}
				/>
			</DataviewSourceProvider>
		</DataviewDocumentContext.Provider>
	);
}
