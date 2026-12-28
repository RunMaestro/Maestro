import { describe, it, expect } from 'vitest';
import {
	remarkAlert,
	alertLabel,
	alertFoldFromClassName,
	alertTypeFromClassName,
	parseAlertMarker,
} from '../../../../renderer/components/Markdown/remarkAlert';

// Build the mdast shape remark produces for `> [!TYPE]\n> body`: a blockquote
// whose first paragraph's first child is a text node holding the marker and the
// body separated by a newline (remark-breaks runs later).
function blockquote(text: string) {
	return {
		type: 'root',
		children: [
			{
				type: 'blockquote',
				children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }],
			},
		],
	} as any;
}

function runAlert(tree: any) {
	remarkAlert()(tree);
	return tree.children[0];
}

describe('remarkAlert', () => {
	it('tags a [!NOTE] blockquote with the alert classes and strips the marker', () => {
		const bq = runAlert(blockquote('[!NOTE]\nBody text here.'));
		expect(bq.data?.hProperties?.className).toEqual(['markdown-alert', 'markdown-alert-note']);
		// Marker removed; label becomes the header; body preserved.
		expect(bq.children[0].data.hProperties.className).toEqual(['markdown-alert-title']);
		expect(bq.children[0].children[0].value).toBe('Note');
		expect(bq.children[1].children[0].value).toBe('Body text here.');
	});

	it('recognizes the GitHub alert types case-insensitively', () => {
		const types = [
			['[!TIP]\nx', 'tip'],
			['[!IMPORTANT]\nx', 'important'],
			['[!WARNING]\nx', 'warning'],
			['[!CAUTION]\nx', 'caution'],
			['[!note]\nx', 'note'], // lowercase marker still matches
		] as const;
		for (const [text, expected] of types) {
			const bq = runAlert(blockquote(text));
			expect(bq.data?.hProperties?.className).toEqual([
				'markdown-alert',
				`markdown-alert-${expected}`,
			]);
		}
	});

	it('leaves an ordinary blockquote untouched', () => {
		const bq = runAlert(blockquote('just a normal quote\nsecond line'));
		expect(bq.data).toBeUndefined();
		expect(bq.children[0].children[0].value).toBe('just a normal quote\nsecond line');
	});

	it('splits a trailing title (Obsidian style) from the body', () => {
		const bq = runAlert(blockquote('[!WARNING] danger title\nbody'));
		expect(bq.data?.hProperties?.className).toEqual(['markdown-alert', 'markdown-alert-warning']);
		const [title, body] = bq.children;
		expect(title.data.hProperties.className).toEqual(['markdown-alert-title']);
		expect(title.children).toEqual([{ type: 'text', value: 'danger title' }]);
		expect(body.children).toEqual([{ type: 'text', value: 'body' }]);
	});

	it('keeps inline nodes in the title and in the body', () => {
		const strong = { type: 'strong', children: [{ type: 'text', value: 'bold' }] };
		const link = { type: 'link', children: [{ type: 'text', value: 'link' }] };
		const tree = blockquote('');
		tree.children[0].children[0].children = [
			{ type: 'text', value: '[!NOTE] A ' },
			strong,
			{ type: 'text', value: ' title\nSee ' },
			link,
		];
		const [title, body] = runAlert(tree).children;
		expect(title.children).toEqual([
			{ type: 'text', value: 'A ' },
			strong,
			{ type: 'text', value: ' title' },
		]);
		expect(body.children).toEqual([{ type: 'text', value: 'See ' }, link]);
	});

	it('renders a title with no body as a title only', () => {
		const bq = runAlert(blockquote('[!TIP] just a title'));
		expect(bq.children).toHaveLength(1);
		expect(bq.children[0].data.hProperties.className).toEqual(['markdown-alert-title']);
	});

	it('carries an Obsidian fold marker as a class and strips it from the title', () => {
		for (const [marker, fold] of [
			['-', 'closed'],
			['+', 'open'],
		]) {
			const bq = runAlert(blockquote(`[!NOTE]${marker} Folded\nbody`));
			expect(bq.children[0].children[0].value).toBe('Folded');
			const { className } = bq.data.hProperties;
			expect(alertFoldFromClassName(className)).toBe(fold);
			expect(alertTypeFromClassName(className)).toBe('note');
		}
		const plain = runAlert(blockquote('[!NOTE] Plain\nbody'));
		expect(alertFoldFromClassName(plain.data.hProperties.className)).toBeUndefined();
	});

	it('ignores a marker with text jammed against it', () => {
		expect(runAlert(blockquote('[!NOTE]text\nbody')).data).toBeUndefined();
	});

	it('tags callouts nested in callouts and in list items', () => {
		const inner = blockquote('[!todo] Inner').children[0];
		const listed = blockquote('[!bug] Listed').children[0];
		const tree = blockquote('[!question] Outer');
		tree.children[0].children.push(inner);
		tree.children.push({ type: 'list', children: [{ type: 'listItem', children: [listed] }] });
		remarkAlert()(tree);
		expect(tree.children[0].data.hProperties.className).toContain('markdown-alert-question');
		expect(inner.data.hProperties.className).toContain('markdown-alert-todo');
		expect(listed.data.hProperties.className).toContain('markdown-alert-bug');
	});

	it('leaves only the header for a marker-only blockquote (no blank first line)', () => {
		const bq = runAlert(blockquote('[!CAUTION]'));
		expect(bq.data?.hProperties?.className).toEqual(['markdown-alert', 'markdown-alert-caution']);
		expect(bq.children).toHaveLength(1);
		expect(bq.children[0].children[0].value).toBe('Caution');
	});

	it('renders an unknown label as a note headed by its own name', () => {
		const bq = runAlert(blockquote('[!money]\nbody'));
		expect(bq.data.hProperties.className).toEqual(['markdown-alert', 'markdown-alert-note']);
		expect(bq.children[0].children[0].value).toBe('Money');
	});
});

