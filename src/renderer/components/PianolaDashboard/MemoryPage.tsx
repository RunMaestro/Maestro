/** Memory: set it up once, then see what it knows and how far it has read. */

import { useCallback, useEffect, useState } from 'react';
import type {
	MemoryConfig,
	MemoryProgress,
	MemoryRequest,
	MemorySource,
	MemoryState,
} from '../../../shared/pianola/memory';
import { usePagination } from '../../hooks/ui/usePagination';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { Pager } from '../ui/Pager';
import { Dot, FailureNotice, PnlButton } from './controls';
import { MemoryBank } from './MemoryBank';
import { historyProviderName } from './MemoryAdvanced';
import { MemorySetup } from './MemorySetup';

const POLL_MS = 3000;
const SOURCES_PER_PAGE = 30;

const request = <T,>(payload: MemoryRequest): Promise<T> =>
	window.maestro.pianola.memory(payload) as Promise<T>;

/** One line on where reading stands. */
function progressLine(progress: MemoryProgress): string {
	const read = `${progress.completed} of ${progress.sources - progress.excluded} chats read`;
	const facts = `${progress.memories} ${progress.memories === 1 ? 'thing' : 'things'} remembered`;
	if (progress.sources === 0) return `No chats found yet, ${facts}.`;
	return `${read}, ${facts}.`;
}

function Reading({
	theme,
	progress,
	sources,
}: {
	theme: Theme;
	progress: MemoryProgress;
	sources: MemorySource[];
}) {
	const pager = usePagination(sources, SOURCES_PER_PAGE);
	const spent = progress.dollars > 0 ? `, $${progress.dollars.toFixed(2)} spent` : '';
	return (
		<details className="pnl-more mt-6">
			<summary>What has been read</summary>
			<div className="flex flex-wrap items-center justify-between gap-2 py-1">
				<span className="pnl-meta">
					{progress.pending} waiting, {progress.failed} failed, {progress.excluded} left out
					{spent}
				</span>
				{pager.isPaginated && (
					<Pager
						theme={theme}
						page={pager.page}
						totalPages={pager.totalPages}
						onPrev={pager.prevPage}
						onNext={pager.nextPage}
						canGoPrev={pager.canGoPrev}
						canGoNext={pager.canGoNext}
						ariaLabel="Chat pages"
					/>
				)}
			</div>
			<ul className="pnl-rows">
				{pager.pageItems.map((source) => (
					<li key={source.id} className="py-1.5" title={source.filePath}>
						<div className="flex items-baseline gap-2">
							<Dot
								tone={
									source.state === 'failed' ? 'bad' : source.state === 'complete' ? 'on' : 'off'
								}
							/>
							<span className="min-w-0 flex-1 pnl-truncate">{source.projectPath}</span>
							<span className="pnl-meta">{historyProviderName(source.provider)}</span>
						</div>
						{source.error && (
							<div className="pnl-meta break-words pl-5" style={{ color: 'var(--error)' }}>
								{source.error}
							</div>
						)}
					</li>
				))}
			</ul>
		</details>
	);
}

