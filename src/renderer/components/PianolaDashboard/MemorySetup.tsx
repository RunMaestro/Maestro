/**
 * Turn memory on in three decisions: whose history, who reads it, start.
 * Everything a first run does not need lives in `MemoryAdvanced`.
 */

import type { ReactNode } from 'react';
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
					<span className="block pnl-meta">
						{[
							title === historyProviderName(root.provider)
								? ''
								: historyProviderName(root.provider),
							contents,
						]
							.filter(Boolean)
							.join(', ')}
					</span>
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

function ReaderChoice({
	value,
	current,
	title,
	detail,
	disabled,
	onSelect,
	children,
}: {
	value: Reader;
	current: Reader;
	title: string;
	detail: string;
	disabled?: boolean;
	onSelect: () => void;
	children?: ReactNode;
}) {
	return (
		<div>
			<label className="pnl-check">
				<input
					type="radio"
					name="pianola-memory-reader"
					checked={current === value}
					disabled={disabled}
					onChange={onSelect}
				/>
				<span>
					{title}
					<span className="block pnl-meta">{detail}</span>
				</span>
			</label>
			{current === value && children && <div className="ml-7 mb-2 max-w-sm">{children}</div>}
		</div>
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

	return (
		<form
			className="pnl-form max-w-2xl"
			onSubmit={(event) => {
				event.preventDefault();
				if (!missing && !busy) onStart();
			}}
		>
			<section aria-labelledby="pnl-memory-history">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 id="pnl-memory-history">1. Which history is yours?</h3>
					{found.length > 1 && found.some((row) => !row.mine) && (
						<PnlButton
							kind="quiet"
							disabled={busy}
							onClick={() => {
								const toSelect = new Set(found.filter((row) => !row.mine).map((row) => row.index));
								onChange({
									...config,
									roots: config.roots.map((root, idx) =>
										toSelect.has(idx)
											? { ...root, enabled: true, authorship: 'human', userId: config.userId }
											: root
									),
								});
							}}
						>
							Select all found ({found.length})
						</PnlButton>
					)}
				</div>
				<p className="pnl-soft">
					Tick only accounts you use yourself. Shared or automated history teaches Pianola somebody
					else's habits.
				</p>
				{found.length > 0 ? (
					<ul className="pnl-rows mt-2">{found.map(renderRow)}</ul>
				) : (
					<p className="mt-2">No chat history was found in the usual places on this device.</p>
				)}
				{missingRoots.length > 0 && (
					<details className="pnl-more mt-1">
						<summary>Other places Pianola can read ({missingRoots.length})</summary>
						<ul className="pnl-rows">{missingRoots.map(renderRow)}</ul>
					</details>
				)}
			</section>

			<section aria-labelledby="pnl-memory-reader">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 id="pnl-memory-reader">2. Who reads it?</h3>
					{matchingPianolaCli &&
						!(reader === 'cli' && config.cliProvider === matchingPianolaCli.id) && (
							<PnlButton kind="quiet" disabled={busy} onClick={() => choose(matchingPianolaCli.id)}>
								Match Pianola's brain ({matchingPianolaCli.name})
							</PnlButton>
						)}
				</div>
				<p className="pnl-soft">
					A model turns your chats into short facts. The facts stay on this device either way.
				</p>
				<div className="mt-1">
					<ReaderChoice
						value="device"
						current={reader}
						title="A model on this device"
						detail="Nothing leaves this device. Needs Ollama running."
						onSelect={() => choose('local')}
					/>
					<ReaderChoice
						value="cli"
						current={reader}
						title="A CLI you are signed in to"
						detail={
							reader === 'cli' && !cliReady
								? `${preset.label} was not found on this device${cliProviders.length > 0 ? '. Choose another one' : ', and no other one was'}.`
								: cliProviders.length > 0
									? 'Uses your existing account. Excerpts of your chats are sent to it.'
									: 'None was found on this device.'
						}
						disabled={cliProviders.length === 0}
						onSelect={() => choose(cliProviders[0].id)}
					>
						<select
							className="pnl-field"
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
					</ReaderChoice>
					<ReaderChoice
						value="api"
						current={reader}
						title="An API key"
						detail={
							keyMissing
								? `No key for ${preset.label} was found. Set ${preset.credentialEnv.join(' or ')} first.`
								: 'Pay per use. Excerpts of your chats are sent to the provider.'
						}
						onSelect={() => choose('openai')}
					>
						<select
							className="pnl-field"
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
						<label className="block mt-2">
							<span className="pnl-label">Stop after spending (USD)</span>
							<input
								type="number"
								min="0"
								step="1"
								className="pnl-field"
								value={config.dollarBudget}
								onChange={(event) =>
									onChange({ ...config, dollarBudget: Number(event.target.value) })
								}
							/>
						</label>
					</ReaderChoice>
				</div>
				{reader !== 'device' && !readerReady && (
					<p className="pnl-soft mt-2">
						{config.hostedConsent
							? 'Nothing is sent while it is missing. What you allowed for it earlier applies again once it is back.'
							: 'Nothing is sent. You are asked for permission once it can work.'}
					</p>
				)}
				{reader !== 'device' && readerReady && (
					<label className="pnl-check pnl-card mt-2">
						<Checkbox
							theme={theme}
							checked={config.hostedConsent}
							onChange={(on) => onChange({ ...config, hostedConsent: on })}
						/>
						<span>
							Allow excerpts of the ticked history to be sent to {excerptRecipient(config)}
							<span className="block pnl-meta">
								Known secrets are filtered out first, but filtering can miss some.
							</span>
						</span>
					</label>
				)}
			</section>

			<MemoryAdvanced theme={theme} config={config} onChange={onChange} />

			<div className="pnl-actions">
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
		</form>
	);
}
