/**
 * AutoDriveFilterView - the filter an agent wrote from its Auto Drive
 * instructions: its patterns, the replies it was tested on, and a button to have
 * it written again. See `shared/autoDriveFilter.ts`.
 *
 * A filter belongs to one exact text, so a draft that is not saved has none, and
 * this says when it will.
 */

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { parseAutoDriveSettings } from '../../../shared/autoDrive';
import {
	autoDrivePatternLabel,
	describeAutoDriveFilterState,
	type AutoDriveFilterState,
} from '../../../shared/autoDriveFilter';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { regenerateAutoDriveFilter } from '../../services/autoDriveFilter';
import type { Session, Theme } from '../../types';
import { HeaderActionButton } from '../ui/HeaderActionButton';
import { Spinner } from '../ui/Spinner';

export interface AutoDriveFilterViewProps {
	theme: Theme;
	agent: Session;
	/** The draft in the form. */
	instructions: string;
}

export function AutoDriveFilterView({ theme, agent, instructions }: AutoDriveFilterViewProps) {
	const saved = parseAutoDriveSettings(agent.autoDrive)?.instructions;
	const isSaved = saved === instructions.trim();
	const [state, setState] = useState<AutoDriveFilterState | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [showTests, setShowTests] = useState(false);

	useEffect(() => {
		setState(null);
		setProblem(null);
		if (!saved || !isSaved) return;
		let current = true;
		const read = () => {
			window.maestro.autoDrive.getFilter(saved).then(
				(next) => current && setState(next),
				(error: unknown) => current && setProblem(ipcErrorMessage(error))
			);
		};
		read();
		const unsubscribe = window.maestro.autoDrive.onFilterChanged(read);
		return () => {
			current = false;
			unsubscribe();
		};
	}, [saved, isSaved]);

	const regenerate = () => {
		setProblem(null);
		regenerateAutoDriveFilter(agent.id).catch((error: unknown) =>
			setProblem(ipcErrorMessage(error))
		);
	};

	const filter = state?.filter;
	return (
		<div
			className="rounded border p-3 space-y-2 text-xs"
			style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
			data-testid="auto-drive-filter"
		>
			<div className="flex items-center gap-2">
				<span className="font-bold uppercase opacity-70" style={{ color: theme.colors.textMain }}>
					Reply filter
				</span>
				<span className="flex-1" />
				{filter && (
					<HeaderActionButton
						theme={theme}
						variant="ghost"
						size="compact"
						pressed={showTests}
						onClick={() => setShowTests((shown) => !shown)}
					>
						Test replies
					</HeaderActionButton>
				)}
				{state && (
					<HeaderActionButton
						theme={theme}
						variant="ghost"
						size="compact"
						icon={state.writing ? <Spinner /> : <RefreshCw />}
						disabled={state.writing}
						onClick={regenerate}
						title="Have the agent write the filter again from the saved instructions"
					>
						Regenerate
					</HeaderActionButton>
				)}
			</div>
			<p>
				The agent&apos;s provider writes this from your instructions, on its cheap model. The Auto
				Drive model reads only the replies it lets through: a question you may have answered here,
				or work you act on without one.
			</p>
			{!isSaved && <p>Save to have the agent write a filter for the new text.</p>}
			{state && <p>{describeAutoDriveFilterState(state)}</p>}
			{problem && <p style={{ color: theme.colors.warning }}>{problem}</p>}
			{filter && (
				<ul className="space-y-1 max-h-48 overflow-y-auto select-text">
					{filter.patterns.map((pattern, index) => (
						<li key={index}>
							<span style={{ color: theme.colors.textMain }}>{autoDrivePatternLabel(pattern)}</span>{' '}
							<code className="font-mono break-all">{pattern.regex}</code>
						</li>
					))}
				</ul>
			)}
			{filter && showTests && (
				<div className="space-y-2 max-h-64 overflow-y-auto select-text">
					<TestReplies title="Must be read" replies={filter.match} />
					<TestReplies title="Must be skipped" replies={filter.skip} />
				</div>
			)}
		</div>
	);
}

function TestReplies({ title, replies }: { title: string; replies: readonly string[] }) {
	return (
		<div>
			<p className="font-bold">{title}</p>
			<ul className="list-disc pl-4 space-y-1">
				{replies.map((reply, index) => (
					<li key={index}>{reply}</li>
				))}
			</ul>
		</div>
	);
}
