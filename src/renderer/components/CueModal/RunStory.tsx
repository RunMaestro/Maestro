/**
 * RunStory - a live Cue run as the agent tells it: each statement it made, with
 * the tool calls that followed folded underneath. The last statement is where
 * the run is now, so it is the one drawn open.
 */

import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react';
import type { Theme } from '../../types';
import {
	cueRunHeadline,
	type CueRunChapter,
	type CueRunStep,
	type CueRunStory,
} from '../../../shared/cue/run-story';
import { useStickToBottom } from '../../hooks/ui/useStickToBottom';
import { transparentize } from '../../../shared/colorContrast';
import { Spinner } from '../ui/Spinner';
import { formatDuration } from './cueModalUtils';

/** Steps shown under the current statement before the user opens the rest. */
const CURRENT_STEPS_SHOWN = 5;

interface RunStoryProps {
	story: CueRunStory;
	theme: Theme;
}

export function RunStory({ story, theme }: RunStoryProps) {
	const [openIds, setOpenIds] = useState<ReadonlySet<number>>(() => new Set());
	const { chapters, droppedChapters } = story;
	const current = chapters[chapters.length - 1];
	const scrollRef = useStickToBottom<HTMLDivElement>(
		current ? `${current.id}:${current.stepCount}:${current.text.length}` : ''
	);

	const toggle = (id: number) =>
		setOpenIds((prev) => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	return (
		<div
			ref={scrollRef}
			className="rounded overflow-y-auto p-1 select-text"
			style={{
				maxHeight: 320,
				backgroundColor: theme.colors.bgMain,
				border: `1px solid ${theme.colors.border}`,
			}}
			data-testid="cue-run-story"
		>
			{chapters.length === 0 && (
				<div className="px-2 py-1.5" style={{ color: theme.colors.textDim }}>
					Waiting for the agent's first update…
				</div>
			)}
			{droppedChapters > 0 && (
				<div className="px-2 py-1" style={{ color: theme.colors.textDim }}>
					{droppedChapters} earlier {droppedChapters === 1 ? 'update' : 'updates'} not kept
				</div>
			)}
			{chapters.map((chapter) => (
				<StoryChapter
					key={chapter.id}
					chapter={chapter}
					isCurrent={chapter === current}
					open={openIds.has(chapter.id)}
					onToggle={() => toggle(chapter.id)}
					theme={theme}
				/>
			))}
		</div>
	);
}

interface StoryChapterProps {
	chapter: CueRunChapter;
	isCurrent: boolean;
	open: boolean;
	onToggle: () => void;
	theme: Theme;
}

function StoryChapter({ chapter, isCurrent, open, onToggle, theme }: StoryChapterProps) {
	const { stepCount, failedCount } = chapter;
	const steps = open ? chapter.steps : isCurrent ? chapter.steps.slice(-CURRENT_STEPS_SHOWN) : [];
	const hidden = stepCount - steps.length;
	const Chevron = open ? ChevronDown : ChevronRight;

	return (
		<div
			className="rounded"
			style={
				isCurrent
					? {
							backgroundColor: transparentize(theme.colors.accent, theme.colors.bgMain, 0.12),
							border: `1px solid ${theme.colors.accent}`,
						}
					: { border: '1px solid transparent' }
			}
			data-testid={isCurrent ? 'cue-run-story-current' : undefined}
		>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={open}
				className="w-full flex items-start gap-2 px-2 py-1.5 text-left rounded hover:bg-white/5 transition-colors"
			>
				<Chevron
					className="w-3.5 h-3.5 mt-0.5 flex-shrink-0"
					style={{ color: theme.colors.textDim }}
				/>
				<span
					className="font-mono flex-shrink-0 whitespace-nowrap"
					style={{ color: theme.colors.textDim }}
				>
					{new Date(chapter.startedAt).toLocaleTimeString([], {
						hour: 'numeric',
						minute: '2-digit',
					})}
				</span>
				<span
					className={`flex-1 min-w-0 ${open ? 'whitespace-pre-wrap break-words' : 'truncate'}`}
					style={{
						color: theme.colors.textMain,
						fontWeight: isCurrent ? 600 : undefined,
					}}
				>
					{(open ? chapter.text.trim() : cueRunHeadline(chapter.text)) || 'Getting started'}
				</span>
				{failedCount > 0 && (
					<span
						className="flex-shrink-0 whitespace-nowrap tabular-nums"
						style={{ color: theme.colors.error }}
					>
						{failedCount} failed
					</span>
				)}
				<span
					className="flex-shrink-0 whitespace-nowrap tabular-nums"
					style={{ color: theme.colors.textDim }}
				>
					{stepCount} {stepCount === 1 ? 'step' : 'steps'}
				</span>
				{isCurrent && (
					<span
						className="flex-shrink-0 text-2xs font-bold uppercase tracking-wider"
						style={{ color: theme.colors.accent }}
					>
						Now
					</span>
				)}
			</button>
			{steps.length > 0 && (
				<div className="pl-8 pr-2 pb-1.5 space-y-0.5">
					{hidden > 0 && (
						<div style={{ color: theme.colors.textDim }}>
							{hidden} earlier {hidden === 1 ? 'step' : 'steps'}
						</div>
					)}
					{steps.map((step) => (
						<StoryStep key={step.id} step={step} theme={theme} />
					))}
				</div>
			)}
		</div>
	);
}

function StoryStep({ step, theme }: { step: CueRunStep; theme: Theme }) {
	const { status, text, code } = step;
	const running = status === 'running';
	return (
		<div className="flex items-center gap-2 min-w-0" title={code ? `${text}\n${code}` : text}>
			{running ? (
				<Spinner size={12} color={theme.colors.accent} ariaLabel="Running" />
			) : status === 'failed' ? (
				<X
					className="w-3 h-3 flex-shrink-0"
					style={{ color: theme.colors.error }}
					aria-label="Failed"
				/>
			) : (
				<Check
					className="w-3 h-3 flex-shrink-0"
					style={{ color: theme.colors.success }}
					aria-label="Done"
				/>
			)}
			<span className="flex-1 min-w-0 truncate" style={{ color: theme.colors.textDim }}>
				<span style={{ color: running ? theme.colors.textMain : undefined }}>{text}</span>
				{code && <span className="font-mono"> {code}</span>}
			</span>
			<span
				className="font-mono flex-shrink-0 whitespace-nowrap"
				style={{ color: running ? theme.colors.accent : theme.colors.textDim }}
			>
				{formatDuration(Math.max(0, (step.endedAt ?? Date.now()) - step.startedAt))}
			</span>
		</div>
	);
}
