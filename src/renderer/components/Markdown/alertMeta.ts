/**
 * Shared presentation metadata for GitHub alerts and Obsidian callouts.
 *
 * Two rendering paths need the same accent and icon for each alert
 * type: `<AlertCallout>` (React, used by the chat and document component maps)
 * and the File Preview Fast tier, which emits HTML strings from a markdown-it
 * token stream and has no React to render into. Keeping the metadata here means
 * a new type - or a changed icon - lands on both at once.
 *
 * Icon path data is from lucide (ISC licensed), named beside each entry.
 *
 * The theme palette has fewer hues than there are types, so several types share a
 * color; the icon and header text keep them distinguishable.
 */

import type { Theme } from '../../types';
import type { AlertType } from './remarkAlert';

/** lucide icon primitives as [tag, attrs] tuples, drawn on a 24x24 viewBox. */
export type IconNode = Array<[string, Record<string, string | number>]>;

/** lucide `info`, shared by `note` and `info`. */
const INFO_ICON: IconNode = [
	['circle', { cx: 12, cy: 12, r: 10 }],
	['path', { d: 'M12 16v-4' }],
	['path', { d: 'M12 8h.01' }],
];

/** lucide `chevron-right`, on a foldable callout. It turns to point down while the callout is open. */
export const ALERT_FOLD_ICON: IconNode = [['path', { d: 'm9 18 6-6-6-6' }]];

export const ALERT_ICON_NODES: Record<AlertType, IconNode> = {
	note: INFO_ICON,
	// clipboard-list
	abstract: [
		['rect', { width: 8, height: 4, x: 8, y: 2, rx: 1, ry: 1 }],
		['path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }],
		['path', { d: 'M12 11h4' }],
		['path', { d: 'M12 16h4' }],
		['path', { d: 'M8 11h.01' }],
		['path', { d: 'M8 16h.01' }],
	],
	info: INFO_ICON,
	// circle-check
	todo: [
		['circle', { cx: 12, cy: 12, r: 10 }],
		['path', { d: 'm9 12 2 2 4-4' }],
	],
	// lightbulb
	tip: [
		[
			'path',
			{
				d: 'M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5',
			},
		],
		['path', { d: 'M9 18h6' }],
		['path', { d: 'M10 22h4' }],
	],
	// message-square-warning
	important: [
		['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
		['path', { d: 'M12 7v2' }],
		['path', { d: 'M12 13h.01' }],
	],
	// check
	success: [['path', { d: 'M20 6 9 17l-5-5' }]],
	// circle-help
	question: [
		['circle', { cx: 12, cy: 12, r: 10 }],
		['path', { d: 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3' }],
		['path', { d: 'M12 17h.01' }],
	],
	// triangle-alert
	warning: [
		['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z' }],
		['path', { d: 'M12 9v4' }],
		['path', { d: 'M12 17h.01' }],
	],
	// octagon-alert
	caution: [
		[
			'polygon',
			{ points: '7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2' },
		],
		['line', { x1: 12, x2: 12, y1: 8, y2: 12 }],
		['line', { x1: 12, x2: 12.01, y1: 16, y2: 16 }],
	],
	// x
	failure: [
		['path', { d: 'M18 6 6 18' }],
		['path', { d: 'm6 6 12 12' }],
	],
	// zap
	danger: [['polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }]],
	// bug
	bug: [
		['path', { d: 'm8 2 1.88 1.88' }],
		['path', { d: 'M14.12 3.88 16 2' }],
		['path', { d: 'M9 7.13v-1a3.003 3.003 0 1 1 6 0v1' }],
		['path', { d: 'M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6' }],
		['path', { d: 'M12 20v-9' }],
		['path', { d: 'M6.53 9C4.6 8.8 3 7.1 3 5' }],
		['path', { d: 'M6 13H2' }],
		['path', { d: 'M3 21c0-2.1 1.7-3.9 3.8-4' }],
		['path', { d: 'M20.97 5c0 2.1-1.6 3.8-3.5 4' }],
		['path', { d: 'M22 13h-4' }],
		['path', { d: 'M17.2 17c2.1.1 3.8 1.9 3.8 4' }],
	],
	// list
	example: [
		['line', { x1: 8, x2: 21, y1: 6, y2: 6 }],
		['line', { x1: 8, x2: 21, y1: 12, y2: 12 }],
		['line', { x1: 8, x2: 21, y1: 18, y2: 18 }],
		['line', { x1: 3, x2: 3.01, y1: 6, y2: 6 }],
		['line', { x1: 3, x2: 3.01, y1: 12, y2: 12 }],
		['line', { x1: 3, x2: 3.01, y1: 18, y2: 18 }],
	],
	// quote
	quote: [
		[
			'path',
			{
				d: 'M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z',
			},
		],
		[
			'path',
			{
				d: 'M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z',
			},
		],
	],
};

/** Theme palette key each type draws its accent from. */
const ALERT_COLOR_KEYS: Record<AlertType, 'accent' | 'success' | 'warning' | 'error' | 'textDim'> =
	{
		note: 'accent',
		abstract: 'accent',
		info: 'accent',
		todo: 'accent',
		tip: 'success',
		important: 'accent',
		success: 'success',
		question: 'warning',
		warning: 'warning',
		caution: 'error',
		failure: 'error',
		danger: 'error',
		bug: 'error',
		example: 'accent',
		quote: 'textDim',
	};

/** Accent color for a type under the active theme. */
export function alertAccent(type: AlertType, theme: Theme): string {
	return theme.colors[ALERT_COLOR_KEYS[type]];
}

/**
 * 8% alpha tint of the accent, used as the callout background. `${color}14` is
 * the hex-alpha idiom used elsewhere in the app.
 */
export function alertTint(type: AlertType, theme: Theme): string {
	return `${alertAccent(type, theme)}14`;
}

/**
 * The alert icon as an SVG markup string, for surfaces that build HTML rather
 * than React elements (the Fast tier). Strokes with `currentColor` so the
 * caller's stylesheet owns the accent.
 */
export function alertIconMarkup(type: AlertType, size = 15): string {
	return iconMarkup(ALERT_ICON_NODES[type], size);
}

/** The fold chevron, for the same path. */
export function alertFoldIconMarkup(size = 15): string {
	return iconMarkup(ALERT_FOLD_ICON, size);
}

function iconMarkup(nodes: IconNode, size: number): string {
	const children = nodes
		.map(([tag, attrs]) => {
			const serialized = Object.entries(attrs)
				.map(([key, value]) => `${key}="${value}"`)
				.join(' ');
			return `<${tag} ${serialized}/>`;
		})
		.join('');
	return (
		`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
		`stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${children}</svg>`
	);
}
