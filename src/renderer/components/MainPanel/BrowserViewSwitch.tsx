import React from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../types';

interface BrowserViewSwitchProps {
	theme: Theme;
	value: 'live' | 'stream';
	onLive: () => void;
	onStream: () => void;
}

/** How the browser client shows a dev site: the page itself, or the host's picture of it. */
export function BrowserViewSwitch({ theme, value, onLive, onStream }: BrowserViewSwitchProps) {
	const options = [
		{ id: 'live', label: 'Live', title: 'Load the real page on this device', onSelect: onLive },
		{
			id: 'stream',
			label: 'Stream',
			title: "Show the host's copy of the page",
			onSelect: onStream,
		},
	] as const;
	return (
		<div
			role="group"
			aria-label="Page view"
			className="flex shrink-0 rounded border overflow-hidden text-xs"
			style={{ borderColor: theme.colors.border }}
		>
			{options.map(({ id, label, title, onSelect }) => (
				<button
					key={id}
					type="button"
					title={title}
					aria-pressed={value === id}
					onClick={onSelect}
					className="px-2 py-1 whitespace-nowrap"
					style={{
						color: value === id ? theme.colors.accent : theme.colors.textDim,
						backgroundColor:
							value === id
								? `color-mix(in srgb, ${theme.colors.accent} 16%, transparent)`
								: undefined,
					}}
				>
					{label}
				</button>
			))}
		</div>
	);
}

interface BrowserViewNoticeProps {
	theme: Theme;
	onDismiss?: () => void;
	action?: { label: string; onClick: () => void };
	children: React.ReactNode;
}

/** A line under a browser tab's toolbar. */
export function BrowserViewNotice({ theme, onDismiss, action, children }: BrowserViewNoticeProps) {
	return (
		<div
			role="status"
			className="flex items-center gap-2 px-3 py-1.5 text-xs border-b"
			style={{ color: theme.colors.textDim, borderColor: theme.colors.border }}
		>
			<span className="flex-1 min-w-0 break-words">{children}</span>
			{action && (
				<button
					type="button"
					onClick={action.onClick}
					className="shrink-0 rounded border px-2 py-0.5 whitespace-nowrap"
					style={{ color: theme.colors.accent, borderColor: theme.colors.border }}
				>
					{action.label}
				</button>
			)}
			{onDismiss && (
				<button type="button" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
					<X className="w-3.5 h-3.5" />
				</button>
			)}
		</div>
	);
}
