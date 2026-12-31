import { Check, ChevronDown, Settings } from 'lucide-react';
import { getAgentDisplayName, isBetaAgent } from '../../../../../../shared/agentMetadata';
import type { AgentConfig, ToolType } from '../../../../../types';
import { IDEAL_END_STATE_MAX_LENGTH } from '../../../../../../shared/directorNotesEndState';
import { isWebDesktop } from '../../../../../utils/runtimeContext';
import { INCLUDE_COMPUTER_HISTORY_COPY } from '../../../../DirectorNotes/computerHistoryCopy';
import { ToggleSettingRow } from '../../../primitives/ToggleSettingRow';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { useResizableTextarea } from '../../../../../hooks/ui/useResizableTextarea';
import { AgentConfigPanel } from '../../../../shared/AgentConfigPanel';
import { ToggleSwitchTrack } from '../../../../ui/ToggleSwitch';
import {
	DIRECTOR_NOTES_LOCAL_TASK_ID,
	DIRECTOR_NOTES_SYNOPSIS_SOURCES,
	DIRECTOR_NOTES_SYNOPSIS_SOURCE_LABELS,
	pickFirstAvailableProvider,
	resolveDirectorNotesSynopsisSource,
	type DirectorNotesSynopsisSource,
} from '../../../../../../shared/directorNotesProvider';
import { SegmentedControl } from '../../../../ui/SegmentedControl';
import type { SettingsSectionProps } from '../../../settingsSections';
import { TaskModelPicker } from '../../LocalModelsTab/TaskModelPicker';
import { useDirectorNotesAgentState } from '../hooks';

const SOURCE_OPTIONS = DIRECTOR_NOTES_SYNOPSIS_SOURCES.map((source) => ({
	value: source,
	label: DIRECTOR_NOTES_SYNOPSIS_SOURCE_LABELS[source],
}));

const SOURCE_NOTES: Readonly<Record<DirectorNotesSynopsisSource, string>> = {
	agent:
		'A provider agent reads the history files with its own tools, so its provider sees what it reads.',
	local:
		'The history is read on this computer and handed to the model, newest entries first, as much as its context holds. Nothing leaves this computer unless the model you choose runs on a server somewhere else.',
};

const MODEL_SELECT_ID = 'director-notes-synopsis-model';

