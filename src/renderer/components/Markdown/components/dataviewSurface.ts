/**
 * dataviewSurface - how a surface opts into Dataview rendering (D3, D7).
 *
 * Every `<Markdown>` opts in through `useMarkdownDataview`, which loads this
 * module on demand; a surface only names its agent with `DataviewSourceProvider`.
 * File Preview (Rich and Fast tiers) and the Auto Run preview own their
 * `ReactMarkdown`, so each one reads `useDataviewEnabled()`, adds
 * `withDataviewLanguageRenderers()` to its `customLanguageRenderers` (`dataview`,
 * `dataviewjs`, and Obsidian Tasks `tasks` fences), passes `dataviewInlineCodeRenderer()` as
 * `renderInlineCode` (`= expr` and `$= expr` spans), and wraps its rendered
 * markdown in a `DataviewDocumentProvider`. With the Encore Feature off,
 * all three return the surface's own values unchanged, so a `dataview` fence
 * renders as the ordinary highlighted code it always was and nothing of Dataview
 * is mounted (zero footprint). The chat preset uses
 * `DATAVIEW_CHAT_LANGUAGE_RENDERERS` for its fences instead.
 */

import type React from 'react';
import type { Theme } from '../../../types';
import { DataviewBlock, TasksBlock } from './DataviewBlock';
import { createDataviewInlineCodeRenderer } from './DataviewInlineQuery';
import { DataviewJsBlock } from './DataviewJsBlock';
import { createDataviewJsInlineCodeRenderer } from './DataviewJsInlineQuery';
import { NoteEmbed } from './NoteEmbed';
import { NOTE_EMBED_LANGUAGE } from '../../../../shared/obsidian/noteEmbed';

export { DataviewDocumentProvider } from './DataviewDocumentProvider';
export { useDataviewEnabled } from './DataviewDocumentContext';
export { DATAVIEW_CHAT_LANGUAGE_RENDERERS } from './DataviewChatBlocks';

/** The shape of a `customLanguageRenderers` map (`createMarkdownComponents()`). */
export type LanguageRenderers = Record<string, React.ComponentType<{ code: string; theme: Theme }>>;

/**
 * The fence languages the plugin renders in a note, each to its block component. `NOTE_EMBED_LANGUAGE` is the
 * fence `remarkNoteEmbed` and the Fast tier make of an `![[embed]]` line; chat makes none.
 */
export const DATAVIEW_LANGUAGE_RENDERERS: LanguageRenderers = Object.freeze({
	dataview: DataviewBlock,
	dataviewjs: DataviewJsBlock,
	tasks: TasksBlock,
	[NOTE_EMBED_LANGUAGE]: NoteEmbed,
});

/** The surface's renderers plus Dataview's while the feature is on; the surface's own otherwise. */
export function withDataviewLanguageRenderers(
	renderers: LanguageRenderers,
	enabled: boolean
): LanguageRenderers {
	return enabled ? { ...renderers, ...DATAVIEW_LANGUAGE_RENDERERS } : renderers;
}

/**
 * The `renderInlineCode` option for inline `` `= expr` `` and `` `$= expr` `` spans, or undefined while the
 * feature is off.
 */
export function dataviewInlineCodeRenderer(
	theme: Theme,
	enabled: boolean
): ((code: string, fallback: React.ReactElement) => React.ReactNode | null) | undefined {
	if (!enabled) return undefined;
	const renderJs = createDataviewJsInlineCodeRenderer(theme);
	const renderDql = createDataviewInlineCodeRenderer(theme);
	return (code, fallback) => renderJs(code, fallback) ?? renderDql(code, fallback);
}
