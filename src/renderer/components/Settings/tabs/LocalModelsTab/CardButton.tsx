/**
 * CardButton - the small bordered action button the Models cards share (Look
 * up, Save, Start, Test, Remove). `primary` marks the one action that commits
 * the row; `danger` marks one that removes something.
 */

import type { LucideIcon } from 'lucide-react';

import type { Theme } from '../../../../types';

export interface CardButtonProps {
	theme: Theme;
	icon?: LucideIcon;
	label: string;
	onClick: () => void;
	disabled?: boolean;
	primary?: boolean;
	danger?: boolean;
	title?: string;
	testId?: string;
}

export function CardButton({
	theme,
	icon: Icon,
	label,
	onClick,
	disabled = false,
	primary = false,
	danger = false,
	title,
	testId,
}: CardButtonProps) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			title={title}
			className="px-2 py-1 rounded border text-xs flex items-center gap-1.5 flex-shrink-0 whitespace-nowrap disabled:opacity-50"
			style={{
				borderColor: primary ? theme.colors.accent : theme.colors.border,
				backgroundColor: primary ? theme.colors.accentDim : 'transparent',
				color: danger ? theme.colors.error : theme.colors.textMain,
			}}
			data-testid={testId}
		>
			{Icon && <Icon className="w-3 h-3" />}
			{label}
		</button>
	);
}