describe('parseAlertMarker', () => {
	it('maps aliases to the type they borrow and keeps their own name', () => {
		for (const [label, type, header] of [
			['tldr', 'abstract', 'TLDR'],
			['HINT', 'tip', 'Hint'],
			['done', 'success', 'Done'],
			['faq', 'question', 'FAQ'],
			['attention', 'warning', 'Attention'],
			['missing', 'failure', 'Missing'],
			['error', 'danger', 'Error'],
			['cite', 'quote', 'Cite'],
		]) {
			expect(parseAlertMarker(`[!${label}]`)).toMatchObject({ type, label: header });
		}
	});

	it('accepts free text and drops pipe metadata', () => {
		expect(parseAlertMarker('[!Key takeaway 2]')).toMatchObject({
			type: 'note',
			label: 'Key takeaway 2',
		});
		expect(parseAlertMarker('[!warning|wide] T')).toMatchObject({
			type: 'warning',
			label: 'Warning',
			length: 16,
		});
	});

	it('does not resolve a label through the object prototype', () => {
		expect(parseAlertMarker('[!constructor]')?.type).toBe('note');
	});

	it('rejects an empty label, an image link, and a link', () => {
		for (const text of [
			'[!]',
			'[! ]',
			'[!|wide]',
			'[![badge](a)](b)',
			'[!text](url)',
			'a [!note]',
		]) {
			expect(parseAlertMarker(text)).toBeNull();
		}
	});
});

describe('alertLabel', () => {
	it('recases single-case labels, splits separators, and keeps mixed case', () => {
		expect(alertLabel('custom-question_type')).toBe('Custom question type');
		expect(alertLabel('SECURITY')).toBe('Security');
		expect(alertLabel('API keys')).toBe('API keys');
	});
});

describe('alertTypeFromClassName', () => {
	it('extracts the type from an array className', () => {
		expect(alertTypeFromClassName(['markdown-alert', 'markdown-alert-warning'])).toBe('warning');
	});

	it('extracts the type from a space-joined string className', () => {
		expect(alertTypeFromClassName('markdown-alert markdown-alert-tip')).toBe('tip');
	});

	it('returns null for a non-alert className or nullish input', () => {
		expect(alertTypeFromClassName('prose text-sm')).toBeNull();
		expect(alertTypeFromClassName(undefined)).toBeNull();
		expect(alertTypeFromClassName(null)).toBeNull();
	});
});
