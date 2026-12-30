/** Which model reads finished turns, what that cost today, and what Pianola learned from it. */

import { useEffect, useRef, useState } from 'react';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { formatCost } from '../../../shared/formatters';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { MEMORY_CLI_PROVIDER_IDS, type MemoryCliProvider } from '../../../shared/pianola/memory';
import {
	DEFAULT_LOCAL_ENDPOINT,
	type PianolaReaderTestResult,
} from '../../../shared/pianola/reader-setting';
import { useSessionStore } from '../../stores/sessionStore';
import { Notice, PnlButton } from './controls';
import type { PianolaSupervisorState } from './usePianolaSupervisor';

/** What today's reading came to. Turns that needed no model are free and count as such. */
export function readingToday(
	decisions: readonly PianolaDecisionRecord[],
	now: number
): { turns: number; read: number; cost: number | null } {
	const midnight = new Date(now).setHours(0, 0, 0, 0);
	let turns = 0;
	let read = 0;
	let cost: number | null = null;
	for (const { drive, timestamp } of decisions) {
		if (!drive || drive.outcome === 'reading' || Date.parse(timestamp) < midnight) continue;
		turns += 1;
		if (drive.read) read += 1;
		if (drive.cost !== undefined) cost = (cost ?? 0) + drive.cost;
	}
	return { turns, read, cost };
}

export function ReaderProblem({ reader }: { reader: PianolaSupervisorState['reader'] }) {
	if (reader.name && !reader.problem) return null;
	return (
		<Notice tone="warning">
			{reader.name
				? `${reader.name} cannot be asked right now: ${reader.problem}.`
				: "Pianola's agent runs on a CLI that cannot read turns."}{' '}
			Finished turns wait until then: nothing is sent to them and nothing is called finished.
		</Notice>
	);
}

