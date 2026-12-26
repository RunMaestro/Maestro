/**
 * How Pianola decides, in the person's own words. One text for all of Maestro, and
 * one for an agent or a group where it differs.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
	allowsSharing,
	draftLines,
	MAX_INSTRUCTION_CHARS,
	STARTER_INSTRUCTIONS,
	type PianolaInstructions,
} from '../../../shared/pianola/turn/instructions';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { useSessionStore } from '../../stores/sessionStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { FailureNotice, Notice, PnlButton, Section } from './controls';
import { describeProtection } from './protection';
import { pickableAgents } from './watch';
import type { Session } from '../../types';

/** Said wherever the person decides how much Pianola may do. */
export const ALWAYS_YOURS =
	'Deploying, publishing, merging, force pushing, deleting data, spending money, messaging people, and secrets or access always come to you.';

export type InstructionSubject = 'everything' | { agentId: string } | { groupId: string };

export interface InstructionsState {
	saved: PianolaInstructions | null;
	error: string | null;
	save: (subject: InstructionSubject, text: string) => Promise<boolean>;
}

export function useInstructions(): InstructionsState {
	const [saved, setSaved] = useState<PianolaInstructions | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		let live = true;
		window.maestro.pianola.getInstructions().then(
			(next) => live && setSaved(next),
			(cause: unknown) => live && setError(ipcErrorMessage(cause))
		);
		return () => {
			live = false;
		};
	}, []);
	const save = useCallback(async (subject: InstructionSubject, text: string) => {
		setError(null);
		try {
			setSaved(await window.maestro.pianola.setInstructions(subject, text));
			return true;
		} catch (cause) {
			setError(ipcErrorMessage(cause));
			return false;
		}
	}, []);
	return { saved, error, save };
}

export function InstructionField({
	value,
	onChange,
	label,
	rows,
	placeholder,
	disabled,
}: {
	value: string;
	onChange: (text: string) => void;
	label: string;
	rows: number;
	placeholder?: string;
	disabled?: boolean;
}) {
	return (
		<textarea
			className="pnl-field pnl-words"
			rows={rows}
			value={value}
			maxLength={MAX_INSTRUCTION_CHARS}
			aria-label={label}
			placeholder={placeholder}
			disabled={disabled}
			spellCheck
			onChange={(event) => onChange(event.target.value)}
		/>
	);
}

const SHARING_WORDS = 'Push feature branches and open pull requests when the work is done.';

/**
 * Whether the words in a field allow pushing, said while they are typed. A permission is
 * only taken from a plain sentence, so a wording that means yes to a person can be a no.
 */
export function SharingNote({
	words,
	quiet,
	unsaved,
}: {
	words: string;
	quiet?: boolean;
	/** Nobody accepted this text yet, so it allows nothing until it is saved. */
	unsaved?: boolean;
}) {
	const mentions = /\b(?:push\w*|branch(?:es)?|pull requests?|prs?|merge requests?)\b/i.test(words);
	if (allowsSharing(words))
		return quiet ? null : (
			<p className="pnl-meta mt-2" role="status">
				{unsaved ? 'Once you save them, these' : 'These'} words allow Pianola to push a branch that
				a chat made for itself, and to open its pull request. Every other push comes to you.
			</p>
		);
	if (!mentions)
		return quiet ? null : (
			<p className="pnl-meta mt-2" role="status">
				Pushing and pull requests come to you. To allow them, add: {SHARING_WORDS}
			</p>
		);
	return (
		<div className="mt-2">
			<Notice tone="warning">
				This wording does not allow Pianola to push. It takes a plain sentence, and anything added
				about pushing or pull requests counts as a condition. To allow it, write only this about
				them: {SHARING_WORDS}
			</Notice>
		</div>
	);
}

/** One saved text with its own Save, which only shows while there is something to save. */
function SavedField({
	label,
	saved,
	rows,
	placeholder,
	disabled,
	onSave,
	onRemove,
	note,
	unsaved,
}: {
	label: string;
	saved: string;
	rows: number;
	placeholder?: string;
	disabled: boolean;
	onSave: (text: string) => Promise<boolean>;
	onRemove?: () => void;
	/** What the text means, said while it is typed. */
	note?: (text: string) => ReactNode;
	/** The text is only a proposal so far, and can be saved as it is. */
	unsaved?: boolean;
}) {
	const [text, setText] = useState(saved);
	const [saving, setSaving] = useState(false);
	useEffect(() => setText(saved), [saved]);
	const changed = !!unsaved || text.trim() !== saved.trim();
	return (
		<div>
			<InstructionField
				label={label}
				value={text}
				rows={rows}
				placeholder={placeholder}
				disabled={disabled || saving}
				onChange={setText}
			/>
			{note?.(text)}
			{(changed || onRemove) && !disabled && (
				<div className="pnl-actions mt-2">
					{changed && (
						<>
							<PnlButton
								kind="primary"
								disabled={saving}
								onClick={() => {
									setSaving(true);
									void onSave(text).finally(() => setSaving(false));
								}}
							>
								Save
							</PnlButton>
							<PnlButton kind="quiet" disabled={saving} onClick={() => setText(saved)}>
								Undo changes
							</PnlButton>
						</>
					)}
					{onRemove && !changed && (
						<PnlButton kind="quiet" onClick={onRemove}>
							Remove
						</PnlButton>
					)}
				</div>
			)}
		</div>
	);
}

