/**
 * How Pianola decides, in the person's own words. One text for all of Maestro, and
 * one for an agent or a group where it differs.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
	draftLines,
	MAX_INSTRUCTION_CHARS,
	PIANOLA_INSTRUCTION_PRESETS,
	readingOf,
	STARTER_INSTRUCTIONS,
	unreadTexts,
	type Allowance,
	type PianolaInstructions,
} from '../../../shared/pianola/turn/instructions';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { useSessionStore } from '../../stores/sessionStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { FailureNotice, PnlButton } from './controls';
import { describeProtection } from './protection';
import { pickableAgents } from './watch';
import type { Session } from '../../types';

/** Said wherever the person decides how much Pianola may do. */
export const THE_RULE =
	'What your words cover, Pianola does without asking, also merging, deploying or paying. It asks you only before a step they do not cover and that cannot be undone.';

export type InstructionSubject = 'everything' | { agentId: string } | { groupId: string };

export interface InstructionsState {
	saved: PianolaInstructions | null;
	error: string | null;
	/** A model is reading what a saved text allows. */
	checking: boolean;
	save: (subject: InstructionSubject, text: string) => Promise<boolean>;
}

export function useInstructions(): InstructionsState {
	const [saved, setSaved] = useState<PianolaInstructions | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [checking, setChecking] = useState(false);
	const live = useRef(true);
	/** Show the texts, and have the ones read that nobody has read yet. */
	const show = useCallback(async (next: PianolaInstructions) => {
		if (!live.current) return;
		setSaved(next);
		if (unreadTexts(next).length === 0) return;
		setChecking(true);
		const read = await window.maestro.pianola.checkInstructions().catch(() => null);
		if (!live.current) return;
		if (read) setSaved(read);
		setChecking(false);
	}, []);
	useEffect(() => {
		live.current = true;
		window.maestro.pianola.getInstructions().then(show, (cause: unknown) => {
			if (live.current) setError(ipcErrorMessage(cause));
		});
		return () => {
			live.current = false;
		};
	}, [show]);
	const save = useCallback(
		async (subject: InstructionSubject, text: string) => {
			setError(null);
			try {
				void show(await window.maestro.pianola.setInstructions(subject, text));
				return true;
			} catch (cause) {
				setError(ipcErrorMessage(cause));
				return false;
			}
		},
		[show]
	);
	return { saved, error, checking, save };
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

function Allowances({ title, entries }: { title: string; entries: readonly Allowance[] }) {
	if (entries.length === 0) return null;
	return (
		<div>
			<div className="pnl-meta">{title}</div>
			<ul>
				{entries.map(({ what, quote, condition }) => (
					<li key={what + quote}>
						{what}
						{condition && !what.includes(condition) && `, ${condition}`}
						{/* Words that say it just like that need not be said twice. */}
						{!quote.toLowerCase().includes(what.toLowerCase()) && <q>{quote}</q>}
					</li>
				))}
			</ul>
		</div>
	);
}

/**
 * What a text lets Pianola do, and with which words, beside the box it stands in. Every
 * saved text is read once for that. `words` is what the box holds now, `saved` what counts.
 */
export function AllowsNote({
	instructions,
	checking,
	words,
	saved,
	quiet,
}: {
	instructions: PianolaInstructions;
	/** A model is reading a text that was just saved. */
	checking: boolean;
	words: string;
	/** Null until the person accepted a text. */
	saved: string | null;
	/** Only one agent or group. The general part is said once, above. */
	quiet?: boolean;
}) {
	const say = (text: string) => (
		<p className="pnl-meta mt-2" role="status">
			{text}
		</p>
	);
	const text = words.trim();
	const reading = readingOf(instructions, text);
	if (!reading)
		return saved === null || text !== saved.trim()
			? say('Once you save this, Pianola shows here what it allows.')
			: say(
					checking
						? 'Reading what this allows.'
						: 'No model has read yet what this allows. Pianola goes by your words all the same.'
				);
	const { allows, asks } = reading;
	if (quiet && allows.length + asks.length === 0) return null;
	return (
		<div className="pnl-allows mt-3" role="status">
			<Allowances title="Allowed by these words" entries={allows} />
			<Allowances title="Asks you before" entries={asks} />
			{!quiet && (
				<p className="pnl-meta">
					{allows.length === 0 &&
						'Nothing here allows a step that cannot be undone, so those come to you. '}
					A loose sentence allows a lot: {'\u201c'}do whatever it takes{'\u201d'} also covers
					deploying and paying.
				</p>
			)}
		</div>
	);
}

/** One-click starter templates so the owner does not have to author automation rules from scratch. */
export function PresetChips({
	value,
	disabled,
	onSelect,
}: {
	value: string;
	disabled?: boolean;
	onSelect: (text: string) => void;
}) {
	const current = value.trim();
	return (
		<div className="pnl-presets mb-2" role="group" aria-label="Instruction presets">
			{PIANOLA_INSTRUCTION_PRESETS.map((preset) => {
				const active = current === preset.text.trim();
				return (
					<button
						key={preset.id}
						type="button"
						className="pnl-preset"
						disabled={disabled}
						title={preset.summary}
						aria-pressed={active}
						onClick={() => onSelect(preset.text)}
					>
						{preset.label}
					</button>
				);
			})}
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
	showPresets,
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
	/** Show curated one-click instruction preset chips above the field. */
	showPresets?: boolean;
}) {
	const [text, setText] = useState(saved);
	const [saving, setSaving] = useState(false);
	useEffect(() => setText(saved), [saved]);
	const changed = !!unsaved || text.trim() !== saved.trim();
	return (
		<div>
			{showPresets && !disabled && (
				<PresetChips value={text} disabled={disabled || saving} onSelect={setText} />
			)}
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
	state: { saved, error, checking, save },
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
		<div className="pnl-stack">
			<section className="pnl-card" aria-label="Autopilot policy">
				<div className="mb-3">
					<h3>Autopilot policy</h3>
					<p className="pnl-meta mt-0.5">
						Plain-English rules Pianola follows when replying to your agents.
					</p>
				</div>
				<SavedField
					label="Instructions for all of Maestro"
					saved={everywhere}
					rows={6}
					placeholder="If you recommend one, take it. Leave texts for customers to me."
					disabled={!canEdit}
					showPresets
					onSave={(text) => save('everything', text)}
					unsaved={saved.everywhere === null}
					note={(text) => (
						<details className="pnl-more mt-2">
							<summary>What these words allow & safety guards</summary>
							<p className="pnl-soft mt-2">{THE_RULE}</p>
							<AllowsNote
								instructions={saved}
								checking={checking}
								words={text}
								saved={saved.everywhere}
							/>
							{driven.length > 0 && (
								<p className="pnl-meta mt-2">
									{describeProtection(driven)} In your own turns nothing is held.
								</p>
							)}
						</details>
					)}
				/>
				{error && (
					<div className="mt-3">
						<FailureNotice what="Not saved" error={error} />
					</div>
				)}
				{!canEdit && <p className="pnl-meta mt-2">Only the owner can change these.</p>}
			</section>
			{drafts.length > 0 && (
				<section className="pnl-card" aria-label="From your own answers">
					<h3 className="mb-1">From your own answers</h3>
					<p className="pnl-meta mb-2">
						Learned from your replies. Add any line to apply it everywhere.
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
				</section>
			)}
			{(own.length > 0 || (canEdit && free.length > 0)) &&
				(own.length > 0 || added ? (
					<section className="pnl-card" aria-label="Per-agent overrides">
						<h3 className="mb-2">Per-agent & group overrides</h3>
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
										note={(next) => (
											<AllowsNote
												quiet
												instructions={saved}
												checking={checking}
												words={next}
												saved={text}
											/>
										)}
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
										note={(text) => (
											<AllowsNote
												quiet
												instructions={saved}
												checking={checking}
												words={text}
												saved=""
											/>
										)}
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
					</section>
				) : (
					<details className="pnl-more">
						<summary>Per-agent & group overrides</summary>
						<div className="mt-2">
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
						</div>
					</details>
				))}
		</div>
	);
}
