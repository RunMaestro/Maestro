/**
 * LocalModelsServerSection - the Model server card in Models > Sources.
 *
 * The Maestro model server is llama.cpp's own `llama-server`, run and watched by
 * Maestro, serving the Library's text models to agent harnesses (Claude Code,
 * Codex, OpenCode) over HTTP. This card is its one control surface: the state,
 * the engine build with the accelerator it found, the address, Start and Stop,
 * who can reach it, the key, the loaded models, and the log.
 *
 * Opening it reads a report and nothing else. The engine downloads only from
 * Install, the server starts only from Start (or from a task assigned to it),
 * and the key is read from main only when Copy is pressed, so it never sits in
 * renderer state. Every control has a `maestro-cli models server` verb that
 * calls the same main-process function.
 */

import { useCallback, useEffect, useState } from 'react';
import { Copy, Download, FileText, Play, RefreshCw, Server, Square } from 'lucide-react';

import { formatSize } from '../../../../../shared/formatters';
import {
	MAX_MODEL_SERVER_MAX_MODELS,
	MODEL_SERVER_BIND_HOSTS,
	type ModelServerBind,
	type ModelServerEngineProgress,
	type ModelServerReport,
	type ModelServerState,
} from '../../../../../shared/local-models/model-server';
import { serverAcceleratorProblemMessage } from '../../../../../shared/local-models/server-accelerator';
import type { ServerBuildChoice } from '../../../../../shared/local-models/server-engine';
import { useModelServer, type ModelServerHookState } from '../../../../hooks/localModels';
import type { Theme } from '../../../../types';
import { safeClipboardWrite } from '../../../../utils/clipboard';
import { flashCopiedToClipboard } from '../../../../utils/flashCopiedToClipboard';
import { ToggleButtonGroup } from '../../../ToggleButtonGroup';
import { ToggleSwitch } from '../../../ui/ToggleSwitch';
import { CopyIconButton } from '../../../ui/CopyIconButton';
import { MiniBadge } from '../../../ui/MiniBadge';
import { ProgressBar } from '../../../ui/ProgressBar';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import { SectionCard } from '../DisplayTab/components/SectionCard';
import { CardButton } from './CardButton';
import { CardRowTitle, CardWarning } from './CardParts';
import { getModalActions } from '../../../../stores/modalStore';

const STATE_LABELS: Readonly<Record<ModelServerState, string>> = Object.freeze({
	stopped: 'Stopped',
	starting: 'Starting',
	running: 'Running',
	restarting: 'Restarting',
	stopping: 'Stopping',
	failed: 'Failed',
});

const PHASE_LABELS: Readonly<Record<ModelServerEngineProgress['phase'], string>> = Object.freeze({
	downloading: 'Downloading',
	verifying: 'Verifying',
	extracting: 'Installing',
	done: 'Installed',
});

/** Shown in place of the key: the key itself is only ever fetched by Copy. */
export const MODEL_SERVER_KEY_PLACEHOLDER = 'sk-maestro-••••••••••••';

/** Whether Start (rather than Stop) is the button to show. Pure, for the tests. */
export function modelServerCanStart(state: ModelServerState): boolean {
	return state === 'stopped' || state === 'failed';
}

/** The build the picker should select: the installed one, else `default`. */
export function initialBuildChoice(report: ModelServerReport | null): ServerBuildChoice {
	return report?.engine.choice ?? 'default';
}

/**
 * Open the server's log in the System Log Viewer, on its Model server pill.
 * The viewer replaces Settings while it is up, so Escape brings the user back
 * to this card.
 */
export function openServerLog(): void {
	getModalActions().openLogViewer({
		source: 'model-server',
		returnTo: { tab: 'models', subTab: 'sources', settingId: 'local-models-model-server' },
	});
}

function stateColor(theme: Theme, state: ModelServerState): string {
	if (state === 'running') return theme.colors.success;
	if (state === 'failed') return theme.colors.error;
	if (state === 'stopped') return theme.colors.textDim;
	return theme.colors.warning;
}

export interface LocalModelsServerCardProps {
	theme: Theme;
	/** The card's state. The section passes its own `useModelServer()`; tests pass a fake. */
	server: ModelServerHookState;
}

