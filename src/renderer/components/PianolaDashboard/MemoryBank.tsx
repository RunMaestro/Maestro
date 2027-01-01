/**
 * Pianola Memory Bank v2: instant FTS5 search, clean category filter pills,
 * quick "Teach Pianola" bar, and a 2-column split view (list + sticky inspector).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pin } from 'lucide-react';
import { stripMarkdown } from '../../../shared/markdown';
import type {
	ContextualMemory,
	MemoryPacket,
	MemoryRequest,
	MemorySource,
} from '../../../shared/pianola/memory';
import { formatRelativeTime } from '../../../shared/formatters';
import { openConfirmModal } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../utils/runtimeContext';
import { FilterInput } from '../ui/FilterInput';
import { FailureNotice, PnlButton, Section } from './controls';
import { projectName } from './memoryText';

type CategoryFilter = 'all' | 'preference' | 'decision' | 'project' | 'pinned';

const STATUS: Record<ContextualMemory['status'], string> = {
	current: '',
	proposed: 'Proposed',
	contested: 'Conflict',
	superseded: 'Past',
};

const SUPPORT: Record<ContextualMemory['support'], string> = {
	explicit: 'You said it',
	observed: 'Observed in chats',
	inferred: 'Inferred from chats',
	unverified: 'Unverified',
};

const day = (iso: string): string =>
	new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

function scopeAndDate({ projectPath, projectId, validFrom, validTo }: ContextualMemory): string {
	const scope = projectId === null ? 'All projects' : projectPath ? projectName(projectPath) : '';
	const time = validTo ? `until ${day(validTo)}` : validFrom ? `since ${day(validFrom)}` : '';
	return [scope, time].filter(Boolean).join(' · ');
}

export function MemoryBank({
	theme,
	sources,
	bankRevision,
	request,
}: {
	theme: Theme;
	sources: MemorySource[];
	bankRevision?: string;
	request: <T>(payload: MemoryRequest) => Promise<T>;
}) {
	const [query, setQuery] = useState('');
	const [project, setProject] = useState('');
	const [category, setCategory] = useState<CategoryFilter>('all');
	const [showHistory, setShowHistory] = useState(false);
	const [memories, setMemories] = useState<ContextualMemory[] | null>(null);
	const [selected, setSelected] = useState<ContextualMemory | null>(null);
	const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
	const [note, setNote] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const loadSeqRef = useRef(0);

	const projects = useMemo(
		() => [...new Set(sources.map((source) => source.projectPath))].filter(Boolean),
		[sources]
	);

	const run = async (operation: () => Promise<void>): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			await operation();
		} catch (cause) {
			setError(ipcErrorMessage(cause));
		} finally {
			setBusy(false);
		}
	};

	const load = useCallback(async (): Promise<void> => {
		const seq = ++loadSeqRef.current;
		const projectPath = project || undefined;
		if (!query.trim()) {
			const next = await request<ContextualMemory[]>({
				action: 'list',
				projectPath,
				includeHistory: showHistory,
			});
			if (seq === loadSeqRef.current) setMemories(next);
			return;
		}
		const packet = await request<MemoryPacket>({
			action: 'recall',
			query: {
				query,
				projectPath,
				allProjects: !projectPath,
				limit: 40,
				intent: showHistory ? { mode: 'history' } : { mode: 'current' },
			},
		});
		if (seq === loadSeqRef.current) setMemories(packet.memories);
	}, [project, query, request, showHistory]);

	// Instant sub-5ms FTS5 recall updates live as you type and refreshes when new memories arrive.
	const loadRef = useRef(load);
	loadRef.current = load;
	useEffect(() => {
		const delay = query.trim() ? 140 : 0;
		const timer = setTimeout(() => {
			void run(() => loadRef.current());
		}, delay);
		return () => clearTimeout(timer);
	}, [project, showHistory, query, bankRevision]);

	const filtered = useMemo(() => {
		const items = memories ?? [];
		if (category === 'all') return items;
		if (category === 'pinned') return items.filter((m) => m.pinned);
		if (category === 'preference') {
			return items.filter((m) => m.kind === 'preference' || m.kind === 'commitment');
		}
		if (category === 'decision') return items.filter((m) => m.kind === 'decision');
		return items.filter(
			(m) => m.kind === 'project' || m.kind === 'context' || m.kind === 'episode'
		);
	}, [memories, category]);

	const activeSelected = useMemo(() => {
		if (editing) {
			const editedRow =
				filtered.find((m) => m.id === editing.id) ??
				(memories ?? []).find((m) => m.id === editing.id);
			if (editedRow) return editedRow;
		}
		if (!selected) return filtered[0] ?? null;
		return filtered.find((m) => m.id === selected.id) ?? filtered[0] ?? null;
	}, [editing, filtered, memories, selected]);

	const open = (memory: ContextualMemory | null): void => {
		setSelected(memory);
		setEditing(null);
	};

	const activeCorrection =
		editing && activeSelected && editing.id === activeSelected.id ? editing.text : null;

	const exportBank = (): Promise<void> =>
		run(async () => {
			const data = await request({ action: 'export' });
			const url = URL.createObjectURL(
				new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
			);
			const link = document.createElement('a');
			link.href = url;
			link.download = 'pianola-memory.json';
			link.click();
			URL.revokeObjectURL(url);
		});

	return (
		<>
			{error && <FailureNotice what="That did not work" error={error} />}
			<form
				className="pnl-memory-remember"
				onSubmit={(event) => {
					event.preventDefault();
					const text = note.trim();
					if (text && !busy) {
						void run(async () => {
							const created = await request<ContextualMemory>({
								action: 'remember',
								text,
								projectPath: project || undefined,
							});
							setNote('');
							await load();
							if (created?.id) open(created);
						});
					}
				}}
			>
				<input
					className="pnl-field"
					value={note}
					aria-label="Something to remember"
					placeholder="Teach Pianola a preference, convention, or decision (instant, 0 tokens)..."
					onChange={(event) => setNote(event.target.value)}
				/>
				<PnlButton type="submit" kind="primary" disabled={busy || !note.trim()}>
					Remember
				</PnlButton>
			</form>

			<Section
				title={`Saved knowledge (${filtered.length})`}
				action={
					<div className="pnl-actions">
						<PnlButton
							kind="quiet"
							aria-pressed={showHistory}
							onClick={() => setShowHistory((v) => !v)}
						>
							{showHistory ? 'Hide past' : 'Include past'}
						</PnlButton>
						<PnlButton kind="quiet" disabled={busy} onClick={() => void exportBank()}>
							Export JSON
						</PnlButton>
					</div>
				}
			>
				<div className="pnl-toolbar">
					<div className="min-w-0 flex-1 basis-60">
						<FilterInput
							theme={theme}
							value={query}
							onChange={setQuery}
							placeholder="Search preferences, decisions, and project facts..."
							width="100%"
						/>
					</div>
					{projects.length > 0 && (
						<select
							className="pnl-field !w-auto max-w-full"
							aria-label="Project"
							value={project}
							onChange={(event) => setProject(event.target.value)}
						>
							<option value="">All projects</option>
							{projects.map((p) => (
								<option key={p} value={p}>
									{projectName(p)}
								</option>
							))}
						</select>
					)}
				</div>

				<div className="pnl-presets mb-4" role="group" aria-label="Filter by category">
					{(
						[
							['all', 'All'],
							['preference', 'Preferences'],
							['decision', 'Decisions'],
							['project', 'Projects'],
							['pinned', 'Pinned'],
						] as const
					).map(([id, label]) => (
						<button
							key={id}
							type="button"
							className="pnl-preset"
							aria-pressed={category === id}
							onClick={() => setCategory(id)}
						>
							{label}
						</button>
					))}
				</div>

				{memories === null ? (
					<p className="pnl-soft">{error ? 'Nothing could be read.' : 'Loading...'}</p>
				) : filtered.length === 0 ? (
					<div className="pnl-all-clear" data-tone="off">
						<div>
							<h3>{query.trim() ? 'No matching memories' : 'No facts stored yet'}</h3>
							<p>
								{query.trim()
									? 'Try a broader search or clear the category filter.'
									: 'Facts appear here as Pianola distills high-signal chats, or teach it one above.'}
							</p>
						</div>
					</div>
				) : (
					<div className="pnl-memory-split">
						<ul className="pnl-rows">
							{filtered.map((memory) => {
								const isSelected = activeSelected?.id === memory.id;
								return (
									<li key={memory.id}>
										<button
											type="button"
											className="pnl-agent card-button !grid-cols-[minmax(0,1fr)_auto]"
											aria-current={isSelected ? 'true' : undefined}
											style={
												isSelected ? { backgroundColor: 'var(--pnl-surface-hover)' } : undefined
											}
											onClick={() => open(memory)}
										>
											<span className="min-w-0">
												<span className="block break-words">{stripMarkdown(memory.text)}</span>
												<span className="block pnl-meta mt-0.5">{scopeAndDate(memory)}</span>
											</span>
											<span className="pnl-actions shrink-0">
												{memory.pinned && (
													<span className="pnl-pill" data-tone="on">
														<Pin className="w-3 h-3 mr-1" aria-hidden="true" />
														Pinned
													</span>
												)}
												{STATUS[memory.status] && (
													<span
														className="pnl-pill"
														data-tone={memory.status === 'contested' ? 'warn' : undefined}
													>
														{STATUS[memory.status]}
													</span>
												)}
											</span>
										</button>
									</li>
								);
							})}
						</ul>

						{activeSelected && (
							<div className="pnl-memory-inspector">
								<MemoryDetail
									memory={activeSelected}
									sources={sources}
									correction={activeCorrection}
									busy={busy}
									onCorrection={(text) => {
										if (text === null) {
											setEditing(null);
											return;
										}
										setSelected(activeSelected);
										setEditing({ id: activeSelected.id, text });
									}}
									onCorrect={(text) => {
										const targetId = editing?.id;
										if (!targetId || targetId !== activeSelected.id) return;
										void run(async () => {
											open(
												await request<ContextualMemory>({
													action: 'correct',
													id: targetId,
													text,
													projectPath: project || undefined,
												})
											);
											await load();
										});
									}}
									onPin={() =>
										void run(async () => {
											const updated = await request<ContextualMemory>({
												action: 'pin',
												id: activeSelected.id,
												pinned: !activeSelected.pinned,
											});
											setSelected(updated);
											await load();
										})
									}
									onForget={() =>
										openConfirmModal(
											'Forget this for good? Pianola will not learn it again from the same chats. Your chats are not deleted.',
											() =>
												void run(async () => {
													await request({ action: 'forget', id: activeSelected.id });
													open(null);
													await load();
												})
										)
									}
								/>
							</div>
						)}
					</div>
				)}
			</Section>
		</>
	);
}

function MemoryDetail({
	memory,
	sources,
	correction,
	busy,
	onCorrection,
	onCorrect,
	onPin,
	onForget,
}: {
	memory: ContextualMemory;
	sources: MemorySource[];
	correction: string | null;
	busy: boolean;
	onCorrection: (text: string | null) => void;
	onCorrect: (text: string) => void;
	onPin: () => void;
	onForget: () => void;
}) {
	return (
		<article className="pnl-card">
			<div className="pnl-card-head">
				<span className="pnl-pill" data-tone={memory.pinned ? 'on' : undefined}>
					{memory.kind}
				</span>
				<span className="pnl-meta">{SUPPORT[memory.support]}</span>
				<span className="pnl-meta">{scopeAndDate(memory)}</span>
			</div>

			<div className="pnl-well pnl-quote">{stripMarkdown(memory.text)}</div>

			{memory.rationale && memory.support !== 'explicit' && (
				<p className="pnl-soft text-sm mt-2">{memory.rationale}</p>
			)}

			{memory.evidence.length > 0 && (
				<details className="pnl-more mt-3">
					<summary>Source evidence ({memory.evidence.length})</summary>
					<ul className="pnl-rows mt-2">
						{memory.evidence.map((entry) => {
							const source = sources.find((candidate) => candidate.id === entry.sourceId);
							return (
								<li key={entry.id} className="py-2">
									<div className="pnl-well pnl-quote text-xs">{entry.quote || entry.text}</div>
									<div className="flex flex-wrap items-center gap-x-3 mt-1">
										<span className="pnl-meta">
											{entry.role === 'user' ? 'You' : 'Agent'}
											{entry.timestamp && ` · ${formatRelativeTime(entry.timestamp)}`}
										</span>
										{source && !isWebDesktop() && (
											<PnlButton
												kind="quiet"
												onClick={() => void window.maestro.shell.showItemInFolder(source.filePath)}
											>
												Show original file
											</PnlButton>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				</details>
			)}

			{correction !== null && (
				<textarea
					className="pnl-field mt-3"
					rows={3}
					autoFocus
					aria-label="Edit this fact"
					value={correction}
					onChange={(event) => onCorrection(event.target.value)}
				/>
			)}

			<div className="pnl-card-foot">
				{correction === null ? (
					<>
						<PnlButton disabled={busy} onClick={() => onCorrection(memory.text)}>
							Edit
						</PnlButton>
						<PnlButton kind="quiet" disabled={busy} onClick={onPin}>
							{memory.pinned ? 'Unpin' : 'Pin'}
						</PnlButton>
						<PnlButton kind="danger" disabled={busy} onClick={onForget}>
							Forget
						</PnlButton>
					</>
				) : (
					<>
						<PnlButton
							kind="primary"
							disabled={busy || !correction.trim()}
							onClick={() => onCorrect(correction)}
						>
							Save
						</PnlButton>
						<PnlButton kind="quiet" onClick={() => onCorrection(null)}>
							Cancel
						</PnlButton>
					</>
				)}
			</div>
		</article>
	);
}