export function Reader({
	supervisor: { reader, setReader, testReader, canConfigure },
	decisions,
}: {
	supervisor: PianolaSupervisorState;
	decisions: readonly PianolaDecisionRecord[];
}) {
	const pianola = useSessionStore((state) => state.sessions.find((session) => session.isPianola));
	const { setting } = reader;
	const savedMode = setting.mode;
	const savedProvider = setting.mode === 'custom' ? setting.provider : MEMORY_CLI_PROVIDER_IDS[0];
	const savedModel = setting.mode === 'custom' || setting.mode === 'local' ? setting.model : '';
	const savedEndpoint = setting.mode === 'local' ? (setting.endpoint ?? '') : '';

	const [mode, setMode] = useState(savedMode);
	const [customProvider, setCustomProvider] = useState<MemoryCliProvider>(savedProvider);
	const [customModel, setCustomModel] = useState(setting.mode === 'custom' ? setting.model : '');
	const [localModel, setLocalModel] = useState(setting.mode === 'local' ? setting.model : '');
	const [localEndpoint, setLocalEndpoint] = useState(savedEndpoint);
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<PianolaReaderTestResult | null>(null);
	const testSeqRef = useRef(0);
	useEffect(
		() => () => {
			testSeqRef.current += 1;
		},
		[]
	);
	// Depend on primitive saved values rather than the polled `setting` object reference
	// so 4-second supervisor polls never wipe unsaved edits in progress.
	useEffect(() => {
		testSeqRef.current += 1;
		setMode(savedMode);
		setTesting(false);
		setTestResult(null);
		if (savedMode === 'custom') {
			setCustomProvider(savedProvider);
			setCustomModel(savedModel);
		} else if (savedMode === 'local') {
			setLocalModel(savedModel);
			setLocalEndpoint(savedEndpoint);
		}
	}, [savedMode, savedProvider, savedModel, savedEndpoint]);

	const { turns, read, cost } = readingToday(decisions, Date.now());
	const vendor = pianola ? getAgentDisplayName(pianola.toolType) : "Pianola's agent";
	const choose = (next: typeof mode): void => {
		setMode(next);
		if (next === 'tiered' || next === 'strong' || next === 'small') void setReader({ mode: next });
	};
	const runTest = async (): Promise<void> => {
		if (!testReader || testing) return;
		const seq = ++testSeqRef.current;
		setTesting(true);
		setTestResult(null);
		try {
			const result = await testReader();
			if (testSeqRef.current === seq) setTestResult(result);
		} finally {
			if (testSeqRef.current === seq) setTesting(false);
		}
	};
	return (
		<section className="pnl-card mt-3" aria-label="Turn reader">
			<div className="flex flex-wrap items-center justify-between gap-2 mb-2">
				<h3>Turn reader</h3>
				<span className="pnl-pill pnl-pill-muted">
					{reader.name ?? 'No reader active'}
					{' · '}
					{turns === 0
						? '0 turns today'
						: `${read}/${turns} turns today${
								cost === null ? '' : cost === 0 ? ' · $0' : ` · ~${formatCost(cost)}`
							}`}
				</span>
			</div>
			<ReaderProblem reader={reader} />
			<div className="pnl-actions flex-wrap">
				<select
					className="pnl-field pnl-pick"
					value={mode}
					disabled={!canConfigure}
					aria-label="Model that reads finished turns"
					onChange={(event) => choose(event.target.value as typeof mode)}
				>
					<option value="tiered">Fast first, strong when risky ({vendor}, recommended)</option>
					<option value="strong">The strongest one, from {vendor}</option>
					<option value="small">Small, fast and cheaper, from {vendor}</option>
					<option value="custom">Another CLI provider and model</option>
					<option value="local">A model on this device (Ollama or OpenAI-compatible)</option>
				</select>
				{testReader && (
					<PnlButton
						kind="quiet"
						disabled={!canConfigure || !reader.name || testing}
						onClick={() => void runTest()}
					>
						{testing ? 'Testing...' : 'Test reader'}
					</PnlButton>
				)}
			</div>
			{testResult && (
				<p className="pnl-meta mt-2" role="status">
					{testResult.ok
						? `${testResult.readerName ?? 'Reader'} responded in ${(testResult.latencyMs / 1000).toFixed(1)}s.`
						: `Test failed: ${testResult.error ?? 'No response from reader.'}`}
				</p>
			)}
			{mode !== 'strong' && (
				<p className="pnl-meta mt-2">
					{mode === 'tiered'
						? 'Fast model for routine turns; escalates to strong on risky or external steps.'
						: mode === 'small'
							? 'Lowest cost; best under close supervision.'
							: mode === 'custom'
								? 'Leave model blank to use the provider default.'
								: 'Loopback Ollama or OpenAI-compatible server (127.0.0.1 / localhost).'}
				</p>
			)}
			{mode === 'custom' && (
				<form
					className="pnl-reply mt-2 flex-wrap sm:flex-nowrap"
					onSubmit={(event) => {
						event.preventDefault();
						void setReader({
							mode: 'custom',
							provider: customProvider,
							model: customModel.trim(),
						});
					}}
				>
					<select
						className="pnl-field pnl-pick"
						value={customProvider}
						disabled={!canConfigure}
						aria-label="CLI provider for turn reader"
						onChange={(event) => setCustomProvider(event.target.value as MemoryCliProvider)}
					>
						{MEMORY_CLI_PROVIDER_IDS.map((providerId) => (
							<option key={providerId} value={providerId}>
								{getAgentDisplayName(providerId)}
							</option>
						))}
					</select>
					<input
						className="pnl-field"
						value={customModel}
						disabled={!canConfigure}
						aria-label="Model id for CLI provider"
						placeholder="Model id (optional, default when blank)"
						onChange={(event) => setCustomModel(event.target.value)}
					/>
					<PnlButton type="submit" kind="primary" disabled={!canConfigure}>
						Use it
					</PnlButton>
				</form>
			)}
			{mode === 'local' && (
				<form
					className="pnl-reply mt-2 flex-wrap sm:flex-nowrap"
					onSubmit={(event) => {
						event.preventDefault();
						const endpoint = localEndpoint.trim();
						void setReader({
							mode: 'local',
							model: localModel.trim(),
							...(endpoint ? { endpoint } : {}),
						});
					}}
				>
					<input
						className="pnl-field"
						value={localModel}
						disabled={!canConfigure}
						aria-label="Local model name"
						placeholder="Model name, as Ollama or your server lists it"
						onChange={(event) => setLocalModel(event.target.value)}
					/>
					<input
						className="pnl-field"
						value={localEndpoint}
						disabled={!canConfigure}
						aria-label="Local endpoint URL"
						placeholder={`${DEFAULT_LOCAL_ENDPOINT} (Ollama) or http://127.0.0.1:1234/v1`}
						onChange={(event) => setLocalEndpoint(event.target.value)}
					/>
					<PnlButton type="submit" kind="primary" disabled={!localModel.trim() || !canConfigure}>
						Use it
					</PnlButton>
				</form>
			)}
		</section>
	);
}
