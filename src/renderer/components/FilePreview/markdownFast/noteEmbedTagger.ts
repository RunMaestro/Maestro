/**
 * The Fast tier's half of Obsidian note embeds: a top-level embed line becomes a `fence` token of
 * `NOTE_EMBED_LANGUAGE`, which `tokensToBlocks` hands to the `NoteEmbed` component. The Rich tier does the same
 * to mdast in `Markdown/remarkNoteEmbed.ts`.
 *
 * Top level only, because this tier renders React blocks at the top level only: an embed inside a list or a
 * callout stays a link here.
 */

import { matchNoteEmbedLine, NOTE_EMBED_LANGUAGE } from '../../../../shared/obsidian/noteEmbed';
import type { ParserInstance, ParserToken } from './parser';

/** Rewrites `tokens` in place. `env` is the one `md.parse()` filled, so link references still resolve. */
export function applyNoteEmbeds(md: ParserInstance, tokens: ParserToken[], env: object): void {
	for (let i = tokens.length - 3; i >= 0; i--) {
		const [open, inline, close] = tokens.slice(i, i + 3);
		if (open.type !== 'paragraph_open' || open.level !== 0 || !open.map) continue;
		const lines = inline.content.split('\n');
		const embeds = lines.map(matchNoteEmbedLine);
		if (embeds.every((embed) => embed === null)) continue;

		const firstLine = open.map[0];
		const clone = (token: ParserToken, map: [number, number] | null): ParserToken =>
			Object.assign(Object.create(Object.getPrototypeOf(token)), token, { map });
		const parts: ParserToken[] = [];
		const pushParagraph = (from: number, to: number) => {
			const text = lines.slice(from, to).join('\n').trim();
			if (!text) return;
			const map: [number, number] = [firstLine + from, firstLine + to];
			const [parsed] = md.parseInline(text, env);
			parts.push(
				clone(open, map),
				Object.assign(clone(inline, map), { content: text, children: parsed.children }),
				clone(close, null)
			);
		};

		let paragraphStart = 0;
		embeds.forEach((embed, line) => {
			if (embed === null) return;
			pushParagraph(paragraphStart, line);
			paragraphStart = line + 1;
			parts.push(
				Object.assign(clone(open, [firstLine + line, firstLine + line + 1]), {
					type: 'fence',
					tag: 'code',
					nesting: 0,
					markup: '```',
					info: NOTE_EMBED_LANGUAGE,
					content: embed,
				})
			);
		});
		pushParagraph(paragraphStart, lines.length);
		tokens.splice(i, 3, ...parts);
	}
}
