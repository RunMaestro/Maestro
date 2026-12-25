/** Standing programs and their plans. Only shown to people who have some. */

import type { PianolaBriefProgram } from '../../../shared/pianola/pianola-programs';
import { formatRelativeTime } from '../../../shared/formatters';
import { Dot, FailureNotice, PnlButton, Section } from './controls';
import { usePianolaAction } from './ProgramItems';
import type { PortfolioData, ProgramGroup } from './programs';

function ProgramRow({ program }: { program: PianolaBriefProgram }) {
	const { busy, error, run } = usePianolaAction();
	const active = program.status === 'active';
	const plan = program.activePlanTitle ?? program.activePlanId;
	const { loop } = program;
	const facts = [
		plan ? `Plan: ${plan}` : 'No active plan',
		program.running > 0 ? `${program.running} running` : '',
		program.openAsks > 0 ? `${program.openAsks} waiting for you` : '',
		program.verifiedLast7d > 0 ? `${program.verifiedLast7d} verified this week` : '',
	].filter(Boolean);
	return (
		<li className="py-3" data-testid={`pianola-program-${program.id}`}>
			<div className="pnl-rule">
				<div className="pnl-rule-text">
					<div className="flex items-center gap-2 font-medium">
						<Dot tone={!active ? 'off' : loop.supervised ? 'on' : 'warn'} />
						{program.title}
					</div>
					<div className="pnl-soft">{facts.join(', ')}</div>
					<div className="pnl-meta">
						{!active
							? 'Paused'
							: loop.supervised
								? loop.lastWakeAt
									? `Running, last woke its lead ${formatRelativeTime(loop.lastWakeAt)}${loop.lastWakeReason ? ` (${loop.lastWakeReason.replace(/-/g, ' ')})` : ''}`
									: 'Running'
								: 'Not running. Its lead is not woken for new work.'}
					</div>
				</div>
				<div className="pnl-actions">
					{active && !loop.supervised && (
						<PnlButton
							disabled={busy}
							onClick={() => void run(() => window.maestro.pianola.superviseProgram(program.id))}
						>
							Run it
						</PnlButton>
					)}
					<PnlButton
						kind="quiet"
						disabled={busy}
						onClick={() =>
							void run(() =>
								window.maestro.pianola.setProgramStatus(program.id, active ? 'paused' : 'active')
							)
						}
					>
						{active ? 'Pause' : 'Resume'}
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
	onOpen,
}: {
	portfolio: PortfolioData;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	return (
		<>
			{portfolio.programs.length > 0 && (
				<Section title="Programs">
					<ul className="pnl-rows">
						{portfolio.programs.map((program) => (
							<ProgramRow key={program.id} program={program} />
						))}
					</ul>
				</Section>
			)}
			<Section title="Tasks in progress">
				{portfolio.running.length === 0 ? (
					<p className="pnl-soft">No task is running.</p>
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
				{portfolio.results.length === 0 ? (
					<p className="pnl-soft">
						None yet. A task counts once it is done and an independent check has passed.
					</p>
				) : (
					<Groups groups={portfolio.results}>
						{(result) => (
							<div className="pnl-agent">
								<Dot tone="on" />
								<span className="min-w-0">
									<span className="block pnl-truncate">{result.taskTitle}</span>
									<span className="block pnl-meta pnl-truncate">{result.planTitle}</span>
								</span>
								<span className="pnl-meta">{formatRelativeTime(result.completedAt)}</span>
							</div>
						)}
					</Groups>
				)}
			</Section>
		</>
	);
}
