/** What Pianola remembers: look it up, see where it came from, correct it. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { stripMarkdown } from '../../../shared/markdown';
import type {
	ContextualMemory,
	MemoryPacket,
	MemoryRecallIntent,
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

type RecallMode = MemoryRecallIntent['mode'] | 'infer';

const STATUS: Record<ContextualMemory['status'], string> = {
	current: '',
	proposed: 'Proposed, not settled',
	contested: 'Contested',
	superseded: 'No longer true',
};

const SUPPORT: Record<ContextualMemory['support'], string> = {
	explicit: 'You said it',
	observed: 'Seen in your chats',
	inferred: 'Worked out from your chats',
	unverified: 'Not verified',
};

const projectName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function MemoryBank({
	theme,
	sources,
	hostedReview,
	request,
}: {
	theme: Theme;
	sources: MemorySource[];
	/** The configured reviewer sends the question off this device. */
	hostedReview: boolean;
	request: <T>(payload: MemoryRequest) => Promise<T>;
}) {
	const [query, setQuery] = useState('');
	const [project, setProject] = useState('');
	const [mode, setMode] = useState<RecallMode>('current');
	const [asOf, setAsOf] = useState('');
	const [review, setReview] = useState(false);
	const [rerank, setRerank] = useState(false);
	const [memories, setMemories] = useState<ContextualMemory[] | null>(null);
	const [assessment, setAssessment] = useState<MemoryPacket['assessment'] | null>(null);
	const [selected, setSelected] = useState<ContextualMemory | null>(null);
	/** Text being corrected; null while just reading. */
	const [correction, setCorrection] = useState<string | null>(null);
	const [note, setNote] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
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
		const projectPath = project || undefined;
		if (!query.trim()) {
			setAssessment(null);
			setMemories(
				await request<ContextualMemory[]>({
					action: 'list',
					projectPath,
					includeHistory: mode === 'history',
				})
			);
			return;
		}
		const packet = await request<MemoryPacket>({
			action: 'recall',
			query: {
				query,
				projectPath,
				limit: 30,
				qualify: review,
				rerank,
				intent: mode === 'infer' ? undefined : mode === 'as-of' ? { mode, at: asOf } : { mode },
			},
		});
		setAssessment(packet.assessment);
		setMemories(packet.memories);
	}, [asOf, mode, project, query, request, rerank, review]);

	// Browsing follows the project and history choices; a search runs on submit,
	// because it can call a model.
	const loadRef = useRef(load);
	loadRef.current = load;
	useEffect(() => {
		void run(() => loadRef.current());
	}, [project, mode === 'history', query === '']);

	const open = (memory: ContextualMemory | null): void => {
		setSelected(memory);
		setCorrection(null);
	};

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
				className="pnl-reply !mt-0"
				onSubmit={(event) => {
					event.preventDefault();
					const text = note.trim();
					if (text && !busy)
						void run(async () => {
							await request({ action: 'remember', text, projectPath: project || undefined });
							setNote('');
							await load();
						});
				}}
			>
				<input
					className="pnl-field"
					value={note}
					aria-label="Something to remember"
					placeholder="Tell Pianola something to remember"
					onChange={(event) => setNote(event.target.value)}
				/>
				<PnlButton type="submit" disabled={busy || !note.trim()}>
					Remember
				</PnlButton>
			</form>

			<Section
				title="What it remembers"
				action={
					<PnlButton kind="quiet" disabled={busy} onClick={() => void exportBank()}>
						Export
					</PnlButton>
				}
			>
				<form
					className="pnl-toolbar !mb-1"
					onSubmit={(event) => {
						event.preventDefault();
						if (query.trim() && !busy) void run(load);
					}}
				>
					<div className="min-w-0 flex-1 basis-72">
						<FilterInput
							theme={theme}
							value={query}
							onChange={setQuery}
							placeholder="Ask about a preference or a past decision"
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
							{projects.map((path) => (
								<option key={path} value={path}>
									{projectName(path)}
								</option>
							))}
						</select>
					)}
					<PnlButton type="submit" disabled={busy || !query.trim()}>
						Search
					</PnlButton>
				</form>
				<details className="pnl-more mb-3">
					<summary>Search options</summary>
					<div className="pnl-two mt-2">
						<div>
							<label>
								<span className="pnl-label">Look at</span>
								<select
									className="pnl-field"
									value={mode}
									onChange={(event) => setMode(event.target.value as RecallMode)}
								>
									<option value="current">What is true now</option>
									<option value="history">Everything, past and present</option>
									<option value="as-of">What was true on a date</option>
									<option value="previous">What used to be true</option>
									<option value="proposed">Open proposals</option>
									<option value="contested">Contested facts</option>
									<option value="infer" disabled={!review}>
										Let the model decide
									</option>
								</select>
							</label>
							{mode === 'as-of' && (
								<input
									type="date"
									className="pnl-field mt-2"
									aria-label="Date"
									value={asOf}
									onChange={(event) => setAsOf(event.target.value)}
								/>
							)}
						</div>
						<div>
							<label className="pnl-check">
								<input
									type="checkbox"
									checked={review}
									onChange={(event) => {
										setReview(event.target.checked);
										if (!event.target.checked && mode === 'infer') setMode('current');
									}}
								/>
								<span>
									Have a model check the results
									<span className="block pnl-meta">
										{hostedReview
											? 'Slower. Sends your question and the results to the hosted API.'
											: 'Slower. Stays on this device.'}
									</span>
								</span>
							</label>
							<label className="pnl-check">
								<input
									type="checkbox"
									checked={rerank}
									onChange={(event) => setRerank(event.target.checked)}
								/>
								<span>
									Sort results with the hosted API
									<span className="block pnl-meta">Sends your question and the results to it.</span>
								</span>
							</label>
						</div>
					</div>
				</details>

				{assessment?.mode === 'model-reviewed' && (
					<p className="pnl-soft mb-2" role="status">
						{assessment.answerability === 'abstained'
							? 'The model found nothing here that answers your question.'
							: 'The model picked these. It can be wrong.'}
					</p>
				)}
				{memories === null ? (
					<p className="pnl-soft">{error ? 'Nothing could be read.' : 'Loading'}</p>
				) : memories.length === 0 ? (
					<p className="pnl-soft">
						{query.trim()
							? 'Nothing matches.'
							: 'Nothing yet. Facts appear here as your history is read.'}
					</p>
				) : (
					<ul className="pnl-rows">
						{memories.map((memory) => {
							const active = selected?.id === memory.id;
							return (
								<li key={memory.id}>
									<button
										type="button"
										className="pnl-agent card-button !grid-cols-[minmax(0,1fr)_auto]"
										aria-expanded={active}
										onClick={() => open(active ? null : memory)}
									>
										<span className="min-w-0 break-words">{stripMarkdown(memory.text)}</span>
										<span className="pnl-meta">
											{[memory.pinned ? 'Pinned' : '', STATUS[memory.status]]
												.filter(Boolean)
												.join(', ')}
										</span>
									</button>
									{active && selected && (
										<MemoryDetail
											memory={selected}
											sources={sources}
											correction={correction}
											busy={busy}
											onCorrection={setCorrection}
											onCorrect={(text) =>
												void run(async () => {
													open(
														await request<ContextualMemory>({
															action: 'correct',
															id: selected.id,
															text,
															projectPath: project || undefined,
														})
													);
													await load();
												})
											}
											onPin={() =>
												void run(async () => {
													setSelected(
														await request<ContextualMemory>({
															action: 'pin',
															id: selected.id,
															pinned: !selected.pinned,
														})
													);
													await load();
												})
											}
											onForget={() =>
												openConfirmModal(
													'Forget this for good? Pianola will not learn it again from the same chats. Your chats are not deleted.',
													() =>
														void run(async () => {
															await request({ action: 'forget', id: selected.id });
															open(null);
															await load();
														})
												)
											}
										/>
									)}
								</li>
							);
						})}
					</ul>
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
		<div className="pnl-card mb-3">
			{memory.rationale && memory.support !== 'explicit' && <p>{memory.rationale}</p>}
			{memory.alternatives.length > 0 && (
				<p className="pnl-soft">Turned down: {memory.alternatives.join('; ')}</p>
			)}
			<p className="pnl-meta">
				{SUPPORT[memory.support]}
				{memory.validFrom && `, true since ${memory.validFrom.slice(0, 10)}`}
				{memory.validTo && ` until ${memory.validTo.slice(0, 10)}`}
			</p>
			{memory.evidence.length > 0 && (
				<details className="pnl-more mt-2">
					<summary>Where it comes from ({memory.evidence.length})</summary>
					<ul className="pnl-rows">
						{memory.evidence.map((entry) => {
							const source = sources.find((candidate) => candidate.id === entry.sourceId);
							return (
								<li key={entry.id} className="py-2">
									<div className="pnl-quote">{entry.text}</div>
									<div className="flex flex-wrap items-center gap-x-3">
										<span className="pnl-meta">
											{entry.role === 'user' ? 'You' : 'The agent'}
											{entry.timestamp && `, ${formatRelativeTime(entry.timestamp)}`}
										</span>
										{source && !isWebDesktop() && (
											<PnlButton
												kind="quiet"
												onClick={() => void window.maestro.shell.showItemInFolder(source.filePath)}
											>
												Show the original file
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
					aria-label="Corrected fact"
					value={correction}
					onChange={(event) => onCorrection(event.target.value)}
				/>
			)}
			<div className="pnl-actions mt-3">
				{correction === null ? (
					<>
						<PnlButton disabled={busy} onClick={() => onCorrection(memory.text)}>
							Correct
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
							Save correction
						</PnlButton>
						<PnlButton kind="quiet" onClick={() => onCorrection(null)}>
							Cancel
						</PnlButton>
					</>
				)}
			</div>
		</div>
	);
}
