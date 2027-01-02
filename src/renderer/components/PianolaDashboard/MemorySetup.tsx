/**
 * Turn memory on in three decisions: whose history, who reads it, start.
 * Everything a first run does not need lives in `MemoryAdvanced`.
 */

import { truncatePath } from '../../../shared/formatters';
import type {
	MemoryConfig,
	MemoryRoot,
	MemorySource,
	MemoryState,
} from '../../../shared/pianola/memory';
import {
	MEMORY_PROVIDER_PRESETS,
	memoryProviderId,
	memoryProviderPreset,
	withMemoryProvider,
	type MemoryProviderId,
} from '../../../shared/pianola/memory-providers';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { PnlButton } from './controls';
import { MemoryAdvanced, historyProviderName } from './MemoryAdvanced';
import { excerptRecipient, historyContents } from './memoryText';
import { Checkbox } from '../ui/Checkbox';

type Reader = 'device' | 'cli' | 'api';

const readerOf = (mode: MemoryConfig['mode']): Reader =>
	mode === 'local' ? 'device' : mode === 'cli' ? 'cli' : 'api';

/** The first thing still missing before learning may start, or null when ready. */
function missingStep(
	config: MemoryConfig,
	cliReady: boolean,
	credentialNames: readonly string[] | null
): string | null {
	if (!config.roots.some((root) => root.enabled && root.userId === config.userId))
		return 'Tick at least one history that is yours.';
	if (config.mode === 'cli' && !cliReady) return 'Choose a CLI that is installed.';
	if (credentialNames) return `Set ${credentialNames.join(' or ')} in Maestro's environment first.`;
	if (config.mode !== 'local' && !config.hostedConsent)
		return 'Allow excerpts to leave this device, or read them on this device.';
	return null;
}

const lastFolder = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
/** A whole project path packed into one folder name, the way CLIs file their chats. */
const isPackedPath = (name: string): boolean => /^-|--/.test(name);
/** Folder names every install of a CLI shares, which tell two histories apart no better than its own name. */
const PLAIN_FOLDER = /^(?:\..*|projects|sessions|history|storage|agent|brain|data)$/i;

/**
 * A title for each history: its project, so four of one CLI can be told apart. Packed
 * names share the way to the projects folder, and that part is dropped.
 */
export function historyTitles(
	roots: readonly MemoryRoot[],
	projectsOf: (root: MemoryRoot) => readonly string[]
): string[] {
	const packed = roots.map((root) => lastFolder(root.path)).filter(isPackedPath);
	let shared = packed[0] ?? '';
	for (const name of packed) while (!name.startsWith(shared)) shared = shared.slice(0, -1);
	shared = packed.length > 1 ? shared.slice(0, shared.lastIndexOf('-') + 1) : '';
	return roots.map((root) => {
		const projects = [...new Set(projectsOf(root))];
		if (projects.length === 1) return lastFolder(projects[0]);
		const name = lastFolder(root.path);
		if (isPackedPath(name))
			return name.slice(shared.length) || name.split('-').filter(Boolean).slice(-2).join('-');
		return PLAIN_FOLDER.test(name) ? historyProviderName(root.provider) : name;
	});
}

