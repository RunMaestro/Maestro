import type { ParserInstance, ParserToken } from './parser';
import { alertFoldIconMarkup, alertIconMarkup } from '../../Markdown/alertMeta';
import { ALERT_TITLE_CLASS, alertClassNames, parseAlertMarker } from '../../Markdown/remarkAlert';

/**
 * Fast-tier counterpart to `remarkAlert`: turns a blockquote whose first line is
 * `[!label]` into a styled callout.
 *
 * The Rich path tags the blockquote with a class and lets `<AlertCallout>` draw
 * the header. The Fast path has no React - it renders markdown-it tokens to HTML
 * strings - so it tags the same class AND injects the header markup as an
 * `html_block` token. Icon geometry comes from the shared `alertMeta` module and
 * matching from `parseAlertMarker`, so the two tiers cannot drift.
 *
 * Colors stay out of here: the header uses `currentColor` and the generated
 * stylesheet (`proseStyles.ts`) supplies the per-type accent, which keeps this
 * transform pure and theme-independent so `buildBlocks` stays cacheable.
 *
 * Text after the marker on the same line is the title and replaces the label.
 *
 * A callout with a fold marker becomes a native `<details>`, so it opens and closes
 * with no script. The reader's choice lives in the DOM: a block that scrolls far
 * enough away to unmount comes back as the author wrote it.
 */

/**
 * Index of the first line break outside any inline mark, or -1. A break inside
 * `**bold**` is skipped so the split never separates an open tag from its close.
 */
function firstLineBreak(children: ParserToken[]): number {
	let depth = 0;
	return children.findIndex((child) => {
		depth += child.nesting;
		return depth === 0 && (child.type === 'softbreak' || child.type === 'hardbreak');
	});
}

/**
 * Detect and tag alert blockquotes in place. Returns the number tagged (used by
 * tests; callers can ignore it).
 */
export function applyAlertCallouts(md: ParserInstance, tokens: ParserToken[]): number {
	let tagged = 0;

	for (let i = 0; i < tokens.length; i++) {
		const open = tokens[i];
		if (open.type !== 'blockquote_open') continue;
		if (tokens[i + 1]?.type !== 'paragraph_open') continue;

		const inline = tokens[i + 2];
		if (!inline || inline.type !== 'inline') continue;

		const children = inline.children ?? [];
		if (children[0]?.type !== 'text') continue;

		const marker = parseAlertMarker(children[0].content);
		if (!marker) continue;
		const { type, fold } = marker;

		children[0].content = children[0].content.slice(marker.length);
		const lineBreak = firstLineBreak(children);
		const title = (lineBreak < 0 ? children : children.slice(0, lineBreak)).filter(
			(child) => child.type !== 'text' || child.content
		);
		const body = lineBreak < 0 ? [] : children.slice(lineBreak + 1);

		open.attrJoin('class', alertClassNames(marker).join(' '));
		open.attrSet('data-alert-type', type);
		if (fold) {
			const close = tokens.find(
				(token, index) =>
					index > i && token.type === 'blockquote_close' && token.level === open.level
			);
			open.tag = 'details';
			if (close) close.tag = 'details';
			if (fold === 'open') open.attrSet('open', '');
		}

		// markdown-it does not export the Token class on the public surface, so
		// reuse the constructor from a token we already have. Every parser token
		// is an instance of the same class, so this is safe.
		const TokenCtor = open.constructor as new (
			type: string,
			tag: string,
			nesting: number
		) => ParserToken;
		const htmlToken = (content: string) => {
			const token = new TokenCtor('html_block', '', 0);
			token.content = content;
			token.level = open.level + 1;
			return token;
		};

		// The title stays an inline token so later passes (file links) see it, and so
		// the renderer escapes a label that contains HTML.
		if (!title.length) {
			const labelText = new TokenCtor('text', '', 0);
			labelText.content = marker.label;
			title.push(labelText);
		}
		const titleInline = new TokenCtor('inline', '', 0);
		titleInline.children = title;
		titleInline.content = title.map((child) => child.content).join('');
		titleInline.level = open.level + 1;
		const headerTag = fold ? 'summary' : 'div';
		const header = [
			htmlToken(`<${headerTag} class="${ALERT_TITLE_CLASS}">${alertIconMarkup(type)}<span>`),
			titleInline,
			htmlToken(`</span>${fold ? alertFoldIconMarkup() : ''}</${headerTag}>`),
		];

		// An empty paragraph would render as a blank line under the header.
		if (body.length) {
			inline.children = body;
			inline.content = inline.content.slice(inline.content.indexOf('\n') + 1);
			tokens.splice(i + 1, 0, ...header);
		} else {
			tokens.splice(i + 1, 3, ...header);
		}
		i += header.length;
		tagged++;
	}

	void md;
	return tagged;
}
