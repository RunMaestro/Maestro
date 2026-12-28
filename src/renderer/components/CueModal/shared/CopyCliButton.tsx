/**
 * CopyCliButton - shared "Copy CLI" button with transient checkmark feedback
 * backed by `copyCliRemediation`.
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { Theme } from '../../../types';
import { copyCliRemediation } from '../policy/policyUiHelpers';

export type CopyCliButtonVariant = 'default' | 'accent' | 'warning' | 'subtle';

export interface CopyCliButtonProps {
	command: string;
	theme: Theme;
	label?: string;
	copiedLabel?: string;
	variant?: CopyCliButtonVariant;
	size?: '2xs' | 'xs' | 'sm';
	title?: string;
	className?: string;
	testId?: string;
}

export const CopyCliButton = memo(function CopyCliButton({
	command,
	theme,
	label = 'Copy CLI',
	copiedLabel = 'Copied',
	variant = 'default',
	size = 'xs',
	title,
	className,
	testId,
}: CopyCliButtonProps) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (timerRef.current !== null) clearTimeout(timerRef.current);
		};
	}, []);

	const handleClick = useCallback(async () => {
		const ok = await copyCliRemediation(command);
		if (!ok) return;
		setCopied(true);
		if (timerRef.current !== null) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => {
			setCopied(false);
			timerRef.current = null;
		}, 2000);
	}, [command]);

	const style =
		variant === 'accent'
			? {
					backgroundColor: `${theme.colors.accent}20`,
					borderColor: theme.colors.accent,
					color: theme.colors.accent,
				}
			: variant === 'warning'
				? {
						backgroundColor: 'transparent',
						borderColor: theme.colors.warning,
						color: theme.colors.warning,
					}
				: variant === 'subtle'
					? {
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}
					: {
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						};

	const sizeClass =
		size === '2xs'
			? 'px-2 py-1 text-2xs font-medium'
			: size === 'sm'
				? 'px-3 py-1.5 text-xs font-medium'
				: 'px-2 py-1 text-xs font-medium';

	const iconClass = size === 'sm' ? 'w-3.5 h-3.5 shrink-0' : 'w-3 h-3 shrink-0';

	return (
		<button
			type="button"
			onClick={() => void handleClick()}
			className={`inline-flex items-center gap-1 rounded border transition-colors cursor-pointer shrink-0 ${sizeClass}${className ? ` ${className}` : ''}`}
			style={style}
			title={title}
			data-testid={testId}
		>
			{copied ? <Check className={iconClass} /> : <Copy className={iconClass} />}
			{copied ? copiedLabel : label}
		</button>
	);
});