function HistoryRow({
	theme,
	title,
	contents,
	root,
	mine,
	onChange,
}: {
	theme: Theme;
	/** The project, or the CLI when it holds everything. */
	title: string;
	/** What was found in it; empty before the first read. */
	contents: string;
	root: MemoryRoot;
	mine: boolean;
	onChange: (update: Partial<MemoryRoot>, mine: boolean) => void;
}) {
	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1">
			<label className="pnl-check min-w-0 flex-1 basis-60">
				<Checkbox
					theme={theme}
					checked={mine}
					onChange={(on) =>
						onChange(
							{
								enabled: on,
								authorship: on ? 'human' : 'unknown',
							},
							on
						)
					}
				/>
				<span className="min-w-0">
					<span className="block">{title}</span>
					{(() => {
						const meta = [
							title === historyProviderName(root.provider)
								? ''
								: historyProviderName(root.provider),
							contents,
						]
							.filter(Boolean)
							.join(', ');
						return meta ? <span className="block pnl-meta">{meta}</span> : null;
					})()}
					<span className="block pnl-meta pnl-truncate" title={root.path}>
						{truncatePath(root.path, 46)}
					</span>
				</span>
			</label>
			{mine && (
				<select
					className="pnl-field !w-auto"
					aria-label={`Who wrote the prompts in ${title}`}
					value={root.authorship}
					onChange={(event) =>
						onChange({ authorship: event.target.value as MemoryRoot['authorship'] }, true)
					}
				>
					<option value="human">I wrote the prompts</option>
					<option value="unknown">Me and automation, mixed</option>
					<option value="automated">Only automation</option>
				</select>
			)}
		</li>
	);
}

