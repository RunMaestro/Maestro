import { memo, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';

interface StudioThinkingFoldProps {
	theme: Theme;
	/** The reasoning text, for the one-line preview while folded. */
	text: string;
	/** The full thinking block, exactly as Classic renders it. */
	children: ReactNode;
}

/**
 * Studio folds an agent's reasoning to one muted line ("Thinking" and the
 * start of the text), the way the reference apps do, and opens the full block
 * on click. With Studio off it renders the block untouched.
 */
export const StudioThinkingFold = memo(function StudioThinkingFold({
	theme,
	text,
	children,
}: StudioThinkingFoldProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const [open, setOpen] = useState(false);
	if (!studio) return <>{children}</>;
	const preview = text.trim().split('\n', 1)[0] ?? '';
	return (
		<div data-thinking-fold data-open={open || undefined}>
			<button
				type="button"
				onClick={() => setOpen((value) => !value)}
				aria-expanded={open}
				className="flex items-center gap-1.5 w-full min-w-0 py-1 text-sm text-left hover:opacity-80"
				style={{ color: theme.colors.textDim }}
				data-thinking-toggle
			>
				<ChevronRight
					className="w-3.5 h-3.5 shrink-0 transition-transform"
					style={{ transform: open ? 'rotate(90deg)' : undefined }}
				/>
				<span className="shrink-0 font-medium" style={{ color: theme.colors.textMain }}>
					Thinking
				</span>
				{!open && preview && <span className="truncate">{preview}</span>}
			</button>
			{open && children}
		</div>
	);
});
