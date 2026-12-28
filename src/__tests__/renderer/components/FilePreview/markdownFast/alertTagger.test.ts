import { describe, it, expect } from 'vitest';
import { buildBlocks } from '../../../../../renderer/components/FilePreview/markdownFast/pipeline';
import { sanitizeBlock } from '../../../../../renderer/components/FilePreview/markdownFast/sanitize';

/**
 * The Fast tier assembles HTML from a markdown-it token stream instead of
 * rendering React, so it needs its own alert transform. Without it a large
 * document showed a literal `[!WARNING]` while the same file rendered a styled
 * callout on the Rich tier - the tier chip is supposed to change responsiveness,
 * not content.
 */
const html = (source: string) =>
	buildBlocks(source)
		.map((block) => block.html)
		.join('\n');

describe('Fast tier alert callouts', () => {
	it('tags the blockquote and injects the labeled header', () => {
		const out = html('> [!WARNING]\n> Mind the gap.\n');

		expect(out).toContain('markdown-alert markdown-alert-warning');
		expect(out).toContain('data-alert-type="warning"');
		expect(out).toContain('<span>Warning</span>');
		expect(out).toContain('<svg');
		expect(out).not.toContain('[!WARNING]');
		expect(out).toContain('Mind the gap.');
	});

	it('recognizes every type, case-insensitively', () => {
		for (const [marker, type] of [
			['NOTE', 'note'],
			['TIP', 'tip'],
			['Important', 'important'],
			['warning', 'warning'],
			['CAUTION', 'caution'],
		]) {
			expect(html(`> [!${marker}]\n> Body.\n`)).toContain(`markdown-alert-${type}`);
		}
	});

	// Obsidian style: text after the marker replaces the default label. The Rich
	// tier does the same through remarkAlert, and the tiers must agree.
	it('uses a trailing title as the header in place of the label', () => {
		const out = html('> [!NOTE] With a **bold** title\n> Body.\n');

		expect(out).toContain('markdown-alert-note');
		expect(out).toContain('<span>With a <strong>bold</strong> title</span>');
		expect(out).toContain('<p>Body.</p>');
		expect(out).not.toContain('<span>Note</span>');
		expect(out).not.toContain('[!NOTE]');
	});

	it('renders a title with no body without an empty paragraph', () => {
		const out = html('> [!NOTE]- Only a title\n\nAfter.\n');

		expect(out).toContain('<span>Only a title</span>');
		expect(out).not.toContain('<p></p>');
		expect(out).toContain('<p>After.</p>');
	});

	it('renders a fold marker as a disclosure that starts closed or open', () => {
		const closed = html('> [!NOTE]- Folded\n> Body.\n>\n> > quoted\n');
		expect(closed).toMatch(/^<details class="[^"]*markdown-alert-note[^"]*"(?![^>]* open)/);
		expect(closed).toMatch(/<summary class="markdown-alert-title">.*<span>Folded<\/span>/s);
		expect(closed).toMatch(/<blockquote>\s*<p>quoted<\/p>\s*<\/blockquote>\s*<\/details>\s*$/);

		const open = html('> [!TIP]+ Unfolded\n> Body.\n');
		expect(open).toMatch(/^<details [^>]*open=""/);
		expect(sanitizeBlock(open)).toMatch(/^<details [^>]*open/);

		expect(html('> [!NOTE] Plain\n> Body.\n')).not.toContain('<details');
	});

	it('does not split a title inside an inline mark that spans two lines', () => {
		const out = html('> [!NOTE] A **bold\n> run** here\n> Body.\n');

		expect(out).toMatch(/<strong>bold\s+run<\/strong> here<\/span>/);
		expect(out).toContain('<p>Body.</p>');
	});

	it('renders any label, with the note style when it has none of its own', () => {
		const out = html('> [!money]\n> Body.\n');

		expect(out).toContain('markdown-alert-note');
		expect(out).toContain('<span>Money</span>');
		expect(html('> [!example]\n> Body.\n')).toContain('markdown-alert-example');
	});

	it('escapes HTML in a label', () => {
		expect(html('> [!a & b]\n> Body.\n')).toContain('<span>A &amp; b</span>');
	});

	it('tags a callout nested in a callout', () => {
		const out = html('> [!question] Outer\n> > [!todo] Inner\n');

		expect(out).toContain('markdown-alert-question');
		expect(out).toContain('markdown-alert-todo');
		expect(out).toContain('<span>Inner</span>');
	});

	it('leaves an image link in a quote alone', () => {
		expect(html('> [![badge](a.png)](https://b.co)\n')).not.toContain('markdown-alert');
	});

	it('leaves an ordinary blockquote alone', () => {
		const out = html('> Just a quote.\n');

		expect(out).not.toContain('markdown-alert');
		expect(out).toContain('Just a quote.');
	});

	it('does not leave a blank first line when the callout body starts on line two', () => {
		const out = html('> [!TIP]\n> First body line.\n');

		expect(out).not.toMatch(/<p>\s*<br>/);
		expect(out).toContain('First body line.');
	});

	// The injected header goes through DOMPurify at render time; an over-eager
	// policy would drop the icon and leave a label with no glyph.
	it('survives the block sanitizer', () => {
		const sanitized = sanitizeBlock(html('> [!CAUTION]\n> Careful.\n'));

		expect(sanitized).toContain('markdown-alert-caution');
		expect(sanitized).toContain('<span>Caution</span>');
		expect(sanitized).toContain('<svg');
	});

	it('keeps the callout in one block so virtualization cannot split it', () => {
		const blocks = buildBlocks('# Doc\n\n> [!NOTE]\n> Body.\n');

		expect(blocks).toHaveLength(2);
		expect(blocks[1].html).toContain('markdown-alert-note');
		expect(blocks[1].html).toContain('Body.');
	});
});
