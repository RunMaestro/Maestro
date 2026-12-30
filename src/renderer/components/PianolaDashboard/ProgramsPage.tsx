/** Standing programs and their plans. Only shown to people who have some. */

import { useState } from 'react';
import type { PianolaBriefProgram } from '../../../shared/pianola/pianola-programs';
import { formatRelativeTime } from '../../../shared/formatters';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { Dot, FailureNotice, Notice, PnlButton, Section, type Tone } from './controls';
import { usePianolaAction } from './ProgramItems';
import { programNeeds, type PortfolioData, type ProgramGroup } from './programs';
import { refreshPianolaFeed, type PianolaStatus } from './usePianolaFeed';

const tasks = (n: number): string => (n === 1 ? '1 task' : `${n} tasks`);

/** One state, what it means for the work already under way, and the one button that fits. */
function describeProgram({ id, status, loop, running }: PianolaBriefProgram): {
	tone: Tone;
	state: string;
	action: { label: string; run: () => Promise<void> };
} {
	const { pianola } = window.maestro;
	const finishing = running > 0 ? ` ${tasks(running)} already started and may still finish.` : '';
	if (status !== 'active')
		return {
			tone: 'off',
			state: `Paused. Pianola starts no new task.${finishing}`,
			action: { label: 'Resume', run: () => pianola.setProgramStatus(id, 'active') },
		};
	if (!loop.supervised)
		return {
			tone: 'off',
			state: `Stopped. Pianola is not moving it along.${finishing}`,
			action: { label: 'Start', run: () => pianola.superviseProgram(id) },
		};
	return {
		tone: 'on',
		state: `Running.${running > 0 ? ` ${tasks(running)} under way.` : ' No task is under way.'}${loop.lastWakeAt ? ` It last gave its lead agent something to do ${formatRelativeTime(loop.lastWakeAt)}.` : ''}`,
		action: { label: 'Pause', run: () => pianola.setProgramStatus(id, 'paused') },
	};
}

function ProgramRow({
	program,
	needing,
	onShowNeeds,
}: {
	program: PianolaBriefProgram;
	/** Its cards under "Only you". */
	needing: number;
	onShowNeeds: () => void;
}) {
	const { busy, error, run } = usePianolaAction();
	const plan = program.activePlanTitle ?? program.activePlanId;
	const { tone, state, action } = describeProgram(program);
	return (
		<li className="py-3" data-testid={`pianola-program-${program.id}`}>
			<div className="pnl-rule">
				<div className="pnl-rule-text">
					<div className="flex items-center gap-2 font-medium">
						<Dot tone={tone} />
						{program.title}
					</div>
					<div>{state}</div>
					<div className="pnl-meta">
						{[
							plan ? `Plan: ${plan}` : 'No active plan',
							program.verifiedLast7d > 0 ? `${program.verifiedLast7d} verified this week` : '',
						]
							.filter(Boolean)
							.join(', ')}
					</div>
					{needing > 0 && (
						<button type="button" className="pnl-link" onClick={onShowNeeds}>
							{needing} {needing === 1 ? 'thing needs' : 'things need'} you
						</button>
					)}
				</div>
				<div className="pnl-actions">
					<PnlButton disabled={busy} onClick={() => void run(action.run)}>
						{action.label}
					</PnlButton>
				</div>
			</div>
			{error && <FailureNotice what="That did not work" error={error} />}
		</li>
	);
}

function Groups<T extends { key: string }>({
	groups,
	children,
}: {
	groups: ProgramGroup<T>[];
	children: (row: T) => React.ReactNode;
}) {
	return (
		<>
			{groups.map((group) => (
				<div key={group.key} className="mb-3">
					{group.programTitle && <div className="pnl-meta">{group.programTitle}</div>}
					<ul className="pnl-rows">
						{group.rows.map((row) => (
							<li key={row.key}>{children(row)}</li>
						))}
					</ul>
				</div>
			))}
		</>
	);
}