export function DirectorNotesSection({ theme, isOpen }: SettingsSectionProps) {
	const { encoreFeatures, directorNotesSettings, setDirectorNotesSettings } = useSettingsValues();
	const directorNotesAgentState = useDirectorNotesAgentState({
		isOpen,
		directorNotesEnabled: encoreFeatures.directorNotes,
		directorNotesSettings,
		setDirectorNotesSettings,
	});
	const ac = directorNotesAgentState.agentConfiguration;
	const dnSource = resolveDirectorNotesSynopsisSource(directorNotesSettings.source);

	// Default ON: an install that has never touched this setting should get the
	// auto behavior rather than a silently-pinned provider.
	const dnAutoProvider = directorNotesSettings.autoSelectProvider !== false;
	// Which provider auto would land on right now. Shown in the helper text so the
	// ghosted dropdown is not the only clue about what will actually run.
	// `detectedAgents` is already filtered to available, non-hidden agents.
	const dnAutoPick = pickFirstAvailableProvider(
		ac.detectedAgents.map((agent: AgentConfig) => agent.id)
	);
	const dnAutoPickName =
		directorNotesAgentState.availableTiles.find((t) => t.id === dnAutoPick)?.name ?? dnAutoPick;

	const idealEndStateResize = useResizableTextarea({
		sizeKey: 'settings-director-notes-ideal-end-state',
		minHeight: 120,
	});

	return (
		<div data-setting-id="encore-director-notes" className="space-y-6">
			<div className="pt-4" data-setting-id="encore-director-notes-provider">
				<div
					className="block text-xs font-bold opacity-70 uppercase mb-2"
					style={{ color: theme.colors.textMain }}
				>
					Synopsis Provider
				</div>

				{/* Who writes it: a provider agent (the default), or a local model
				    chosen from everything Local Models can reach. */}
				<div className="space-y-2 mb-4">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Written by
					</div>
					<SegmentedControl
						value={dnSource}
						onChange={(source) => setDirectorNotesSettings({ ...directorNotesSettings, source })}
						options={SOURCE_OPTIONS}
						theme={theme}
						ariaLabel="Who writes the Director's Notes synopsis"
						testId="director-notes-synopsis-source"
					/>
					<p className="text-xs opacity-70">{SOURCE_NOTES[dnSource]}</p>
				</div>

				{dnSource === 'local' ? (
					<TaskModelPicker
						theme={theme}
						taskId={DIRECTOR_NOTES_LOCAL_TASK_ID}
						label="Synopsis model"
						selectId={MODEL_SELECT_ID}
						selectStyle={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.textMain,
						}}
						labelClassName="block text-sm font-medium"
						noModelsTestId="director-notes-synopsis-no-models"
					/>
				) : (
					<>
						{/* Auto-selection. On by default; turning it off un-ghosts the
				    picker below and pins the synopsis to one provider. */}
						<button
							type="button"
							onClick={() =>
								setDirectorNotesSettings({
									...directorNotesSettings,
									autoSelectProvider: !dnAutoProvider,
								})
							}
							className="card-button w-full flex items-center justify-between gap-3 mb-3 text-left"
							role="switch"
							aria-checked={dnAutoProvider}
							aria-label="Use the first available provider for Director's Notes"
						>
							<div>
								<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
									Use the first available provider
								</div>
								<div className="text-xs opacity-70 mt-0.5">
									{dnAutoProvider
										? dnAutoPickName
											? `Picked at generation time. Right now that is ${dnAutoPickName}.`
											: 'Picked at generation time. No supported provider is installed.'
										: 'Off - the synopsis always runs on the provider selected below.'}
								</div>
							</div>
							<ToggleSwitchTrack checked={dnAutoProvider} theme={theme} />
						</button>

						{ac.isDetecting ? (
							<div className="flex items-center gap-2 py-2">
								<div
									className="w-4 h-4 border-2 border-t-transparent rounded-full animate-spin"
									style={{
										borderColor: theme.colors.accent,
										borderTopColor: 'transparent',
									}}
								/>
								<span className="text-sm" style={{ color: theme.colors.textDim }}>
									Detecting agents...
								</span>
							</div>
						) : directorNotesAgentState.availableTiles.length === 0 ? (
							<div className="text-sm py-2" style={{ color: theme.colors.textDim }}>
								No agents available. Please install Claude Code, OpenCode, Codex, or Factory Droid.
							</div>
						) : (
							<div
								className={`flex items-center gap-2 transition-opacity ${
									dnAutoProvider ? 'opacity-40' : ''
								}`}
							>
								<div className="relative flex-1">
									<select
										disabled={dnAutoProvider}
										value={directorNotesSettings.provider}
										onChange={(event) =>
											directorNotesAgentState.handleAgentChange(event.target.value as ToolType)
										}
										className="w-full px-3 py-2 pr-10 rounded-lg border outline-none appearance-none cursor-pointer text-sm"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										aria-label="Select synopsis provider agent"
									>
										{directorNotesAgentState.availableTiles.map((tile) => {
											const isBeta = isBetaAgent(tile.id);
											return (
												<option key={tile.id} value={tile.id}>
													{getAgentDisplayName(tile.id)}
													{isBeta ? ' (Beta)' : ''}
												</option>
											);
										})}
									</select>
									<ChevronDown
										className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none"
										style={{ color: theme.colors.textDim }}
									/>
								</div>

								<button
									onClick={ac.toggleConfigExpanded}
									className="flex items-center gap-1.5 px-3 py-2 rounded-lg border transition-colors hover:bg-white/5"
									style={{
										borderColor: ac.isConfigExpanded ? theme.colors.accent : theme.colors.border,
										color: ac.isConfigExpanded ? theme.colors.accent : theme.colors.textDim,
										backgroundColor: ac.isConfigExpanded
											? `${theme.colors.accent}10`
											: 'transparent',
									}}
									title="Customize provider settings"
								>
									<Settings className="w-4 h-4" />
									<span className="text-sm">Customize</span>
									{ac.hasCustomization && (
										<span
											className="w-2 h-2 rounded-full"
											style={{ backgroundColor: theme.colors.accent }}
										/>
									)}
								</button>
							</div>
						)}

						{ac.isConfigExpanded &&
							directorNotesAgentState.selectedAgentConfig &&
							directorNotesAgentState.selectedTile && (
								<div
									className="mt-3 p-4 rounded-lg border"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
								>
									<div className="flex items-center justify-between mb-3">
										<span className="text-xs font-medium" style={{ color: theme.colors.textDim }}>
											{getAgentDisplayName(directorNotesAgentState.selectedTile.id)} Configuration
										</span>
										{ac.hasCustomization && (
											<div className="flex items-center gap-1">
												<Check className="w-3 h-3" style={{ color: theme.colors.success }} />
												<span className="text-xs" style={{ color: theme.colors.success }}>
													Customized
												</span>
											</div>
										)}
									</div>
									{directorNotesSettings.provider === 'grok' && (
										<p className="text-xs opacity-70 mb-3" role="status">
											{ac.modelDiscoveryStatus === 'configured-fallback'
												? 'The configured model is retained, but its availability is unverified.'
												: ac.modelDiscoveryStatus !== 'discovered'
													? 'Model discovery is unavailable until the synopsis workspace is known.'
													: 'Models discovered for the selected configuration.'}{' '}
											{ac.dynamicOptionStatuses.reasoningEffort !== 'discovered' &&
												'Effort discovery is unavailable. '}
											You can keep or enter model and effort values below.
										</p>
									)}
									<AgentConfigPanel
										theme={theme}
										agent={directorNotesAgentState.selectedAgentConfig}
										customPath={ac.customPath}
										onCustomPathChange={ac.setCustomPath}
										onCustomPathBlur={directorNotesAgentState.persistCustomConfig}
										customArgs={ac.customArgs}
										onCustomArgsChange={ac.setCustomArgs}
										onCustomArgsBlur={directorNotesAgentState.persistCustomConfig}
										customEnvVars={ac.customEnvVars}
										onEnvVarKeyChange={directorNotesAgentState.handleEnvVarKeyChange}
										onEnvVarValueChange={directorNotesAgentState.handleEnvVarValueChange}
										onEnvVarRemove={directorNotesAgentState.handleEnvVarRemove}
										onEnvVarAdd={directorNotesAgentState.handleEnvVarAdd}
										onEnvVarsReplace={(vars) => ac.setCustomEnvVars(vars)}
										onEnvVarsBlur={directorNotesAgentState.persistCustomConfig}
										agentConfig={ac.agentConfig}
										onConfigChange={directorNotesAgentState.handleConfigChange}
										onConfigBlur={directorNotesAgentState.handleConfigBlur}
										availableModels={ac.availableModels}
										loadingModels={ac.loadingModels}
										onRefreshModels={ac.refreshModels}
										dynamicOptions={ac.dynamicOptions}
										loadingDynamicOptions={ac.loadingDynamicOptions}
										onRefreshAgent={ac.refreshAgent}
										refreshingAgent={ac.refreshingAgent}
										compact
										showBuiltInEnvVars
									/>
								</div>
							)}

						<p className="text-xs mt-2" style={{ color: theme.colors.textDim }}>
							The AI agent used to generate synopsis summaries
						</p>
					</>
				)}
			</div>

			<div>
				<label
					htmlFor="director-notes-default-lookback-days"
					className="block text-xs font-bold mb-2"
					style={{ color: theme.colors.textMain }}
				>
					Default Lookback Period: {directorNotesSettings.defaultLookbackDays} days
				</label>
				<input
					id="director-notes-default-lookback-days"
					type="range"
					min={1}
					max={90}
					value={directorNotesSettings.defaultLookbackDays}
					onChange={(event) =>
						setDirectorNotesSettings({
							...directorNotesSettings,
							defaultLookbackDays: parseInt(event.target.value, 10),
						})
					}
					className="w-full"
				/>
				<div className="flex justify-between text-2xs mt-1" style={{ color: theme.colors.textDim }}>
					<span>1 day</span>
					<span>7</span>
					<span>14</span>
					<span>30</span>
					<span>60</span>
					<span>90 days</span>
				</div>
				<p className="text-xs mt-2" style={{ color: theme.colors.textDim }}>
					How far back to look when generating notes (can be adjusted per-report)
				</p>
			</div>

			{/* Ideal End State - optional; drives the extra progress section */}
			<div data-setting-id="encore-director-notes-ideal-end-state">
				<div className="block text-xs font-bold mb-2" style={{ color: theme.colors.textMain }}>
					Ideal End State (optional)
				</div>
				<p className="text-xs mb-2" style={{ color: theme.colors.textDim }}>
					Describe where you are trying to get to: the projects in flight, which agents belong to
					each, and what finished looks like. Leave this empty and notes are generated exactly as
					they are today. Fill it in and the notes prioritize the projects you name, frame Next
					Steps around them, and add a Progress Toward Ideal End State section measuring how far the
					window moved you.
				</p>
				<textarea
					ref={idealEndStateResize.textareaRef}
					value={directorNotesSettings.idealEndState ?? ''}
					onChange={(e) =>
						setDirectorNotesSettings({
							...directorNotesSettings,
							idealEndState: e.target.value,
						})
					}
					placeholder={
						'e.g., Shipping v2 of the ingest pipeline. Agents parser-a, parser-b and schema-migration are all on it; done means the new schema is live and the legacy path is deleted.\n\nSeparately, the docs rewrite (agent docs-refresh) needs every page under /guides updated for the new CLI flags.'
					}
					className="w-full p-3 rounded border bg-transparent outline-none text-sm resize-y"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
						minHeight: '120px',
						...idealEndStateResize.style,
					}}
					maxLength={IDEAL_END_STATE_MAX_LENGTH}
				/>
				<div
					className="text-xs mt-1 text-right"
					style={{
						color:
							(directorNotesSettings.idealEndState?.length ?? 0) > IDEAL_END_STATE_MAX_LENGTH * 0.9
								? theme.colors.warning
								: theme.colors.textDim,
					}}
				>
					{directorNotesSettings.idealEndState?.length ?? 0}/{IDEAL_END_STATE_MAX_LENGTH}
				</div>
			</div>

			{encoreFeatures.computerHistory && (
				<ToggleSettingRow
					data-setting-id="encore-director-notes-computer-history"
					theme={theme}
					title={INCLUDE_COMPUTER_HISTORY_COPY.title}
					description={
						isWebDesktop()
							? 'Can only be changed in the Maestro desktop app.'
							: INCLUDE_COMPUTER_HISTORY_COPY.description
					}
					checked={directorNotesSettings.includeComputerHistory === true}
					onChange={(checked) =>
						setDirectorNotesSettings({
							...directorNotesSettings,
							includeComputerHistory: checked,
						})
					}
					disabled={isWebDesktop()}
					clickableRow
				/>
			)}

			{/* Default Reading Mode (Rich widget dashboard vs Plain markdown) */}
			<div data-setting-id="encore-director-notes-default-mode">
				<div className="block text-xs font-bold mb-2" style={{ color: theme.colors.textMain }}>
					Default Reading Mode
				</div>
				<div
					className="flex items-center rounded overflow-hidden w-fit"
					style={{ border: `1px solid ${theme.colors.border}` }}
					role="group"
					aria-label="Default reading mode"
				>
					{(['rich', 'plain'] as const).map((mode) => {
						const active = (directorNotesSettings.defaultMode ?? 'rich') === mode;
						return (
							<button
								key={mode}
								onClick={() =>
									setDirectorNotesSettings({
										...directorNotesSettings,
										defaultMode: mode,
									})
								}
								aria-pressed={active}
								className="px-3 py-1.5 text-xs font-medium capitalize transition-colors"
								style={{
									backgroundColor: active ? theme.colors.accent : 'transparent',
									color: active ? theme.colors.accentForeground : theme.colors.textDim,
								}}
							>
								{mode}
							</button>
						);
					})}
				</div>
				<p className="text-xs mt-2" style={{ color: theme.colors.textDim }}>
					Which view the AI Overview opens in: Rich shows the widget dashboard, Plain shows the
					markdown notes (can be toggled per-report)
				</p>
			</div>
		</div>
	);
}
