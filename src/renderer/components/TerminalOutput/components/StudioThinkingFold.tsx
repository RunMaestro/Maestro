import { memo, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { formatCompactDuration } from '../utils/toolPresentation';

interface StudioThinkingFoldProps {
	theme: Theme;
	/** The reasoning text, rendered as quiet muted prose in Studio. */
	text: string;
	/** True while the model is actively streaming this thinking block. */
	isStreaming?: boolean;
	/** Optional elapsed thinking time in ms (shown as "Thought for 14s"). */
	durationMs?: number;
	/** The full thinking block, used untouched when Studio is off. */
	children: ReactNode;
}

const THINKING_CLAMP_BLOCKS = 6;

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

/** Pick the latest meaningful line while streaming, or the first heading once settled. */
function pickPreviewLine(text: string, isStreaming: boolean): string {
	const lines = text
		.split(/\r?\n/)
		.map((line) => stripInlineMarkdown(line.trim()))
		.filter((line) => line.length > 0);
	if (lines.length === 0) return '';
	return isStreaming ? lines[lines.length - 1] : lines[0];
}

interface ThinkingParagraph {
	kind: 'heading' | 'body';
	text: string;
}

/**
 * Parse reasoning text into quiet step labels (`**Heading**`) and regular muted
 * paragraphs so multi-block OpenAI/Anthropic thoughts read calmly rather than
 * as a stack of bold-italic shouting headlines.
 */
function parseThinkingBlocks(text: string): ThinkingParagraph[] {
	const rawParagraphs = text
		.split(/\r?\n\s*\r?\n/)
		.map((p) => p.trim())
		.filter(Boolean);
	const result: ThinkingParagraph[] = [];
	for (const para of rawParagraphs) {
		const singleLine = para.replace(/\r?\n/g, ' ').trim();
		const headingMatch = singleLine.match(/^\*\*([^*]+)\*\*$/);
		if (headingMatch && headingMatch[1].trim().length <= 120) {
			result.push({ kind: 'heading', text: headingMatch[1].trim() });
		} else {
			// Split a leading `**Heading**\nbody` block if present
			const leadMatch = para.match(/^\*\*([^*\r\n]+)\*\*\r?\n([\s\S]+)$/);
			if (leadMatch) {
				result.push({ kind: 'heading', text: leadMatch[1].trim() });
				result.push({ kind: 'body', text: stripInlineMarkdown(leadMatch[2]) });
			} else {
				result.push({ kind: 'body', text: stripInlineMarkdown(para) });
			}
		}
	}
	return result;
}

/**
 * Studio's quiet, collapsible reasoning view.
 *
 * - Open while actively streaming (`isStreaming`) so you watch reasoning arrive.
 * - Auto-collapses once thoughts finish (including in sticky mode, where it
 *   stays on the page as "Thought for Ns" and opens cleanly on click).
 * - Renders regular-weight, non-italic muted sans prose with clamped expansion
 *   (no inner scrollbox trapping the transcript wheel).
 * - With Studio off it renders the Classic block untouched.
 */
export const StudioThinkingFold = memo(function StudioThinkingFold({
	theme,
	text,
	isStreaming = false,
	durationMs,
	children,
}: StudioThinkingFoldProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	const [showAll, setShowAll] = useState(false);

	const blocks = useMemo(() => (studio ? parseThinkingBlocks(text) : []), [studio, text]);

	if (!studio) return <>{children}</>;

	const open = manualOpen !== null ? manualOpen : isStreaming;
	const preview = pickPreviewLine(text, isStreaming);
	const durationLabel =
		!isStreaming && durationMs !== undefined && durationMs >= 1000
			? `Thought for ${formatCompactDuration(durationMs)}`
			: 'Thought';
	const visibleBlocks =
		showAll || blocks.length <= THINKING_CLAMP_BLOCKS
			? blocks
			: blocks.slice(0, THINKING_CLAMP_BLOCKS);
	const isClamped = !showAll && blocks.length > THINKING_CLAMP_BLOCKS;

	return (
		<details
			open={open}
			onToggle={(e) => {
				const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
				if (nextOpen !== open) setManualOpen(nextOpen);
			}}
			data-thinking-fold
			data-open={open || undefined}
			data-streaming={isStreaming || undefined}
		>
			<summary
				onClick={(e) => {
					e.preventDefault();
					setManualOpen(!open);
				}}
				className={`group/think ${open && !isStreaming ? 'inline-flex max-w-full' : 'flex w-full'} items-center gap-1.5 min-w-0 py-1 px-1.5 -mx-1.5 rounded-md text-xs-plus text-left transition-colors cursor-pointer list-none`}
				data-thinking-toggle
			>
				<span className={`shrink-0 ${isStreaming ? 'studio-shimmer font-medium' : ''}`}>
					{isStreaming ? 'Thinking' : durationLabel}
				</span>
				{!open && preview && (
					<>
						<span aria-hidden="true">·</span>
						<span className="truncate flex-1 min-w-0">{preview}</span>
					</>
				)}
				{open && isStreaming && preview && (
					<>
						<span aria-hidden="true">·</span>
						<span className="truncate flex-1 min-w-0">{preview}</span>
					</>
				)}
				<ChevronRight
					className="w-3.5 h-3.5 shrink-0 transition-all"
					data-studio-row-chevron
					style={{
						color: theme.colors.textDim,
						transform: open ? 'rotate(90deg)' : undefined,
					}}
				/>
			</summary>
			<div className="mt-0.5 mb-1.5 pl-3 border-l relative" data-thinking-body>
				<div
					className={`space-y-1.5 text-xs-plus leading-relaxed ${isClamped ? 'relative overflow-hidden' : ''}`}
				>
					{visibleBlocks.map((block, idx) =>
						block.kind === 'heading' ? (
							<div key={idx} className="font-medium" data-thinking-step>
								{block.text}
							</div>
						) : (
							<p key={idx} className="m-0 whitespace-pre-wrap break-words" data-thinking-para>
								{block.text}
							</p>
						)
					)}
					{isClamped && <div className="pointer-events-none" data-studio-clamp-fade />}
				</div>
				{blocks.length > THINKING_CLAMP_BLOCKS && (
					<button
						type="button"
						onClick={() => setShowAll((v) => !v)}
						className="mt-1 text-3xs font-medium cursor-pointer hover:underline"
						style={{ color: theme.colors.textDim }}
					>
						{showAll ? 'Show less' : `Show all ${blocks.length} thoughts`}
					</button>
				)}
			</div>
		</details>
	);
});