export function MemorySetup({
	theme,
	state,
	sources,
	config,
	busy,
	onChange,
	onStart,
	onSave,
	onTurnOff,
	onClose,
}: {
	theme: Theme;
	state: MemoryState;
	sources: readonly MemorySource[];
	config: MemoryConfig;
	busy: boolean;
	onChange: (config: MemoryConfig) => void;
	onStart: () => void;
	onSave: () => void;
	onTurnOff: () => void;
	/** Back to the bank; absent while memory is off. */
	onClose?: () => void;
}) {
	const cliProviders = state.cliProviders ?? [];
	const pianolaProvider = useSessionStore(
		(store) => store.sessions.find((session) => session.isPianola)?.toolType
	);
	const matchingPianolaCli = cliProviders.find((cli) => cli.id === pianolaProvider);
	const preset = memoryProviderPreset(memoryProviderId(config));
	const reader = readerOf(config.mode);
	const cliReady = cliProviders.some((cli) => cli.id === config.cliProvider);
	const hasCredential = preset.credentialEnv.some((name) => state.apiCredentials?.[name]);
	const keyMissing = reader === 'api' && !!state.apiCredentials && !hasCredential;
	const readerReady = reader === 'cli' ? cliReady : !keyMissing;
	const missing = missingStep(config, cliReady, keyMissing ? preset.credentialEnv : null);

	const choose = (id: MemoryProviderId): void =>
		onChange(withMemoryProvider(config, id, cliProviders));
	const updateRoot = (index: number, update: Partial<MemoryRoot>, mine: boolean): void =>
		onChange({
			...config,
			roots: config.roots.map((root, at) =>
				at === index ? { ...root, ...update, userId: mine ? config.userId : null } : root
			),
		});

	const existing = new Set(state.existingRoots);
	const rows = config.roots.map((root, index) => ({
		root,
		index,
		mine: root.enabled && root.userId === config.userId,
	}));
	const found = rows.filter(({ root, mine }) => mine || existing.has(root.path));
	const missingRoots = rows.filter((row) => !found.includes(row));
	const titles = historyTitles(config.roots, (root) =>
		sources.filter((source) => source.root === root.path).map((source) => source.projectPath)
	);
	const renderRow = ({ root, index, mine }: (typeof rows)[number]) => (
		<HistoryRow
			theme={theme}
			key={root.provider + root.path}
			title={titles[index]}
			contents={
				config.enabled && mine
					? historyContents(sources.filter((source) => source.root === root.path))
					: ''
			}
			root={root}
			mine={mine}
			onChange={(update, isMine) => updateRoot(index, update, isMine)}
		/>
	);

	const selectedCount = found.filter((row) => row.mine).length;
	const allFoundSelected = found.length > 0 && selectedCount === found.length;

	return (
		<form
			className="pnl-form pnl-memory-setup"
			onSubmit={(event) => {
				event.preventDefault();
				if (!missing && !busy) onStart();
			}}
		>
			<div className="pnl-card pnl-memory-card">
				<div className="mb-4 pb-3 border-b border-[var(--pnl-line)]">
					<h3>Pianola Memory</h3>
					<p className="pnl-meta mt-1">
						Distills your coding preferences and past decisions locally in one fast pass per chat,
						skipping raw tool dumps and low-signal threads.
						{state.progress.memories > 0 && ` ${state.progress.memories} facts already stored.`}
					</p>
				</div>

				<div className="pnl-memory-setup-grid">
					<section aria-labelledby="pnl-memory-history">
						<div className="flex flex-wrap items-center justify-between gap-2 mb-2">
							<span id="pnl-memory-history" className="pnl-label !mb-0">
								Chat sources
							</span>
							{found.length > 1 && (
								<PnlButton
									kind="quiet"
									disabled={busy}
									onClick={() => {
										const targetSet = new Set(found.map((row) => row.index));
										const nextOn = !allFoundSelected;
										onChange({
											...config,
											roots: config.roots.map((root, idx) =>
												targetSet.has(idx)
													? {
															...root,
															enabled: nextOn,
															authorship: nextOn
																? root.enabled
																	? root.authorship
																	: 'human'
																: 'unknown',
															userId: nextOn ? config.userId : null,
														}
													: root
											),
										});
									}}
								>
									{allFoundSelected ? 'Clear all' : `Select all found (${found.length})`}
								</PnlButton>
							)}
						</div>
						{found.length > 0 ? (
							<div className="pnl-source-chips" role="group" aria-label="Detected chat sources">
								{found.map(({ root, index, mine }) => (
									<button
										key={root.provider + root.path}
										type="button"
										className="pnl-source-chip"
										aria-pressed={mine}
										disabled={busy}
										title={root.path}
										onClick={() =>
											updateRoot(
												index,
												{ enabled: !mine, authorship: !mine ? 'human' : 'unknown' },
												!mine
											)
										}
									>
										<span className="pnl-source-check" aria-hidden="true">
											{mine ? '✓' : '+'}
										</span>
										<span>{titles[index]}</span>
									</button>
								))}
							</div>
						) : (
							<p className="pnl-meta">No local chat history detected on this device.</p>
						)}
						<p className="pnl-meta mt-3">
							Only human preferences, corrections, and architecture decisions are distilled. Raw
							tool logs and code blocks are stripped before any model call.
						</p>
					</section>

					<section aria-labelledby="pnl-memory-reader">
						<div className="flex flex-wrap items-center justify-between gap-2 mb-2">
							<span id="pnl-memory-reader" className="pnl-label !mb-0">
								Fact extractor
							</span>
							{matchingPianolaCli &&
								!(reader === 'cli' && config.cliProvider === matchingPianolaCli.id) && (
									<PnlButton
										kind="quiet"
										disabled={busy}
										onClick={() => choose(matchingPianolaCli.id)}
									>
										Match Pianola's brain ({matchingPianolaCli.name})
									</PnlButton>
								)}
						</div>

						<div className="flex flex-wrap items-center gap-2">
							<div className="pnl-mode-switch" role="group" aria-label="Fact extractor mode">
								<button
									type="button"
									className="pnl-mode-btn"
									aria-pressed={reader === 'device'}
									disabled={busy}
									onClick={() => {
										if (reader !== 'device') choose('local');
									}}
								>
									Local (Ollama)
								</button>
								<button
									type="button"
									className="pnl-mode-btn"
									aria-pressed={reader === 'cli'}
									disabled={busy || cliProviders.length === 0}
									onClick={() => {
										if (reader !== 'cli' && cliProviders.length > 0) choose(cliProviders[0].id);
									}}
								>
									Signed-in CLI
								</button>
								<button
									type="button"
									className="pnl-mode-btn"
									aria-pressed={reader === 'api'}
									disabled={busy}
									onClick={() => {
										if (reader !== 'api') choose('openai');
									}}
								>
									API key
								</button>
							</div>

							{reader === 'cli' && (
								<select
									className="pnl-field pnl-pick"
									aria-label="CLI that reads your history"
									value={cliReady ? config.cliProvider : ''}
									onChange={(event) => choose(event.target.value as MemoryProviderId)}
								>
									{!cliReady && <option value="">{preset.label} (not found)</option>}
									{cliProviders.map((cli) => (
										<option key={cli.id} value={cli.id}>
											{cli.name}
										</option>
									))}
								</select>
							)}

							{reader === 'api' && (
								<select
									className="pnl-field pnl-pick"
									aria-label="API that reads your history"
									value={preset.id}
									onChange={(event) => choose(event.target.value as MemoryProviderId)}
								>
									{MEMORY_PROVIDER_PRESETS.filter((entry) => entry.credentialEnv.length > 0).map(
										(entry) => (
											<option key={entry.id} value={entry.id}>
												{entry.label}
											</option>
										)
									)}
								</select>
							)}
						</div>

						<p className="pnl-meta mt-2">
							{reader === 'device'
								? 'Extracts facts on this device with Ollama. Nothing leaves your machine.'
								: reader === 'cli'
									? cliReady
										? `Uses your signed-in ${preset.label}. Extracted facts are stored locally.`
										: `${preset.label} not found on this device.`
									: keyMissing
										? `Set ${preset.credentialEnv.join(' or ')} in Maestro's environment to use ${preset.label}.`
										: `Uses your ${preset.label} API key. Extracted facts are stored locally.`}
						</p>

						{reader === 'api' && (
							<label className="block mt-2 max-w-xs">
								<span className="pnl-meta">Spend cap (USD)</span>
								<input
									type="number"
									min="0"
									step="1"
									className="pnl-field mt-1"
									value={config.dollarBudget}
									onChange={(event) =>
										onChange({ ...config, dollarBudget: Number(event.target.value) })
									}
								/>
							</label>
						)}

						{reader !== 'device' && readerReady && (
							<label className="pnl-check mt-2">
								<Checkbox
									theme={theme}
									checked={config.hostedConsent}
									onChange={(on) => onChange({ ...config, hostedConsent: on })}
								/>
								<span className="pnl-meta">
									Allow sending filtered chat excerpts to {excerptRecipient(config)} for fact
									extraction
								</span>
							</label>
						)}
					</section>
				</div>

				<div className="pnl-actions mt-4 pt-3 border-t border-[var(--pnl-line)]">
					<PnlButton type="submit" kind="primary" disabled={busy || !!missing}>
						{busy ? 'Working' : config.enabled ? 'Save and learn' : 'Start learning'}
					</PnlButton>
					{onClose && (
						<>
							<PnlButton disabled={busy} onClick={onSave}>
								Save only
							</PnlButton>
							<PnlButton kind="quiet" onClick={onClose}>
								Back
							</PnlButton>
							<PnlButton kind="danger" className="ml-auto" disabled={busy} onClick={onTurnOff}>
								Turn memory off
							</PnlButton>
						</>
					)}
					{missing && (
						<span className="pnl-meta" role="status">
							{missing}
						</span>
					)}
				</div>
			</div>

			<details className="pnl-more">
				<summary>Source paths, authorship & advanced</summary>
				<div className="pnl-form mt-3">
					{found.length > 0 && (
						<div>
							<span className="pnl-label">Per-source paths & authorship</span>
							<ul className="pnl-rows">{found.map(renderRow)}</ul>
						</div>
					)}
					{missingRoots.length > 0 && (
						<details className="pnl-more">
							<summary>Other places Pianola can read ({missingRoots.length})</summary>
							<ul className="pnl-rows">{missingRoots.map(renderRow)}</ul>
						</details>
					)}
					<MemoryAdvanced theme={theme} config={config} onChange={onChange} />
				</div>
			</details>
		</form>
	);
}
