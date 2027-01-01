/**
 * AlertCallout - renders a GitHub alert or Obsidian callout with a theme-aware
 * accent, tint, and icon.
 *
 * Presentational only: `remarkAlert` detects the `[!TYPE]` marker and tags the
 * blockquote with a `markdown-alert-<type>` class; the chat + document blockquote
 * renderers extract the type (via `alertTypeFromClassName`) and delegate here,
 * passing the body children. `remarkAlert` puts the header text first, as a
 * `markdown-alert-title` element; the type's own name is only a fallback.
 *
 * An Obsidian callout with a fold marker (`[!NOTE]-`, `[!NOTE]+`) is a native
 * `<details>`, so the keyboard and assistive technology work as they do for any
 * other disclosure.
 *
 * Accents and icon geometry live in `../alertMeta` because the File
 * Preview Fast tier renders the same callouts as HTML strings and must not
 * drift from this component.
 *
 * Icons are rendered as inline SVG rather than importing from `lucide-react`.
 * This component is pulled in by `markdownConfig` (the document component map),
 * which is imported across a large swath of the app; adding a new lucide import
 * there would force every test that stubs `lucide-react` with a partial mock to
 * list these icons.
 */

import React, { useState } from 'react';
import type { Theme } from '../../../types';
import { ALERT_TITLE_CLASS, alertLabel, type AlertFold, type AlertType } from '../remarkAlert';
import {
	ALERT_FOLD_ICON,
	ALERT_ICON_NODES,
	alertAccent,
	alertTint,
	type IconNode,
} from '../alertMeta';

function AlertIcon({
	nodes,
	color,
	style,
}: {
	nodes: IconNode;
	color: string;
	style?: React.CSSProperties;
}) {
	return (
		<svg
			width={15}
			height={15}
			viewBox="0 0 24 24"
			fill="none"
			stroke={color}
			strokeWidth={2}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden={true}
			style={{ flexShrink: 0, ...style }}
		>
			{nodes.map(([tag, attrs], i) => React.createElement(tag, { key: i, ...attrs }))}
		</svg>
	);
}

export interface AlertCalloutProps {
	type: AlertType;
	theme: Theme;
	children: React.ReactNode;
	/** Set for a callout the reader can open and close: how it starts out. */
	fold?: AlertFold;
	/**
	 * Text transform (search highlight, Bionify) for the title and the body. Passed
	 * in rather than applied by the caller, because the transform wraps the children
	 * and would hide the title element from this component.
	 */
	transformText?: (children: React.ReactNode) => React.ReactNode;
}

function isAlertTitle(child: React.ReactNode): boolean {
	return (
		React.isValidElement<{ className?: string }>(child) &&
		child.props.className === ALERT_TITLE_CLASS
	);
}

export function AlertCallout({
	type,
	theme,
	children,
	fold,
	transformText = (text) => text,
}: AlertCalloutProps) {
	const [open, setOpen] = useState(fold !== 'closed');
	const accent = alertAccent(type, theme);
	const parts = React.Children.toArray(children);
	const title = parts.find(isAlertTitle);
	const body = title ? parts.filter((part) => part !== title) : children;

	const frame = {
		className: 'markdown-alert',
		'data-alert-type': type,
		style: {
			borderLeft: `4px solid ${accent}`,
			background: alertTint(type, theme),
			borderRadius: '6px',
			padding: '8px 12px',
			margin: '0.5em 0',
		},
	};
	const headerStyle: React.CSSProperties = {
		display: 'flex',
		alignItems: 'center',
		gap: '6px',
		color: accent,
		fontWeight: 600,
		fontSize: '0.85em',
		marginBottom: open ? '4px' : 0,
	};
	const header = (
		<>
			<AlertIcon nodes={ALERT_ICON_NODES[type]} color={accent} />
			{title ? transformText(title) : <span>{alertLabel(type)}</span>}
		</>
	);
	const content = <div style={{ color: theme.colors.textMain }}>{transformText(body)}</div>;

	if (!fold) {
		return (
			<div {...frame}>
				<div style={headerStyle}>{header}</div>
				{content}
			</div>
		);
	}

	return (
		<details {...frame} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary style={{ ...headerStyle, listStyle: 'none', cursor: 'pointer' }}>
				{header}
				<AlertIcon
					nodes={ALERT_FOLD_ICON}
					color={accent}
					style={{ transform: open ? 'rotate(90deg)' : undefined }}
				/>
			</summary>
			{content}
		</details>
	);
}
