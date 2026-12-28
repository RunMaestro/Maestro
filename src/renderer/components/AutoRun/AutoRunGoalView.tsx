/**
 * AutoRunGoalView - what a goal run is working from: its goal, its exit
 * criteria, and the agent's latest report. A goal run has no documents, so the
 * Playbook view shows this in place of the document pane.
 */

import { useMemo, type ReactNode } from 'react';
import type { BatchRunState, Theme } from '../../types';
import type { FileNode } from '../../types/fileTree';
import type { FileLinkClickOptions } from '../../utils/fileLinks/clickOptions';
import { generateAutoRunProseStyles } from '../../utils/markdownConfig';
import { Markdown } from '../Markdown';

interface AutoRunGoalViewProps {
	theme: Theme;
	batchState: BatchRunState;
	projectFileTree?: FileNode[];
	projectRoot?: string;
	onOpenProjectFile?: (path: string, options?: FileLinkClickOptions) => void;
	sshRemoteId?: string;
}

export function AutoRunGoalView({
	theme,
	batchState,
	projectFileTree,
	projectRoot,
	onOpenProjectFile,
	sshRemoteId,
}: AutoRunGoalViewProps) {
	const proseStyles = useMemo(() => generateAutoRunProseStyles(theme), [theme]);
	const section = (label: string, body: ReactNode) => (
		<section>
			<h3
				className="text-2xs font-semibold uppercase tracking-wider mb-2 select-none"
				style={{ color: theme.colors.textDim }}
			>
				{label}
			</h3>
			{body}
		</section>
	);
	const markdown = (content: string) => (
		<Markdown
			content={content}
			theme={theme}
			chatLineBreaks
			fileTree={projectFileTree}
			projectRoot={projectRoot}
			onFileClick={onOpenProjectFile}
			sshRemoteId={sshRemoteId}
		/>
	);

	return (
		<>
			<style>{proseStyles}</style>
			<div
				className="autorun-panel h-full overflow-y-auto scrollbar-thin border rounded p-4 space-y-6 select-text outline-none text-sm"
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				tabIndex={0}
				role="region"
				aria-label="Goal of this run"
			>
				{section(
					'Goal',
					batchState.goalText ? (
						markdown(batchState.goalText)
					) : (
						<p style={{ color: theme.colors.textDim }}>
							This run is on an older Maestro that does not share its goal text.
						</p>
					)
				)}
				{batchState.goalExitCriteria?.trim() &&
					section('Exit criteria', markdown(batchState.goalExitCriteria))}
				{batchState.goalRationale && section('Latest report', markdown(batchState.goalRationale))}
			</div>
		</>
	);
}