export function MemoryPage({ theme }: { theme: Theme }) {
	const [state, setState] = useState<MemoryState | null>(null);
	const [sources, setSources] = useState<MemorySource[]>([]);
	/** Edits not saved yet; null shows what is saved. */
	const [draft, setDraft] = useState<MemoryConfig | null>(null);
	const [settings, setSettings] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		const [next, inventory] = await Promise.all([
			request<MemoryState>({ action: 'status' }),
			request<MemorySource[]>({ action: 'sources' }),
		]);
		setState(next);
		setSources(inventory);
	}, []);

	useEffect(() => {
		let live = true;
		const load = (): Promise<void> =>
			refresh().catch((cause) => {
				if (live) setError(ipcErrorMessage(cause));
			});
		void load();
		const timer = setInterval(() => void load(), POLL_MS);
		return () => {
			live = false;
			clearInterval(timer);
		};
	}, [refresh]);

	const run = async (operation: () => Promise<unknown>): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			await operation();
			await refresh();
		} catch (cause) {
			setError(ipcErrorMessage(cause));
		} finally {
			setBusy(false);
		}
	};

	if (!state)
		return error ? (
			<FailureNotice
				what="Memory could not be opened"
				error={error}
				action={<PnlButton onClick={() => void run(async () => undefined)}>Try again</PnlButton>}
			/>
		) : (
			<p className="pnl-soft">Loading</p>
		);

	const { progress } = state;
	const config = draft ?? state.config;
	const configure = async (update: MemoryConfig): Promise<void> => {
		await request({ action: 'configure', config: update });
		setDraft(null);
	};
	const start = (): Promise<void> =>
		run(async () => {
			await configure({ ...config, enabled: true });
			await request({ action: 'discover' });
			await request({ action: 'start' });
			setSettings(false);
		});
	const on = state.config.enabled;

	if (!on || settings)
		return (
			<>
				{!on && (
					<p className="pnl-soft mb-5 max-w-2xl">
						Memory lets Pianola recall what you prefer and what you already decided. It reads chat
						history you choose and keeps short facts on this device. It is background for judging an
						ask, never permission to answer one.
						{progress.memories > 0 &&
							` The ${progress.memories} things it learned before are still there.`}
					</p>
				)}
				{error && (
					<div className="mb-4">
						<FailureNotice what="That did not work" error={error} />
					</div>
				)}
				<MemorySetup
					theme={theme}
					state={state}
					sources={sources}
					config={config}
					busy={busy}
					onChange={setDraft}
					onStart={() => void start()}
					onSave={() =>
						void run(async () => {
							await configure(config);
							setSettings(false);
						})
					}
					onTurnOff={() =>
						void run(async () => {
							await configure({ ...state.config, enabled: false });
							setSettings(false);
						})
					}
					onClose={
						on
							? () => {
									setDraft(null);
									setSettings(false);
								}
							: undefined
					}
				/>
			</>
		);

	const failure =
		progress.error ?? (progress.failed > 0 ? `${progress.failed} chats could not be read.` : null);
	return (
		<>
			<div className="pnl-toolbar !mb-5">
				<span className="flex min-w-0 flex-1 basis-56 items-center gap-2" role="status">
					<Dot tone={progress.paused ? 'off' : progress.running ? 'busy' : 'on'} />
					{progress.paused ? 'Paused. ' : progress.running ? 'Reading. ' : ''}
					{progressLine(progress)}
				</span>
				<div className="pnl-actions">
					{(progress.running || progress.paused) && (
						<PnlButton
							disabled={busy}
							onClick={() =>
								void run(() => request({ action: progress.paused ? 'resume' : 'pause' }))
							}
						>
							{progress.paused ? 'Resume' : 'Pause'}
						</PnlButton>
					)}
					<PnlButton disabled={busy} onClick={() => setSettings(true)}>
						Memory settings
					</PnlButton>
				</div>
			</div>
			{(error ?? failure) && (
				<div className="mb-4">
					<FailureNotice
						what={error ? 'That did not work' : 'Some history was not read'}
						error={error ?? failure!}
						action={
							!error && (
								<PnlButton
									disabled={busy}
									title="Reading them again may use tokens again"
									onClick={() => void run(() => request({ action: 'retry' }))}
								>
									Try again
								</PnlButton>
							)
						}
					/>
				</div>
			)}
			{/* A change of scope makes everything on screen stale, so the bank starts over. */}
			<MemoryBank
				key={JSON.stringify([state.config.roots, state.config.exclusions])}
				theme={theme}
				sources={sources}
				hostedReview={state.config.qualification?.provider === 'hosted'}
				request={request}
			/>
			{sources.length > 0 && <Reading theme={theme} progress={progress} sources={sources} />}
		</>
	);
}
