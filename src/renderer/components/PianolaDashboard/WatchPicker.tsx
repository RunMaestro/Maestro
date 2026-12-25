/**
 * Choose which agents Pianola watches. The same form is the whole of first run
 * and the body of the "Choose agents" dialog.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { PianolaAgentGroupSelection } from '../../../shared/pianola/pianola-scope';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { openConfirmModal } from '../../stores/modalStore';
import { useSessionStore } from '../../stores/sessionStore';
import type { Session, Theme } from '../../types';
import { isSessionRemote } from '../../utils/sessionHelpers';
import { FilterInput } from '../ui/FilterInput';
import { Modal } from '../ui/Modal';
import { isWebDesktop } from '../../utils/runtimeContext';
import { FailureNotice, Notice, PnlButton } from './controls';
import type { PianolaSupervisorState, SaveRefusal } from './usePianolaSupervisor';
import {
	explainWatchRefusal,
	isAgentSelected,
	pickableAgents,
	selectionOf,
	toggleAgent,
	toggleGroup,
} from './watch';

/** Below this the whole list is visible at once and a filter is noise. */
const FILTER_FROM = 10;

function AgentCheck({
	agent,
	selection,
	disabled,
	onToggle,
}: {
	agent: Session;
	selection: PianolaAgentGroupSelection;
	disabled: boolean;
	onToggle: () => void;
}) {
	const remote = isSessionRemote(agent);
	return (
		<label className="pnl-check">
			<input
				type="checkbox"
				checked={!remote && isAgentSelected(selection, agent)}
				disabled={disabled || remote}
				onChange={onToggle}
			/>
			<span className="min-w-0">
				<span className="block pnl-truncate">{agent.name}</span>
				{remote && (
					<span className="block pnl-meta">Runs on another host, so it cannot be watched.</span>
				)}
			</span>
		</label>
	);
}