export function Instructions({
	state: { saved, error, save },
	decisions,
	driven,
	canEdit,
}: {
	state: InstructionsState;
	decisions: readonly PianolaDecisionRecord[];
	/** Agents Pianola starts turns for. */
	driven: readonly Session[];
	/** Only the owner writes these. */
	canEdit: boolean;
}) {
	const sessions = useSessionStore((store) => store.sessions);
	const groups = useSessionStore((store) => store.groups);
	const [adding, setAdding] = useState<string | null>(null);
	const agents = useMemo(() => pickableAgents(sessions), [sessions]);
	if (!saved)
		return error ? (
			<FailureNotice what="The instructions could not be loaded" error={error} />
		) : null;
	const own = [
		...Object.entries(saved.groups).map(([id, text]) => ({
			key: `g:${id}`,
			subject: { groupId: id } as const,
			name: groups.find((group) => group.id === id)?.name,
			text,
		})),
		...Object.entries(saved.agents).map(([id, text]) => ({
			key: `a:${id}`,
			subject: { agentId: id } as const,
			name: sessions.find((session) => session.id === id)?.name,
			text,
		})),
	].filter((entry) => entry.name);
	const free = [
		...groups
			.filter((group) => !saved.groups[group.id])
			.map((group) => ({ key: `g:${group.id}`, name: `${group.name} (group)` })),
		...agents
			.filter((agent) => !saved.agents[agent.id])
			.map((agent) => ({ key: `a:${agent.id}`, name: agent.name })),
	];
	const added = free.find((entry) => entry.key === adding);
	const everywhere = saved.everywhere ?? STARTER_INSTRUCTIONS;
	const drafts = canEdit ? draftLines(decisions, everywhere) : [];
	return (
		<>
			<Section title="How you decide">
				<p className="pnl-soft mb-3">
					Pianola answers and continues your agents by these words. Limits come first.{' '}
					{ALWAYS_YOURS}
				</p>
				<SavedField
					label="Instructions for all of Maestro"
					saved={everywhere}
					rows={7}
					placeholder="If you recommend one, take it. Leave texts for customers to me."
					disabled={!canEdit}
					onSave={(text) => save('everything', text)}
					unsaved={saved.everywhere === null}
					note={(text) => <SharingNote words={text} unsaved={saved.everywhere === null} />}
				/>
				{error && (
					<div className="mt-3">
						<FailureNotice what="Not saved" error={error} />
					</div>
				)}
				{!canEdit && <p className="pnl-meta mt-2">Only the owner can change these.</p>}
			</Section>
			{driven.length > 0 && (
				<Section title="If it reads something wrong">
					<p className="pnl-soft">
						With every turn it starts, Pianola tells the agent what stays yours.{' '}
						{describeProtection(driven)} An agent that only asks because of this has its full access
						back in your own turns.
					</p>
				</Section>
			)}
			{drafts.length > 0 && (
				<Section title="From your own answers">
					<p className="pnl-soft mb-2">
						Pianola already goes by these in the same project. Add one to use it everywhere.
					</p>
					<ul className="pnl-rows">
						{drafts.map((line) => (
							<li key={line} className="pnl-draft">
								<span>{line}</span>
								<PnlButton
									aria-label={`Add to your instructions: ${line}`}
									onClick={() => void save('everything', `${everywhere.trimEnd()}\n${line}`)}
								>
									Add
								</PnlButton>
							</li>
						))}
					</ul>
				</Section>
			)}
			{(own.length > 0 || (canEdit && free.length > 0)) && (
				<Section title="Where it differs">
					<div className="pnl-stack">
						{own.map(({ key, subject, name, text }) => (
							<div key={key}>
								<div className="pnl-label">{name}</div>
								<SavedField
									label={`Instructions for ${name}`}
									saved={text}
									rows={2}
									disabled={!canEdit}
									onSave={(next) => save(subject, next)}
									note={(next) => <SharingNote quiet words={`${everywhere}\n${next}`} />}
									onRemove={() => void save(subject, '')}
								/>
							</div>
						))}
						{added && (
							<div>
								<div className="pnl-label">{added.name}</div>
								<SavedField
									key={added.key}
									label={`Instructions for ${added.name}`}
									saved=""
									rows={2}
									placeholder="Added to the ones above. Where they disagree, these win."
									disabled={false}
									note={(text) => <SharingNote quiet words={`${everywhere}\n${text}`} />}
									onSave={async (text) => {
										const id = added.key.slice(2);
										const ok = await save(
											added.key.startsWith('g:') ? { groupId: id } : { agentId: id },
											text
										);
										if (ok) setAdding(null);
										return ok;
									}}
								/>
							</div>
						)}
						{canEdit && free.length > 0 && !added && (
							<select
								className="pnl-field pnl-pick"
								value=""
								aria-label="Add instructions for one agent or group"
								onChange={(event) => setAdding(event.target.value)}
							>
								<option value="">Add for one agent or group</option>
								{free.map(({ key, name }) => (
									<option key={key} value={key}>
										{name}
									</option>
								))}
							</select>
						)}
					</div>
				</Section>
			)}
		</>
	);
}
