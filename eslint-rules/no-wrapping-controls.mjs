/**
 * ESLint rule: no-wrapping-controls
 *
 * House rule: a button, pill, tag, badge or key cap is ONE line, always. The
 * global default lives in src/renderer/index.css (`white-space: nowrap` on
 * those elements); this rule stops a component from turning it back off.
 *
 * Flags, on a `<button>`, a `<kbd>`, or any element with `rounded-full`:
 * - a wrapping class: whitespace-normal, whitespace-pre-wrap, whitespace-pre-line,
 *   whitespace-break-spaces, break-words, break-all
 * - an inline `whiteSpace` style that wraps
 * - a `<br />` directly inside it
 *
 * When the label does not fit: shorten it, drop to an icon (`<FittingLabel>`,
 * `useOptionalLabelFits`), truncate it, or let the row wrap whole pills.
 *
 * A `<button>` that is really a content card (a title over a description) says
 * so with the `card-button` class, which also exempts it here. A pill has no
 * exemption.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const PLUGIN_VERSION = createHash('sha256')
	.update(fs.readFileSync(fileURLToPath(import.meta.url)))
	.digest('hex')
	.slice(0, 12);

const WRAP_CLASS =
	/(?:^|\s)(?:[\w-]+:)*(?:whitespace-(?:normal|pre-wrap|pre-line|break-spaces)|break-words|break-all)(?=\s|$)/;
const WRAP_STYLE = /^(?:normal|pre-wrap|pre-line|break-spaces)$/;

/** Every static string inside an attribute value, joined: covers literals, templates, ternaries. */
function staticText(node) {
	if (!node || typeof node !== 'object') return '';
	if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : '';
	if (node.type === 'TemplateElement') return node.value.cooked ?? node.value.raw;
	const parts = {
		JSXExpressionContainer: () => [node.expression],
		TemplateLiteral: () => [...node.quasis, ...node.expressions],
		ConditionalExpression: () => [node.consequent, node.alternate],
		LogicalExpression: () => [node.left, node.right],
		BinaryExpression: () => [node.left, node.right],
	}[node.type]?.();
	return (parts ?? []).map(staticText).join(' ');
}

function attribute(opening, name) {
	return opening.attributes.find((a) => a.type === 'JSXAttribute' && a.name.name === name);
}

/** @type {import('eslint').Rule.RuleModule} */
const noWrappingControls = {
	meta: {
		type: 'problem',
		docs: { description: 'Disallow multi-line buttons, pills and key caps' },
		schema: [],
		messages: {
			wraps:
				'A {{kind}} is always one line. Shorten the label, drop to an icon (<FittingLabel>), truncate, or wrap the row instead. A <button> that is a content card uses the `card-button` class. See "Pills and Buttons Are One Line" in docs/agent-guides/UI-PATTERNS.md.',
		},
	},
	create(context) {
		return {
			JSXElement(node) {
				const opening = node.openingElement;
				const tag = opening.name.type === 'JSXIdentifier' ? opening.name.name : '';
				const classes = staticText(attribute(opening, 'className')?.value);
				const isPill = /(?:^|\s)rounded-full(?=\s|$)/.test(classes);
				if (tag !== 'button' && tag !== 'kbd' && !isPill) return;
				if (tag === 'button' && /(?:^|\s)card-button(?=\s|$)/.test(classes)) return;

				const report = (at) =>
					context.report({
						node: at,
						messageId: 'wraps',
						data: { kind: isPill ? 'pill' : tag === 'kbd' ? 'key cap' : 'button' },
					});

				if (WRAP_CLASS.test(classes)) report(opening);

				const style = attribute(opening, 'style')?.value;
				if (
					style?.type === 'JSXExpressionContainer' &&
					style.expression.type === 'ObjectExpression'
				) {
					const whiteSpace = style.expression.properties.find(
						(p) => p.type === 'Property' && (p.key.name ?? p.key.value) === 'whiteSpace'
					);
					if (whiteSpace && WRAP_STYLE.test(staticText(whiteSpace.value))) report(whiteSpace);
				}

				for (const child of node.children) {
					if (child.type === 'JSXElement' && child.openingElement.name.name === 'br') report(child);
				}
			},
		};
	},
};

export default {
	meta: {
		name: 'maestro-one-line',
		version: PLUGIN_VERSION,
	},
	rules: {
		'no-wrapping-controls': noWrappingControls,
	},
};
