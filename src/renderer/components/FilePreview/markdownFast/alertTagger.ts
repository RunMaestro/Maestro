import type { ParserInstance, ParserToken } from './parser';
import { ALERT_LABELS, alertIconMarkup } from '../../Markdown/alertMeta';
import { ALERT_MARKER_RE, ALERT_TITLE_CLASS, type AlertType } from '../../Markdown/remarkAlert';

/**
 * Fast-tier counterpart to `remarkAlert`: turns a blockquote whose first line is
 * `[!NOTE]` (or TIP, IMPORTANT, WARNING, CAUTION) into a styled callout.
 *
 * The Rich path tags the blockquote with a class and lets `<AlertCallout>` draw
 * the header. The Fast path has no React - it renders markdown-it tokens to HTML
 * strings - so it tags the same class AND injects the header markup as an
 * `html_block` token. Labels and icon geometry come from the shared
 * `alertMeta` module, so the two tiers cannot drift.
 *
 * Colors stay out of here: the header uses `currentColor` and the generated
 * stylesheet (`proseStyles.ts`) supplies the per-type accent, which keeps this
 * transform pure and theme-independent so `buildBlocks` stays cacheable.
 *
 * Matching is shared with `remarkAlert` (`ALERT_MARKER_RE`): text after the marker
 * on the same line is the title and replaces the default label.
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

		const match = inline.content.match(ALERT_MARKER_RE);
		if (!match) continue;

		const type = match[1].toLowerCase() as AlertType;
		const children = inline.children ?? [];
		if (children[0]?.type !== 'text') continue;

		children[0].content = children[0].content.slice(match[0].length);
		const lineBreak = firstLineBreak(children);
		const title = (lineBreak < 0 ? children : children.slice(0, lineBreak)).filter(
			(child) => child.type !== 'text' || child.content
		);
		const body = lineBreak < 0 ? [] : children.slice(lineBreak + 1);

		open.attrJoin('class', `markdown-alert markdown-alert-${type}`);
		open.attrSet('data-alert-type', type);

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

		const headerStart = `<div class="${ALERT_TITLE_CLASS}">${alertIconMarkup(type)}<span>`;
		const headerEnd = '</span></div>';
		const header: ParserToken[] = [];
		if (title.length) {
			// The title stays an inline token so later passes (file links) see it.
			const titleInline = new TokenCtor('inline', '', 0);
			titleInline.children = title;
			titleInline.content = title.map((child) => child.content).join('');
			titleInline.level = open.level + 1;
			header.push(htmlToken(headerStart), titleInline, htmlToken(headerEnd));
		} else {
			header.push(htmlToken(`${headerStart}${ALERT_LABELS[type]}${headerEnd}`));
		}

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
