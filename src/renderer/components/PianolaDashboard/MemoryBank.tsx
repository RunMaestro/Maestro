/**
 * Pianola Memory Bank v2: instant SQL-backed browse + FTS5 search,
 * plain-English categories, consistent active/suggestions filtering,
 * quick "Tell Pianola" bar, and a 2-column split view (list + sticky inspector).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Pin } from 'lucide-react';
import { stripMarkdown } from '../../../shared/markdown';
import type {
	ContextualMemory,
	MemoryKind,
	MemoryListCategory,
	MemoryPacket,
	MemoryRequest,
	MemorySource,
	MemoryStatus,
} from '../../../shared/pianola/memory';
import { formatRelativeTime } from '../../../shared/formatters';
import { openConfirmModal } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../utils/runtimeContext';
import { FilterInput } from '../ui/FilterInput';
import { FailureNotice, PnlButton, Section } from './controls';
import { projectName } from './memoryText';

const PAGE_STEP = 60;
const MAX_LIST_LIMIT = 1000;

const KIND_LABEL: Record<MemoryKind, string> = {
	preference: 'Preference',
	decision: 'Decision',
	project: 'Project note',
	context: 'Context',
	commitment: 'Commitment',
	episode: 'Past event',
};

const STATUS: Record<ContextualMemory['status'], string> = {
	current: '',
	proposed: 'Suggestion',
	contested: 'Needs review',
	superseded: 'Outdated',
};

const SUPPORT: Record<ContextualMemory['support'], string> = {
	explicit: 'You told Pianola',
	observed: 'Learned from your chats',
	inferred: 'Inferred from your chats',
	unverified: 'Needs confirmation',
};

const day = (iso: string): string =>
	new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

function scopeAndDate({ projectPath, projectId, validFrom, validTo }: ContextualMemory): string {
	const scope = projectId === null ? 'All projects' : projectPath ? projectName(projectPath) : '';
	const time = validTo ? `until ${day(validTo)}` : validFrom ? `since ${day(validFrom)}` : '';
	return [scope, time].filter(Boolean).join(' · ');
}

function matchesCategory(memory: ContextualMemory, category: MemoryListCategory): boolean {
	if (category === 'all') return true;
	if (category === 'pinned') return memory.pinned;
	if (category === 'preference')
		return memory.kind === 'preference' || memory.kind === 'commitment';
	if (category === 'decision') return memory.kind === 'decision';
	return memory.kind === 'project' || memory.kind === 'context' || memory.kind === 'episode';
}

export function MemoryBank({
	theme,
	sources,
	activeCount,
	proposedCount = 0,
	bankRevision,
	onMutated,
	request,
}: {
	theme: Theme;
	sources: MemorySource[];
	activeCount?: number;
	proposedCount?: number;
	bankRevision?: string;
	onMutated?: () => void;
	request: <T>(payload: MemoryRequest) => Promise<T>;
}) {
	const [query, setQuery] = useState('');
	const [project, setProject] = useState('');
	const [category, setCategory] = useState<MemoryListCategory>('all');
	const [showProposed, setShowProposed] = useState(false);
	const [showHistory, setShowHistory] = useState(false);
	const [listLimit, setListLimit] = useState(PAGE_STEP);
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
				includeProposed: showProposed,
				category,
				limit: listLimit,
			});
			if (seq === loadSeqRef.current) setMemories(next);
			return;
		}
		// Match search states and category directly in SQL before LIMIT so all filters agree.
		const states: MemoryStatus[] = ['current', 'contested'];
		if (showProposed) states.push('proposed');
		if (showHistory) states.push('superseded');
		const packet = await request<MemoryPacket>({
			action: 'recall',
			query: {
				query,
				projectPath,
				allProjects: !projectPath,
				limit: 50,
				maxCharacters: 100_000,
				intent: { mode: 'history' },
				states,
				category,
			},
		});
		if (seq === loadSeqRef.current) setMemories(packet.memories);
	}, [category, listLimit, project, query, request, showHistory, showProposed]);

	// Instant sub-5ms FTS5 recall updates live as you type and refreshes when new memories arrive.
	const loadRef = useRef(load);
	loadRef.current = load;
	useEffect(() => {
		const delay = query.trim() ? 140 : 0;
		const timer = setTimeout(() => {
			void run(() => loadRef.current());
		}, delay);
		return () => clearTimeout(timer);
	}, [project, category, showHistory, showProposed, listLimit, query, bankRevision]);

	const filtered = useMemo(() => {
		const items = memories ?? [];
		if (!query.trim()) return items;
		return items.filter((m) => matchesCategory(m, category));
	}, [memories, category, query]);

	const canLoadMore =
		!query.trim() && (memories?.length ?? 0) >= listLimit && listLimit < MAX_LIST_LIMIT;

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

	const sectionHeading = query.trim()
		? `Matching memories (${filtered.length})`
		: category === 'all' && !project && !showProposed && !showHistory && activeCount !== undefined
			? `Saved memories (${activeCount.toLocaleString()})`
			: `Saved memories (${filtered.length.toLocaleString()}${canLoadMore ? '+' : ''})`;

	return (
		<>
			{error && <FailureNotice what="Could not update memory" error={error} />}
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
							setCategory('all');
							await loadRef.current();
							onMutated?.();
							if (created?.id) open(created);
						});
					}
				}}
			>
				<input
					className="pnl-field"
					value={note}
					aria-label="Tell Pianola something to remember"
					placeholder="Tell Pianola a preference, workflow rule, or project note..."
					onChange={(event) => setNote(event.target.value)}
				/>
				<PnlButton type="submit" kind="primary" disabled={busy || !note.trim()}>
					Remember
				</PnlButton>
			</form>

			<Section
				title={sectionHeading}
				action={
					<div className="pnl-actions">
						{proposedCount > 0 && (
							<PnlButton
								kind="quiet"
								aria-pressed={showProposed}
								title="Show unverified suggestions inferred from older chats"
								onClick={() => {
									setListLimit(PAGE_STEP);
									setShowProposed((v) => !v);
								}}
							>
								{showProposed
									? 'Hide suggestions'
									: `Include suggestions (${proposedCount.toLocaleString()})`}
							</PnlButton>
						)}
						<PnlButton
							kind="quiet"
							aria-pressed={showHistory}
							onClick={() => {
								setListLimit(PAGE_STEP);
								setShowHistory((v) => !v);
							}}
						>
							{showHistory ? 'Hide outdated' : 'Include outdated'}
						</PnlButton>
						<PnlButton kind="quiet" disabled={busy} onClick={() => void exportBank()}>
							Export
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
							placeholder="Search preferences, decisions, and project notes..."
							width="100%"
						/>
					</div>
					{projects.length > 0 && (
						<select
							className="pnl-field !w-auto max-w-full"
							aria-label="Filter by project"
							value={project}
							onChange={(event) => {
								setListLimit(PAGE_STEP);
								setProject(event.target.value);
							}}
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
							onClick={() => {
								setListLimit(PAGE_STEP);
								setCategory(id);
							}}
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
							<h3>{query.trim() ? 'No matching memories' : 'Nothing here yet'}</h3>
							<p>
								{query.trim()
									? 'Try different words, clear the category filter, or include suggestions.'
									: category === 'pinned'
										? 'Pin important rules so Pianola always keeps them top of mind.'
										: 'Memories appear here as Pianola learns from your chats, or add one above.'}
							</p>
						</div>
					</div>
				) : (
					<div className="pnl-memory-split">
						<div>
							<ul className="pnl-rows">
								{filtered.map((memory) => {
									const isSelected = activeSelected?.id === memory.id;
									return (
										<li key={memory.id} className="py-0.5">
											<button
												type="button"
												className="pnl-memory-item"
												aria-current={isSelected ? 'true' : undefined}
												onClick={() => open(memory)}
											>
												<span className="pnl-memory-item-text">{stripMarkdown(memory.text)}</span>
												<span className="pnl-memory-item-foot">
													<span className="pnl-pill pnl-pill-muted">
														{KIND_LABEL[memory.kind] ?? memory.kind}
													</span>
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
													<span className="pnl-meta">{scopeAndDate(memory)}</span>
												</span>
											</button>
										</li>
									);
								})}
							</ul>
							{canLoadMore && (
								<div className="mt-3">
									<PnlButton
										kind="quiet"
										disabled={busy}
										onClick={() => setListLimit((n) => Math.min(MAX_LIST_LIMIT, n + 100))}
									>
										Load more memories
									</PnlButton>
								</div>
							)}
						</div>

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
											await loadRef.current();
											onMutated?.();
										});
									}}
									onApprove={() =>
										void run(async () => {
											const promoted = await request<ContextualMemory>({
												action: 'approve',
												id: activeSelected.id,
											});
											open(promoted);
											await loadRef.current();
											onMutated?.();
										})
									}
									onPin={() =>
										void run(async () => {
											const updated = await request<ContextualMemory>({
												action: 'pin',
												id: activeSelected.id,
												pinned: !activeSelected.pinned,
											});
											setSelected(updated);
											await loadRef.current();
										})
									}
									onForget={() =>
										openConfirmModal(
											'Forget this memory? Pianola will stop using it and will not re-learn it from past chats. Your chats stay untouched.',
											() =>
												void run(async () => {
													await request({ action: 'forget', id: activeSelected.id });
													open(null);
													await loadRef.current();
													onMutated?.();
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
	onApprove,
	onPin,
	onForget,
}: {
	memory: ContextualMemory;
	sources: MemorySource[];
	correction: string | null;
	busy: boolean;
	onCorrection: (text: string | null) => void;
	onCorrect: (text: string) => void;
	onApprove: () => void;
	onPin: () => void;
	onForget: () => void;
}) {
	const needsConfirm = memory.status === 'proposed' || memory.status === 'contested';
	return (
		<article className="pnl-card">
			<div className="pnl-card-head">
				<span className="pnl-pill" data-tone={memory.pinned ? 'on' : undefined}>
					{KIND_LABEL[memory.kind] ?? memory.kind}
				</span>
				{STATUS[memory.status] && (
					<span className="pnl-pill" data-tone={memory.status === 'contested' ? 'warn' : undefined}>
						{STATUS[memory.status]}
					</span>
				)}
				<span className="pnl-meta">{SUPPORT[memory.support]}</span>
			</div>
			<div className="pnl-meta mb-2">{scopeAndDate(memory)}</div>

			<div className="pnl-well pnl-quote">{stripMarkdown(memory.text)}</div>

			{memory.rationale && memory.support !== 'explicit' && (
				<p className="pnl-soft text-sm mt-2">{memory.rationale}</p>
			)}

			{memory.evidence.length > 0 && (
				<details className="pnl-more mt-3">
					<summary>Where Pianola learned this ({memory.evidence.length})</summary>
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
												Show chat file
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
					aria-label="Edit this memory"
					value={correction}
					onChange={(event) => onCorrection(event.target.value)}
				/>
			)}

			<div className="pnl-card-foot">
				{correction === null ? (
					<>
						{needsConfirm && (
							<PnlButton kind="primary" disabled={busy} onClick={onApprove}>
								<Check className="w-3.5 h-3.5" aria-hidden="true" />
								Keep
							</PnlButton>
						)}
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
