/**
 * AutoDriveFilterView - the filter an agent wrote from its Auto Drive
 * instructions: its patterns, the replies it was tested on, and a button to have
 * it written again. Closed by default, because the patterns are regular
 * expressions; the closed title still says the state. See
 * `shared/autoDriveFilter.ts`.
 *
 * A filter belongs to one exact text, so a draft that is not saved has none, and
 * this says when it will.
 */

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { parseAutoDriveSettings } from '../../../shared/autoDrive';
import {
	autoDriveFilterStateLabel,
	autoDrivePatternLabel,
	describeAutoDriveFilterState,
	type AutoDriveFilterState,
} from '../../../shared/autoDriveFilter';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { regenerateAutoDriveFilter } from '../../services/autoDriveFilter';
import type { Session, Theme } from '../../types';
import { Disclosure } from '../ui/Disclosure';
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
	const stateLabel = state ? autoDriveFilterStateLabel(state) : undefined;
	return (
		<div
			className="rounded border px-3 py-2 space-y-2 text-xs"
			style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
			data-testid="auto-drive-filter"
		>
			<Disclosure
				theme={theme}
				title="Reply filter"
				scope={isSaved ? stateLabel : 'Written when you save'}
				testId="auto-drive-filter-detail"
			>
				<p>
					The agent&apos;s provider writes this from your instructions, on its cheap model. The Auto
					Drive model reads only the replies it lets through: a question you may have answered here,
					or work you act on without one.
				</p>
				{!isSaved && <p>Save to have the agent write a filter for the new text.</p>}
				{state && <p>{describeAutoDriveFilterState(state)}</p>}
				{filter && (
					<ul className="space-y-1 max-h-48 overflow-y-auto">
						{filter.patterns.map((pattern, index) => (
							<li key={index}>
								<span style={{ color: theme.colors.textMain }}>
									{autoDrivePatternLabel(pattern)}
								</span>{' '}
								<code className="font-mono break-all">{pattern.regex}</code>
							</li>
						))}
					</ul>
				)}
				{state && (
					<div className="flex items-center gap-2">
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
					</div>
				)}
				{filter && showTests && (
					<div className="space-y-2 max-h-64 overflow-y-auto">
						<TestReplies title="Must be read" replies={filter.match} />
						<TestReplies title="Must be skipped" replies={filter.skip} />
					</div>
				)}
			</Disclosure>
			{problem && (
				<p className="select-text" style={{ color: theme.colors.warning }}>
					{problem}
				</p>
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