/** The card body: every row of the Model server card. */
export function LocalModelsServerCard({ theme, server }: LocalModelsServerCardProps) {
	const { report, progress, busy, error } = server;
	const [build, setBuild] = useState<ServerBuildChoice>(() => initialBuildChoice(report));
	const [confirmingRotate, setConfirmingRotate] = useState(false);

	// The installed build arrives with the first report, after the first render.
	const installedChoice = report?.engine.choice ?? null;
	useEffect(() => {
		if (installedChoice) setBuild(installedChoice);
	}, [installedChoice]);

	const { readKey } = server;
	const copyKey = useCallback(async () => {
		const key = await readKey();
		if (key && (await safeClipboardWrite(key))) flashCopiedToClipboard(undefined, 'Key copied');
	}, [readKey]);

	if (!report) {
		return (
			<SectionCard theme={theme}>
				<p className="text-xs opacity-70">{error ?? 'Reading the model server...'}</p>
			</SectionCard>
		);
	}

	const { status, engine, loaded } = report;
	const canStart = modelServerCanStart(status.state);
	const acting = busy !== null;
	const installing = progress !== null || busy === 'install';
	const selectedBuild = engine.builds.find((option) => option.choice === build);
	const acceleratorProblem = engine.accelerator
		? serverAcceleratorProblemMessage(engine.accelerator)
		: null;
	const cpuBuild = engine.builds.find((option) => option.choice === 'cpu');

	return (
		<SectionCard theme={theme} divided>
			{/* State, Start / Stop, log */}
			<div className="space-y-2" data-testid="model-server-status">
				<div className="flex items-center gap-2">
					<CardRowTitle theme={theme}>Maestro model server</CardRowTitle>
					<MiniBadge
						theme={theme}
						label={STATE_LABELS[status.state]}
						color={stateColor(theme, status.state)}
						testId="model-server-state"
					/>
				</div>
				<p className="text-xs opacity-70">
					Serves the text models in your Library over HTTP to agent harnesses such as Claude Code,
					Codex and OpenCode, or any tool that speaks the OpenAI or Anthropic API. It starts when
					you press Start or when an agent or task set to use it needs it, and it stops when Maestro
					quits.
				</p>
				{status.lastError && (
					<p className="text-xs select-text" style={{ color: theme.colors.error }}>
						{status.lastError}
					</p>
				)}
				{error && (
					<p className="text-xs select-text" style={{ color: theme.colors.error }}>
						{error}
					</p>
				)}
				<div className="flex items-center gap-2">
					{canStart ? (
						<CardButton
							theme={theme}
							icon={Play}
							label={busy === 'start' ? 'Starting...' : 'Start'}
							primary
							onClick={() => void server.start()}
							disabled={acting || !engine.installed}
							testId="model-server-start"
						/>
					) : (
						<CardButton
							theme={theme}
							icon={Square}
							label={busy === 'stop' ? 'Stopping...' : 'Stop'}
							onClick={() => void server.stop()}
							disabled={acting || status.state === 'stopping'}
							testId="model-server-stop"
						/>
					)}
					<CardButton
						theme={theme}
						icon={FileText}
						label="Open log"
						onClick={openServerLog}
						testId="model-server-open-log"
					/>
				</div>
			</div>

			{/* Engine and build */}
			<div className="space-y-2" data-testid="model-server-engine">
				<CardRowTitle theme={theme}>Hosting engine (llama-server)</CardRowTitle>
				<p className="text-xs opacity-70">
					This is a separate install from the in-app llama.cpp engine in Models &gt; Library &gt;
					Engines. Both use the same downloaded model files.
				</p>
				<p className="text-xs opacity-70">
					{engine.installed
						? `${engine.label} build of llama-server ${engine.release}, ${formatSize(engine.bytes)} on disk. Runs on: ${engine.accelerator?.label ?? 'not checked'}.`
						: engine.builds.length > 0
							? 'The hosting engine is not installed. Choose a build and install it to serve your models to agents.'
							: 'No llama-server build is published for this platform, so the model server cannot run here.'}
				</p>
				{engine.stale && (
					<CardWarning theme={theme}>
						This build is older than the one Maestro expects. Install it again to update it.
					</CardWarning>
				)}
				{acceleratorProblem && (
					<div className="space-y-2" data-testid="model-server-accelerator-problem">
						<CardWarning theme={theme}>{acceleratorProblem}</CardWarning>
						{engine.accelerator?.offerCpuBuild && cpuBuild && engine.choice !== 'cpu' && (
							<CardButton
								theme={theme}
								icon={Download}
								label={`Install the CPU build (${formatSize(cpuBuild.downloadBytes)})`}
								onClick={() => void server.installEngine('cpu')}
								disabled={acting || installing}
								testId="model-server-install-cpu"
							/>
						)}
					</div>
				)}
				{installing && progress ? (
					<div className="space-y-1" data-testid="model-server-install-progress">
						<p className="text-xs opacity-70">
							{PHASE_LABELS[progress.phase]} the {progress.choice} build
						</p>
						<ProgressBar
							theme={theme}
							value={progress.bytes}
							total={progress.totalBytes}
							label={`${PHASE_LABELS[progress.phase]} llama-server`}
						/>
					</div>
				) : (
					engine.builds.length > 0 && (
						<div className="flex items-center gap-2">
							<select
								aria-label="Engine build"
								value={build}
								onChange={(event) => setBuild(event.target.value as ServerBuildChoice)}
								className="flex-1 p-1.5 rounded border bg-transparent outline-none text-xs"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								data-testid="model-server-build"
							>
								{engine.builds.map((option) => (
									<option key={option.choice} value={option.choice}>
										{`${option.choice === 'default' ? `Default (${option.label})` : option.label}, ${formatSize(option.downloadBytes)}`}
									</option>
								))}
							</select>
							<CardButton
								theme={theme}
								icon={engine.installed ? RefreshCw : Download}
								label={engine.installed ? 'Install again' : 'Install hosting engine'}
								primary={!engine.installed || engine.stale}
								onClick={() => void server.installEngine(build)}
								disabled={acting || !selectedBuild}
								testId="model-server-install"
							/>
						</div>
					)
				)}
				{!installing && (build === 'cuda' || build === 'rocm') && (
					<p className="text-xs-plus opacity-55">
						The {build === 'cuda' ? 'CUDA' : 'ROCm'} build is large and needs a matching driver.
						Default works on any GPU.
					</p>
				)}
			</div>

			{/* Address */}
			<div className="space-y-1" data-testid="model-server-address">
				<CardRowTitle theme={theme}>Address</CardRowTitle>
				{status.baseUrl ? (
					<div className="flex items-center gap-1">
						<code className="text-xs select-text">{status.baseUrl}</code>
						<CopyIconButton
							value={status.baseUrl}
							theme={theme}
							title="Copy address"
							iconClassName="w-3.5 h-3.5"
							flash
						/>
					</div>
				) : (
					<p className="text-xs opacity-70">
						A port is chosen the first time the server starts, and kept.
					</p>
				)}
			</div>

			{/* Start with Maestro */}
			<div
				className="flex items-start justify-between gap-3"
				data-testid="model-server-start-on-launch"
			>
				<div className="min-w-0">
					<CardRowTitle theme={theme}>Start with Maestro</CardRowTitle>
					<p className="text-xs opacity-70 mt-0.5">
						{status.startOnLaunch
							? 'Starts when Maestro starts. Stop turns this off.'
							: 'Stays stopped when Maestro starts. Start turns this on.'}
					</p>
				</div>
				<ToggleSwitch
					theme={theme}
					checked={status.startOnLaunch}
					onChange={(next) => void server.setStartOnLaunch(next)}
					disabled={acting}
					size="sm"
					ariaLabel="Start with Maestro"
				/>
			</div>

			{/* Who can reach it */}
			<div className="space-y-2" data-testid="model-server-bind">
				<CardRowTitle theme={theme}>Who can reach it</CardRowTitle>
				<p className="text-xs opacity-70">
					{status.bind === 'network'
						? `Listening on every interface (${MODEL_SERVER_BIND_HOSTS.network}).`
						: `This computer only (${MODEL_SERVER_BIND_HOSTS.local}).`}{' '}
					Every request must send the key, in both modes.
				</p>
				{status.bind === 'network' && (
					<CardWarning theme={theme}>
						Other machines on your network can reach the server. Anyone with the key can use your
						models.
					</CardWarning>
				)}
				{/* The group takes its type size from its parent and fills its row, so a
				    two-word choice is held to the size of the card's other controls. */}
				<div className="max-w-sm text-xs">
					<ToggleButtonGroup<ModelServerBind>
						theme={theme}
						options={[
							{ value: 'local', label: 'Local only' },
							{ value: 'network', label: 'Network' },
						]}
						value={status.bind}
						onChange={(bind) => {
							if (bind !== status.bind) void server.setBind(bind);
						}}
						disabled={acting}
					/>
				</div>
			</div>

			{/* Models loaded at once */}
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<label htmlFor="model-server-max-models">
						<CardRowTitle theme={theme}>Models loaded at once</CardRowTitle>
					</label>
					<p className="text-xs opacity-70 mt-0.5">
						Loading one more unloads the least recently used. Each loaded model holds its weights in
						memory.
					</p>
				</div>
				<select
					id="model-server-max-models"
					value={status.maxModels}
					onChange={(event) => void server.setMaxModels(Number(event.target.value))}
					disabled={acting}
					className="w-16 flex-shrink-0 p-1.5 rounded border bg-transparent outline-none text-xs"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					data-testid="model-server-max-models"
				>
					{Array.from({ length: MAX_MODEL_SERVER_MAX_MODELS }, (_, index) => index + 1).map(
						(count) => (
							<option key={count} value={count}>
								{count}
							</option>
						)
					)}
				</select>
			</div>

			{/* API key */}
			<div className="space-y-2" data-testid="model-server-key">
				<CardRowTitle theme={theme}>API key</CardRowTitle>
				<p className="text-xs opacity-70">
					A harness sends it as <code>Authorization: Bearer</code> or <code>x-api-key</code>.{' '}
					{status.keyStorage === 'os'
						? 'Stored sealed by the system key store.'
						: status.keyStorage === null
							? 'Made the first time you copy it or start the server.'
							: ''}
				</p>
				{status.keyStorage === 'obscured' && (
					<CardWarning theme={theme}>
						This system has no key store, so the key is stored obscured, not encrypted.
					</CardWarning>
				)}
				{confirmingRotate && (
					<CardWarning theme={theme}>
						Rotating makes the current key stop working. Anything set up with it needs the new key.
					</CardWarning>
				)}
				<div className="flex items-center gap-2">
					<code className="text-xs opacity-70 flex-1">{MODEL_SERVER_KEY_PLACEHOLDER}</code>
					<CardButton
						theme={theme}
						icon={Copy}
						label="Copy"
						onClick={() => void copyKey()}
						testId="model-server-copy-key"
					/>
					{confirmingRotate ? (
						<>
							<CardButton
								theme={theme}
								label="Rotate"
								primary
								onClick={() => {
									setConfirmingRotate(false);
									void server.rotateKey();
								}}
								disabled={acting}
								testId="model-server-rotate-confirm"
							/>
							<CardButton theme={theme} label="Keep" onClick={() => setConfirmingRotate(false)} />
						</>
					) : (
						<CardButton
							theme={theme}
							icon={RefreshCw}
							label={busy === 'rotate' ? 'Rotating...' : 'Rotate'}
							onClick={() => setConfirmingRotate(true)}
							disabled={acting}
							testId="model-server-rotate"
						/>
					)}
				</div>
			</div>

			{/* Loaded models */}
			{status.state === 'running' && (
				<div className="space-y-1" data-testid="model-server-loaded">
					<CardRowTitle theme={theme}>Loaded</CardRowTitle>
					{loaded.length === 0 ? (
						<p className="text-xs opacity-70">
							No model is loaded. A model loads when a request names it
							{status.models.length > 0 ? ` (${status.models.join(', ')})` : ''}.
						</p>
					) : (
						loaded.map((model) => (
							<p key={model.id} className="text-xs">
								{model.displayName}{' '}
								<span className="opacity-70">
									about {formatSize(model.approxBytes)} of weights in memory
								</span>
							</p>
						))
					)}
				</div>
			)}
		</SectionCard>
	);
}

export interface LocalModelsServerSectionProps {
	theme: Theme;
}

/** The section: heading plus card, with its own `useModelServer()`. */
export function LocalModelsServerSection({ theme }: LocalModelsServerSectionProps) {
	const server = useModelServer();
	return (
		<div data-setting-id="local-models-model-server">
			<SettingsSectionHeading
				icon={Server}
				description="Shares your downloaded models with other apps, such as an agent harness. Maestro's own tasks do not need it."
			>
				Model server
			</SettingsSectionHeading>
			<LocalModelsServerCard theme={theme} server={server} />
		</div>
	);
}