export function WatchPicker({
	theme,
	supervisor,
	target,
	onSaved,
	onCancel,
}: {
	theme: Theme;
	supervisor: PianolaSupervisorState;
	/** The list being edited; absent when nothing is watched yet. */
	target?: PianolaSupervisedTarget;
	onSaved: () => void;
	onCancel?: () => void;
}) {
	const sessions = useSessionStore((state) => state.sessions);
	const groups = useSessionStore((state) => state.groups);
	const agents = useMemo(() => pickableAgents(sessions), [sessions]);
	const pianolaId = sessions.find((session) => session.isPianola)?.id ?? '';
	const [selection, setSelection] = useState<PianolaAgentGroupSelection>(() => ({
		...selectionOf(target),
		// The older "watch new agents" switch never took effect without a list.
		...(!target && supervisor.autoWatchNewAgents ? { futureLocalAgents: true } : {}),
	}));
	const [manager, setManager] = useState(target?.managerAgentId ?? pianolaId);
	const [filter, setFilter] = useState('');
	const [saving, setSaving] = useState(false);
	const [refusal, setRefusal] = useState<SaveRefusal | null>(null);

	const needle = filter.trim().toLowerCase();
	const shown = needle
		? agents.filter((agent) => agent.name.toLowerCase().includes(needle))
		: agents;
	const grouped = groups
		.map((group) => ({ group, members: shown.filter((agent) => agent.groupId === group.id) }))
		.filter((entry) => entry.members.length > 0);
	const loose = shown.filter((agent) => !groups.some((group) => group.id === agent.groupId));
	const picked = agents.filter(
		(agent) => !isSessionRemote(agent) && isAgentSelected(selection, agent)
	).length;
	const empty = picked === 0 && !selection.groupIds.length && !selection.futureLocalAgents;

	const save = async (): Promise<void> => {
		setSaving(true);
		setRefusal(null);
		// A selection may name agents that were deleted since; they cover nothing.
		const refused = await supervisor.saveScope({
			...target,
			kind: 'watch-scope',
			enabled: target?.enabled ?? true,
			managerAgentId: manager || pianolaId,
			selection,
		});
		setSaving(false);
		if (refused) setRefusal(refused);
		else onSaved();
	};
	const blocking = supervisor.watched.filter((row) => refusal?.blockedBy.includes(row.targetId));
	const stopBlockingAndSave = async (): Promise<void> => {
		setSaving(true);
		for (const row of blocking) await supervisor.unwatch(row.targetId);
		await save();
	};

	if (!supervisor.canConfigure)
		return (
			<div className="pnl-form">
				<Notice tone="accent-color">
					{isWebDesktop() ? (
						<>
							Agents are chosen in the desktop app. To choose them from this browser too, sign in
							here with your own Web Login account, then pick that account in the desktop app under
							Settings, Plugins, Pianola.
						</>
					) : (
						'This Maestro belongs to a different owner account, so it cannot change which agents are watched.'
					)}
				</Notice>
				{onCancel && (
					<div className="pnl-actions">
						<PnlButton onClick={onCancel}>Close</PnlButton>
					</div>
				)}
			</div>
		);

	if (agents.length === 0)
		return (
			<p className="pnl-soft">
				There are no agents to watch yet. Create one with New Agent, then come back here.
			</p>
		);

	return (
		<form
			className="pnl-form"
			onSubmit={(event) => {
				event.preventDefault();
				if (!empty && !saving) void save();
			}}
		>
			<div>
				{agents.length >= FILTER_FROM && (
					<div className="mb-2">
						<FilterInput
							theme={theme}
							value={filter}
							onChange={setFilter}
							placeholder="Find an agent"
							width="100%"
						/>
					</div>
				)}
				<div role="group" aria-label="Agents to watch">
					{grouped.map(({ group, members }) => {
						const whole = selection.groupIds.includes(group.id);
						return (
							<div key={group.id} className="pnl-group-row">
								<label className="pnl-check">
									<input
										type="checkbox"
										checked={whole}
										disabled={saving}
										ref={(node) => {
											if (node)
												node.indeterminate =
													!whole && members.some((member) => isAgentSelected(selection, member));
										}}
										onChange={() =>
											setSelection((current) => toggleGroup(current, group.id, members))
										}
									/>
									<span>
										<span className="font-medium">{group.name}</span>
										<span className="pnl-meta block">
											Everyone in this group, including agents you add to it later
										</span>
									</span>
								</label>
								<div className="pnl-group-members">
									{members.map((agent) => (
										<AgentCheck
											key={agent.id}
											agent={agent}
											selection={selection}
											disabled={saving}
											onToggle={() => setSelection((current) => toggleAgent(current, agent))}
										/>
									))}
								</div>
							</div>
						);
					})}
					{loose.length > 0 && (
						<div className="pnl-group-row">
							{loose.map((agent) => (
								<AgentCheck
									key={agent.id}
									agent={agent}
									selection={selection}
									disabled={saving}
									onToggle={() => setSelection((current) => toggleAgent(current, agent))}
								/>
							))}
						</div>
					)}
					{shown.length === 0 && <p className="pnl-soft">No agent matches "{filter}".</p>}
				</div>
			</div>

			<label className="pnl-check pnl-group-row">
				<input
					type="checkbox"
					checked={selection.futureLocalAgents === true}
					disabled={saving}
					onChange={(event) =>
						setSelection(({ futureAgentBaselineIds: _stamp, futureLocalAgents: _on, ...rest }) =>
							event.target.checked ? { ...rest, futureLocalAgents: true } : rest
						)
					}
				/>
				<span>
					Watch agents I create from now on
					<span className="pnl-meta block">Their worktrees are always included.</span>
				</span>
			</label>

			<details className="pnl-more">
				<summary>More options</summary>
				<div className="mt-2 pnl-two">
					<label>
						<span className="pnl-label">Who judges asks no rule covers</span>
						<select
							className="pnl-field"
							value={manager}
							disabled={saving}
							onChange={(event) => setManager(event.target.value)}
						>
							{sessions
								.filter((session) => !session.parentSessionId && !isSessionRemote(session))
								.map((session) => (
									<option key={session.id} value={session.id}>
										{session.name}
									</option>
								))}
						</select>
						<span className="pnl-meta block mt-1">
							Only used once Pianola has a decision profile or memory to judge from. High-risk asks
							never go there.
						</span>
					</label>
					<label>
						<span className="pnl-label">Name of this list</span>
						<input
							className="pnl-field"
							value={selection.label}
							disabled={saving}
							onChange={(event) =>
								setSelection((current) => ({ ...current, label: event.target.value }))
							}
						/>
					</label>
				</div>
			</details>

			{refusal && blocking.length > 0 && (
				<Notice
					tone="warning"
					action={
						<PnlButton disabled={saving} onClick={() => void stopBlockingAndSave()}>
							{blocking.length === 1 ? 'Stop it and continue' : 'Stop them and continue'}
						</PnlButton>
					}
				>
					{`${blocking.length === 1 ? 'One chat' : `${blocking.length} chats`} of ${[...new Set(blocking.map((row) => row.agentName))].join(', ')} ${explainWatchRefusal(refusal.reason)}`}
				</Notice>
			)}
			{refusal && blocking.length === 0 && (
				<FailureNotice what="Not saved" error={explainWatchRefusal(refusal.reason)} />
			)}

			<div className="pnl-actions">
				<PnlButton
					type="submit"
					kind="primary"
					disabled={empty || saving || !selection.label.trim()}
				>
					{saving
						? 'Saving'
						: target
							? 'Save'
							: picked > 0
								? `Start watching ${picked} ${picked === 1 ? 'agent' : 'agents'}`
								: 'Start watching'}
				</PnlButton>
				{onCancel && <PnlButton onClick={onCancel}>Cancel</PnlButton>}
				{target && (
					<PnlButton
						kind="danger"
						disabled={saving}
						className="ml-auto"
						onClick={() =>
							openConfirmModal(
								'Stop watching all of these agents? Your rules and history stay.',
								() => void supervisor.unwatch(target.id).then(onSaved)
							)
						}
					>
						Stop watching all
					</PnlButton>
				)}
			</div>
		</form>
	);
}

export function WatchPickerDialog({
	theme,
	supervisor,
	target,
	onClose,
}: {
	theme: Theme;
	supervisor: PianolaSupervisorState;
	target?: PianolaSupervisedTarget;
	onClose: () => void;
}) {
	// The list can be removed from the CLI while its dialog is open.
	const gone = !!target && !supervisor.targets.some((entry) => entry.id === target.id);
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useEffect(() => {
		if (gone) closeRef.current();
	}, [gone]);
	return (
		<Modal
			theme={theme}
			title="Choose agents to watch"
			priority={MODAL_PRIORITIES.PIANOLA_WATCH_PICKER}
			zIndex={MODAL_PRIORITIES.PIANOLA_WATCH_PICKER}
			onClose={onClose}
			closeOnBackdropClick
			portal
			width={560}
			maxHeight="86vh"
			contentClassName="pnl-dialog p-5 overflow-y-auto flex-1"
		>
			<WatchPicker
				theme={theme}
				supervisor={supervisor}
				target={target}
				onSaved={onClose}
				onCancel={onClose}
			/>
		</Modal>
	);
}
