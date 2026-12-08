import { memo, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';

interface StudioThinkingFoldProps {
	theme: Theme;
	/** The reasoning text, for the one-line preview while folded. */
	text: string;
	/** True while the active turn is still streaming this thinking block. */
	isStreaming?: boolean;
	/** True when the tab is in sticky thinking mode (stays visible after turn completion). */
	sticky?: boolean;
	/** The full thinking block, exactly as Classic renders it. */
	children: ReactNode;
}

/** Strip simple inline markdown syntax so the 1-line collapsed preview reads cleanly. */
function stripInlineMarkdown(line: string): string {
	return line
		.replace(/^#{1,6}\s+/, '')
		.replace(/^[-*>]\s+/, '')
		.replace(/\*\*(.+?)\*\*/g, '$1')
		.replace(/__(.+?)__/g, '$1')
		.replace(/\*(.+?)\*/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\*{1,2}/g, '')
		.trim();
}

/** Pick the most informative preview line: latest line while streaming, first line when settled. */
function pickPreviewLine(text: string, isStreaming: boolean): string {
	const lines = text
		.split(/\r?\n/)
		.map((line) => stripInlineMarkdown(line.trim()))
		.filter((line) => line.length > 0);
	if (lines.length === 0) return '';
	return isStreaming ? lines[lines.length - 1] : lines[0];
}

/**
 * Studio's collapsible reasoning block.
 *
 * - While actively streaming (`isStreaming`) or when the tab is in sticky mode
 *   (`sticky`), defaults open in a cleanly bounded scrollable block so live and
 *   sticky thinking are immediately readable rather than hidden behind a frozen
 *   single-line fold.
 * - Clicking the header toggles open/closed and overrides the default for this
 *   block.
 * - When Studio is off it renders the Classic block untouched.
 */
export const StudioThinkingFold = memo(function StudioThinkingFold({
	theme,
	text,
	isStreaming = false,
	sticky = false,
	children,
}: StudioThinkingFoldProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	if (!studio) return <>{children}</>;

	const open = manualOpen !== null ? manualOpen : isStreaming || sticky;
	const preview = pickPreviewLine(text, isStreaming);

	return (
		<div data-thinking-fold data-open={open || undefined} data-streaming={isStreaming || undefined}>
			<button
				type="button"
				onClick={() => setManualOpen(!open)}
				aria-expanded={open}
				className="flex items-center gap-1.5 w-full min-w-0 py-1 px-1.5 -mx-1.5 rounded-md text-sm text-left transition-colors cursor-pointer"
				style={{ color: theme.colors.textDim }}
				data-thinking-toggle
			>
				<ChevronRight
					className="w-3.5 h-3.5 shrink-0 transition-transform"
					style={{ transform: open ? 'rotate(90deg)' : undefined }}
				/>
				{isStreaming && (
					<span
						className="animate-pulse shrink-0 text-2xs leading-none"
						style={{ color: theme.colors.accent }}
					>
						●
					</span>
				)}
				<span className="shrink-0 font-medium" style={{ color: theme.colors.textMain }}>
					{isStreaming ? 'Thinking...' : 'Thinking'}
				</span>
				{!open && preview && (
					<>
						<span aria-hidden="true">·</span>
						<span className="truncate">{preview}</span>
					</>
				)}
			</button>
			{open && (
				<div data-thinking-body className="max-h-56 overflow-y-auto scrollbar-thin">
					{children}
				</div>
			)}
		</div>
	);
});
