/** Memory options with working defaults. Folded away until somebody needs one. */

import { useState, type ReactNode } from 'react';
import type { MemoryConfig, MemoryQualificationConfig } from '../../../shared/pianola/memory';
import type { Theme } from '../../types';
import { PnlButton } from './controls';
import { Checkbox } from '../ui/Checkbox';

const HISTORY_PROVIDERS = [
	['claude-code', 'Claude Code'],
	['codex', 'Codex'],
	['opencode', 'OpenCode'],
	['factory-droid', 'Factory Droid'],
	['copilot-cli', 'Copilot CLI'],
	['omp', 'Oh My Pi'],
	['grok', 'Grok'],
	['antigravity', 'Antigravity'],
] as const;

/** Display name of a history provider, or its id when it has none. */
export function historyProviderName(id: string): string {
	return HISTORY_PROVIDERS.find(([provider]) => provider === id)?.[1] ?? id;
}

const QUALIFICATION_DEFAULTS: MemoryQualificationConfig = {
	provider: 'local',
	model: 'qwen3:8b',
	endpoint: 'http://127.0.0.1:11434',
};

const RERANK_DEFAULTS = {
	provider: 'hosted',
	model: 'rerank',
	endpoint: 'https://api.nan.builders',
} as const;

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
	return (
		<label>
			<span className="pnl-label">{label}</span>
			{children}
			{hint && <span className="block pnl-meta mt-1">{hint}</span>}
		</label>
	);
}

export function MemoryAdvanced({
	theme,
	config,
	onChange,
}: {
	theme: Theme;
	config: MemoryConfig;
	onChange: (config: MemoryConfig) => void;
}) {
	const [path, setPath] = useState('');
	const [provider, setProvider] = useState<string>('claude-code');
	const set = (update: Partial<MemoryConfig>): void => onChange({ ...config, ...update });
	const api = config.mode === 'hosted' || config.mode === 'batch';
	const qualification = config.qualification ?? QUALIFICATION_DEFAULTS;
	const rerank = config.rerank ?? RERANK_DEFAULTS;

	return (
		<details className="pnl-more">
			<summary>More options</summary>
			<div className="pnl-form mt-3">
				<label className="pnl-check">
					<Checkbox
						theme={theme}
						checked={config.ongoing}
						onChange={(on) => set({ ongoing: on })}
					/>
					<span>Keep learning from new chats</span>
				</label>
				<Field label="Never read these folders" hint="One full path per line.">
					<textarea
						className="pnl-field"
						rows={2}
						value={config.exclusions.join('\n')}
						onChange={(event) =>
							set({ exclusions: event.target.value.split('\n').filter(Boolean) })
						}
					/>
				</Field>
				<div>
					<span className="pnl-label">Add a history folder</span>
					<div className="flex flex-wrap gap-2">
						<select
							className="pnl-field !w-auto"
							aria-label="Kind of history"
							value={provider}
							onChange={(event) => setProvider(event.target.value)}
						>
							{HISTORY_PROVIDERS.map(([id, name]) => (
								<option key={id} value={id}>
									{name}
								</option>
							))}
						</select>
						<input
							className="pnl-field !w-auto min-w-0 flex-1 basis-48"
							aria-label="Folder path"
							value={path}
							placeholder="Full path"
							onChange={(event) => setPath(event.target.value)}
						/>
						<PnlButton
							disabled={!path.trim()}
							onClick={() => {
								set({
									roots: [
										...config.roots,
										{
											provider,
											path: path.trim(),
											userId: null,
											authorship: 'unknown',
											enabled: false,
										},
									],
								});
								setPath('');
							}}
						>
							Add
						</PnlButton>
					</div>
				</div>
				<div className="pnl-two">
					<Field
						label="Reading model"
						hint={config.mode === 'cli' ? "Leave empty for the CLI's own default." : undefined}
					>
						<input
							className="pnl-field"
							value={config.model}
							onChange={(event) => set({ model: event.target.value })}
						/>
					</Field>
					{config.mode === 'local' && (
						<Field label="Ollama address">
							<input
								className="pnl-field"
								value={config.endpoint}
								onChange={(event) => set({ endpoint: event.target.value })}
							/>
						</Field>
					)}
					<Field label="Stop after this many tokens">
						<input
							type="number"
							min="0"
							className="pnl-field"
							value={config.tokenBudget}
							onChange={(event) => set({ tokenBudget: Number(event.target.value) })}
						/>
					</Field>
					{api && (
						<>
							<Field label="Input price per million tokens (USD)">
								<input
									type="number"
									min="0"
									step="0.01"
									className="pnl-field"
									value={config.inputPrice}
									onChange={(event) => set({ inputPrice: Number(event.target.value) })}
								/>
							</Field>
							<Field label="Output price per million tokens (USD)">
								<input
									type="number"
									min="0"
									step="0.01"
									className="pnl-field"
									value={config.outputPrice}
									onChange={(event) => set({ outputPrice: Number(event.target.value) })}
								/>
							</Field>
						</>
					)}
				</div>
				<div>
					<span className="pnl-label">Checking a search result</span>
					<p className="pnl-meta mb-2">
						Used when you ask a model to check whether what was found answers your question.
						{qualification.provider === 'hosted'
							? ' The question and the found facts are sent to this address.'
							: ' It stays on this device.'}
					</p>
					<div className="pnl-two">
						<Field label="Where it runs">
							<select
								className="pnl-field"
								value={qualification.provider}
								onChange={(event) =>
									set({
										qualification: {
											...qualification,
											provider: event.target.value as MemoryQualificationConfig['provider'],
										},
									})
								}
							>
								<option value="local">On this device (Ollama)</option>
								<option value="hosted">A hosted API</option>
							</select>
						</Field>
						<Field label="Model">
							<input
								className="pnl-field"
								value={qualification.model}
								onChange={(event) =>
									set({ qualification: { ...qualification, model: event.target.value } })
								}
							/>
						</Field>
						<Field label="Address">
							<input
								className="pnl-field"
								value={qualification.endpoint}
								onChange={(event) =>
									set({ qualification: { ...qualification, endpoint: event.target.value } })
								}
							/>
						</Field>
					</div>
				</div>
				<div>
					<span className="pnl-label">Sorting search results</span>
					<p className="pnl-meta mb-2">
						Only used when you turn on hosted sorting in a search. The question and the found facts
						are sent to this address.
					</p>
					<div className="pnl-two">
						<Field label="Model">
							<input
								className="pnl-field"
								value={rerank.model}
								onChange={(event) => set({ rerank: { ...rerank, model: event.target.value } })}
							/>
						</Field>
						<Field label="Address">
							<input
								className="pnl-field"
								value={rerank.endpoint}
								onChange={(event) => set({ rerank: { ...rerank, endpoint: event.target.value } })}
							/>
						</Field>
					</div>
				</div>
			</div>
		</details>
	);
}
