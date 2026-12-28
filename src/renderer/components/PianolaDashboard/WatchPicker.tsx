/**
 * Choose which agents Pianola watches. The same form is the whole of first run
 * and the body of the "Choose agents" dialog.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { PianolaAgentGroupSelection } from '../../../shared/pianola/pianola-scope';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { currentWebLoginUser } from '../../services/webLoginSession';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Session, Theme } from '../../types';
import { FilterInput } from '../ui/FilterInput';
import { Modal } from '../ui/Modal';
import { isWebDesktop } from '../../utils/runtimeContext';
import { ConfirmDialog, FailureNotice, Notice, PnlButton } from './controls';
import type { PianolaSupervisorState, SaveRefusal } from './usePianolaSupervisor';
import {
	explainWatchRefusal,
	isAgentSelected,
	pickableAgents,
	selectionOf,
	setGroupJoins,
	setMembers,
	toggleAgent,
	watchRefusal,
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
	const refusal = watchRefusal(agent);
	return (
		<label className="pnl-check">
			<input
				type="checkbox"
				checked={!refusal && isAgentSelected(selection, agent)}
				disabled={disabled || !!refusal}
				onChange={onToggle}
			/>
			<span className="min-w-0">
				<span className="block pnl-truncate">{agent.name}</span>
				{refusal && <span className="block pnl-meta">{refusal}</span>}
			</span>
		</label>
	);
}

/** A browser that may not choose agents: what is done, and what is left to do where. */
export function WebOwnerSteps({ onCheck, onClose }: { onCheck: () => void; onClose?: () => void }) {
	const webLogin = useSettingsStore((state) => state.encoreFeatures.webLogin === true);
	const user = webLogin ? currentWebLoginUser() : null;
	const steps: { done: boolean; text: string }[] = [
		{
			done: webLogin,
			text: webLogin
				? 'Web Login is on.'
				: 'On your computer, open Settings, Plugins, Web Login. Turn it on and add an account for yourself.',
		},
		{
			done: !!user,
			text: user
				? `You are signed in here as ${user.displayName}.`
				: 'Open this page again and sign in with that account.',
		},
		{
			done: false,
			text: 'On your computer, open Settings, Plugins, Pianola and pick that account under "Your web account".',
		},
	];
	return (
		<div className="pnl-form">
			<p>
				Choose agents on your computer, in Pianola there. Everything else on this page works from
				here right away.
			</p>
			<div>
				<h3 className="mb-1">To choose them from this browser too</h3>
				<ol className="pnl-steps">
					{steps.map((step, index) => (
						<li key={index} data-done={step.done || undefined}>
							{step.done && <span className="sr-only">Done: </span>}
							{step.text}
						</li>
					))}
				</ol>
			</div>
			<div className="pnl-actions">
				<PnlButton onClick={onCheck}>Check again</PnlButton>
				{onClose && <PnlButton onClick={onClose}>Close</PnlButton>}
			</div>
		</div>
	);
}

export function WatchPicker({
	theme,
	supervisor,
	target,
	drive,
	onSaved,
	onCancel,
}: {
	theme: Theme;
	supervisor: PianolaSupervisorState;
	/** The list being edited; absent when nothing is watched yet. */
	target?: PianolaSupervisedTarget;
	/** A new list is kept moving, not only watched. */
	drive?: boolean;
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
	const [removing, setRemoving] = useState(false);

	const needle = filter.trim().toLowerCase();
	const shown = needle
		? agents.filter((agent) => agent.name.toLowerCase().includes(needle))
		: agents;
	const grouped = groups
		.map((group) => ({ group, members: shown.filter((agent) => agent.groupId === group.id) }))
		.filter((entry) => entry.members.length > 0);
	const loose = shown.filter((agent) => !groups.some((group) => group.id === agent.groupId));
	const watchable = agents.filter((agent) => !watchRefusal(agent));
	const picked = watchable.filter((agent) => isAgentSelected(selection, agent)).length;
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
			...(drive ? { drive: true as const } : {}),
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
				{isWebDesktop() ? (
					<WebOwnerSteps onCheck={supervisor.refresh} onClose={onCancel} />
				) : (
					<Notice tone="accent-color">
						This Maestro belongs to a different owner account, so it cannot change which agents are
						watched.
					</Notice>
				)}
				{onCancel && !isWebDesktop() && (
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
						const everyone = watchable.filter((agent) => agent.groupId === group.id);
						const ticked = everyone.filter((agent) => isAgentSelected(selection, agent)).length;
						const whole = everyone.length > 0 && ticked === everyone.length;
						return (
							<div key={group.id} className="pnl-group-row">
								<label className="pnl-check">
									<input
										type="checkbox"
										checked={whole}
										disabled={saving || everyone.length === 0}
										ref={(node) => {
											if (node) node.indeterminate = !whole && ticked > 0;
										}}
										onChange={() =>
											setSelection((current) => setMembers(current, everyone, !whole))
										}
									/>
									<span className="font-medium">{group.name}</span>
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
									<label className="pnl-check pnl-soft">
										<input
											type="checkbox"
											checked={selection.groupIds.includes(group.id)}
											disabled={saving}
											onChange={(event) => {
												const { checked } = event.target;
												setSelection((current) =>
													setGroupJoins(current, group.id, everyone, checked)
												);
											}}
										/>
										<span>Also agents added to {group.name} later</span>
									</label>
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
				<span>Also every agent I create from now on</span>
			</label>
			<p className="pnl-meta !mt-2">Worktrees of a watched agent are always watched too.</p>

			<details className="pnl-more">
				<summary>More options</summary>
				<div className="mt-2 pnl-two">
					<label>
						<span className="pnl-label">Which agent judges questions no rule fits</span>
						<select
							className="pnl-field"
							value={manager}
							disabled={saving}
							onChange={(event) => setManager(event.target.value)}
						>
							{sessions
								.filter((session) => !session.parentSessionId)
								.map((session) => (
									<option key={session.id} value={session.id} disabled={!!watchRefusal(session)}>
										{watchRefusal(session)
											? `${session.name} (runs on another host, so it cannot judge)`
											: session.name}
									</option>
								))}
						</select>
						<span className="pnl-meta block mt-1">
							Only used while a decision profile is saved. That is a summary of how you tend to
							answer. You can read it and switch judging off under Rules.
						</span>
					</label>
					<label>
						<span className="pnl-label">Name of this list, shown when you have several</span>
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
								? `${drive ? 'Keep' : 'Start watching'} ${picked} ${picked === 1 ? 'agent' : 'agents'}${drive ? ' moving' : ''}`
								: drive
									? 'Keep them moving'
									: 'Start watching'}
				</PnlButton>
				{onCancel && <PnlButton onClick={onCancel}>Cancel</PnlButton>}
				{target && (
					<PnlButton
						kind="danger"
						disabled={saving}
						className="ml-auto"
						onClick={() => setRemoving(true)}
					>
						Stop watching all
					</PnlButton>
				)}
				{empty && (
					<span className="pnl-soft" role="status">
						Choose at least one agent.
					</span>
				)}
			</div>
			{removing && target && (
				<ConfirmDialog
					theme={theme}
					title="Stop watching all of these agents?"
					confirm="Stop watching"
					onConfirm={() => void supervisor.unwatch(target.id).then(onSaved)}
					onClose={() => setRemoving(false)}
				>
					They keep working, but their questions no longer come here and no rule answers them. Your
					rules and history stay.
				</ConfirmDialog>
			)}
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