export function ProgramsPage({
	portfolio,
	held,
	onShowNeeds,
	onOpen,
}: {
	portfolio: PortfolioData;
	/** Why no task is started right now. */
	held: PianolaStatus['held'];
	onShowNeeds: () => void;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const [mergingId, setMergingId] = useState<string | null>(null);
	const [mergeError, setMergeError] = useState<string | null>(null);
	const [mergedIds, setMergedIds] = useState<Record<string, boolean>>({});

	const handleMergeReviewed = async (runId: string): Promise<void> => {
		if (!window.maestro.pianola.mergeReviewed || mergingId) return;
		setMergingId(runId);
		setMergeError(null);
		try {
			const res = await window.maestro.pianola.mergeReviewed(runId);
			if (!res.ok) {
				setMergeError(res.error ?? 'Reviewed merge did not complete.');
			} else {
				setMergedIds((prev) => ({ ...prev, [runId]: true }));
				await refreshPianolaFeed();
			}
		} catch (err) {
			setMergeError(ipcErrorMessage(err));
		} finally {
			setMergingId(null);
		}
	};
	return (
		<>
			{held && (
				<Notice tone="accent-color">
					{held === 'paused' ? 'Pianola is paused' : 'Pianola only watches'}, so it starts no task
					and sends nothing for a plan. They go on when it keeps your agents moving again.
				</Notice>
			)}
			{portfolio.programs.length > 0 && (
				<Section title="Programs">
					<ul className="pnl-rows">
						{portfolio.programs.map((program) => (
							<ProgramRow
								key={program.id}
								program={program}
								needing={programNeeds(portfolio, program.id)}
								onShowNeeds={onShowNeeds}
							/>
						))}
					</ul>
				</Section>
			)}
			<Section title="Tasks in progress">
				{portfolio.running.length === 0 ? (
					<p className="pnl-soft">No task is under way.</p>
				) : (
					<Groups groups={portfolio.running}>
						{(task) => {
							const { agentId } = task;
							const body = (
								<>
									<Dot tone="busy" />
									<span className="min-w-0">
										<span className="block pnl-truncate">{task.title}</span>
										<span className="block pnl-meta pnl-truncate">
											{[task.agentName, task.planTitle, task.fixing ? 'fixing' : '']
												.filter(Boolean)
												.join(', ')}
										</span>
									</span>
								</>
							);
							return agentId ? (
								<button
									type="button"
									className="pnl-agent card-button"
									title={`Open ${task.agentName}`}
									onClick={() => onOpen(agentId, task.tabId)}
								>
									{body}
								</button>
							) : (
								<div className="pnl-agent">{body}</div>
							);
						}}
					</Groups>
				)}
			</Section>
			<Section title="Verified results">
				{mergeError && <FailureNotice what="Reviewed merge could not finish" error={mergeError} />}
				{portfolio.results.length === 0 ? (
					<p className="pnl-soft">
						None yet. A task counts once it is done and an independent check has passed.
					</p>
				) : (
					<Groups groups={portfolio.results}>
						{(result) => {
							const isMerged = result.merged || (result.runId ? mergedIds[result.runId] : false);
							const canMerge =
								!isMerged &&
								result.canMergeReviewed &&
								!!result.runId &&
								typeof window.maestro.pianola.mergeReviewed === 'function';
							return (
								<div className="pnl-agent">
									<Dot tone="on" />
									<span className="min-w-0">
										<span className="block pnl-truncate">{result.taskTitle}</span>
										<span className="block pnl-meta pnl-truncate">
											{result.planTitle}
											{result.branch && result.baseBranch
												? ` (${result.branch} -> ${result.baseBranch})`
												: ''}
										</span>
									</span>
									{isMerged && (
										<span className="pnl-pill" data-tone="on">
											Merged
										</span>
									)}
									{canMerge && (
										<PnlButton
											kind="primary"
											disabled={mergingId === result.runId}
											onClick={() => void handleMergeReviewed(result.runId!)}
										>
											{mergingId === result.runId ? 'Merging...' : 'Merge reviewed'}
										</PnlButton>
									)}
									<span className="pnl-meta">{formatRelativeTime(result.completedAt)}</span>
								</div>
							);
						}}
					</Groups>
				)}
			</Section>
		</>
	);
}
