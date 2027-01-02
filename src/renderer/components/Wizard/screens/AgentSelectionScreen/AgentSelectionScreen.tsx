import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ToolType } from '../../../../types';
import { useWizard } from '../../WizardContext';
import { ScreenReaderAnnouncement } from '../../ScreenReaderAnnouncement';
import {
	AgentConfigurationView,
	AgentGrid,
	AgentSelectionFooter,
	AgentSelectionHeader,
	AgentSelectionLoading,
	SshConnectionErrorPanel,
} from './components';
import {
	useAgentConfigurationPanel,
	useAgentDetection,
	useAgentSelectionFocus,
	useAgentSelectionKeyboard,
	useSshRemotes,
} from './hooks';
import type {
	AgentSelectionRefs,
	AgentSelectionScreenProps,
	AgentSelectionViewMode,
	AgentTile,
} from './types';
import { providerLocationLabel } from '../../../../utils/providerAvailability';
import { usePickableProviderIds } from '../../../../hooks/agent/usePickableProviderIds';
import { AGENT_TILES } from './utils/agentTiles';
import { AGENT_GRID_FALLBACK_COLUMNS } from './utils/agentGridLayout';
import {
	buildConfiguringAgent,
	countSelectableAgentTiles,
	isAgentAvailable,
	needsAgentCommand,
	selectVisibleAgentTiles,
} from './utils/agentAvailability';

export function AgentSelectionScreen({ theme }: AgentSelectionScreenProps): JSX.Element {
	const {
		state,
		setSelectedAgent,
		setAvailableAgents,
		setAgentName,
		setCustomPath: setWizardCustomPath,
		setCustomArgs: setWizardCustomArgs,
		setCustomEnvVars: setWizardCustomEnvVars,
		setEnableMaestroP,
		setMaestroPMode,
		setMaestroPPath,
		setCodexTransport,
		setHarnessControlMode,
		setAcpPresetId,
		setSessionSshRemoteConfig: setWizardSessionSshRemoteConfig,
		nextStep,
		canProceedToNext,
		duplicateAgentName,
	} = useWizard();

	const [focusedTileIndex, setFocusedTileIndex] = useState(0);
	const [isNameFieldFocused, setIsNameFieldFocused] = useState(false);
	// Starts on ALL supported providers. The filtered view is the smaller, more
	// surprising list - a user whose provider is installed but undetected (a custom
	// path, a machine detection could not probe) would otherwise open the wizard,
	// not see it, and conclude Maestro does not support it.
	const [showAllProviders, setShowAllProviders] = useState(true);
	// Tiles per row as DRAWN, reported by the grid. Up/down arrow movement steps by
	// this, so an assumed value would jump the focus ring to a tile that is not
	// above or below the one the user is on.
	const [tileColumns, setTileColumns] = useState(AGENT_GRID_FALLBACK_COLUMNS);
	const [viewMode, setViewMode] = useState<AgentSelectionViewMode>('grid');
	const [configuringAgentId, setConfiguringAgentId] = useState<string | null>(null);
	const [isTransitioning, setIsTransitioning] = useState(false);

	const containerRef = useRef<HTMLDivElement>(null);
	const nameInputRef = useRef<HTMLInputElement>(null);
	const tileRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pickableIds = usePickableProviderIds();
	const agentTiles = useMemo(
		() => AGENT_TILES.filter((tile) => (pickableIds as string[]).includes(tile.id)),
		[pickableIds]
	);
	// Mirrors `visibleTiles` (computed below) so filter changes retain provider identity.
	const visibleTilesRef = useRef<AgentTile[]>(agentTiles);

	const refs = useMemo<AgentSelectionRefs>(
		() => ({
			containerRef,
			nameInputRef,
			tileRefs,
		}),
		[]
	);

	const selectAgent = useCallback(
		(agentId: string) => {
			setSelectedAgent(agentId as ToolType);
		},
		[setSelectedAgent]
	);

	const clearTransitionTimer = useCallback(() => {
		if (transitionTimerRef.current) {
			clearTimeout(transitionTimerRef.current);
			transitionTimerRef.current = null;
		}
	}, []);

	useEffect(() => clearTransitionTimer, [clearTransitionTimer]);

	const { sshRemotes, sshRemoteConfig, handleSshRemoteChange } = useSshRemotes({
		sessionSshRemoteConfig: state.sessionSshRemoteConfig,
		setWizardSessionSshRemoteConfig,
	});

	const {
		isDetecting,
		detectedAgents,
		sshConnectionError,
		announcement,
		announcementKey,
		announce,
		refreshAgentDetection,
	} = useAgentDetection({
		sshRemoteConfig,
		selectedAgent: state.selectedAgent,
		setAvailableAgents,
		setSelectedAgent: selectAgent,
	});

	// What the strip renders, and therefore what every tile index in this screen
	// refers to. Indexing the full registry instead would name the wrong provider
	// the moment the unavailable ones are filtered out.
	const visibleTiles = useMemo(
		() =>
			selectVisibleAgentTiles(agentTiles, detectedAgents, showAllProviders, state.selectedAgent),
		[agentTiles, detectedAgents, showAllProviders, state.selectedAgent]
	);
	visibleTilesRef.current = visibleTiles;

	const availableProviderCount = useMemo(
		() => countSelectableAgentTiles(agentTiles, detectedAgents),
		[agentTiles, detectedAgents]
	);

	// The counts describe whichever machine detection probed, so name that machine.
	// Saying "locally" while the Location dropdown points at a remote is a claim
	// about the wrong host.
	const locationLabel = useMemo(() => {
		if (!sshRemoteConfig?.enabled || !sshRemoteConfig.remoteId) return providerLocationLabel();
		const remote = sshRemotes.find((entry) => entry.id === sshRemoteConfig.remoteId);
		return providerLocationLabel(remote?.name ?? remote?.host ?? 'remote');
	}, [sshRemoteConfig?.enabled, sshRemoteConfig?.remoteId, sshRemotes]);

	const requestTileFocus = useAgentSelectionFocus({
		tiles: visibleTiles,
		viewMode,
		isDetecting,
		selectedAgent: state.selectedAgent,
		detectedAgents,
		refs,
		setFocusedTileIndex,
		setIsNameFieldFocused,
	});

	const showConfigView = useCallback(() => {
		clearTransitionTimer();
		setIsTransitioning(true);
		transitionTimerRef.current = setTimeout(() => {
			setViewMode('config');
			setIsTransitioning(false);
			transitionTimerRef.current = null;
		}, 150);
	}, [clearTransitionTimer]);

	const showGridView = useCallback(
		(agentId: string | null) => {
			clearTransitionTimer();
			setIsTransitioning(true);
			transitionTimerRef.current = setTimeout(() => {
				requestTileFocus(agentId);
				setViewMode('grid');
				setConfiguringAgentId(null);
				setIsTransitioning(false);
				transitionTimerRef.current = null;
			}, 150);
		},
		[clearTransitionTimer, requestTileFocus]
	);

	const customPath = state.customPath ?? '';
	const customArgs = state.customArgs ?? '';
	const customEnvVars = state.customEnvVars ?? {};

	const configPanel = useAgentConfigurationPanel({
		detectedAgents,
		sshRemoteConfig,
		configuringAgentId,
		setConfiguringAgentId,
		setSelectedAgent: selectAgent,
		setWizardCustomPath,
		setWizardCustomArgs,
		setWizardCustomEnvVars,
		setWizardSessionSshRemoteConfig,
		customPath,
		customEnvVars,
		refreshAgentDetection,
		showConfigView,
		showGridView,
		announce,
	});

	const needsCommand = useCallback(
		(agentId: string) => needsAgentCommand(agentId, state.selectedAgent, customPath),
		[state.selectedAgent, customPath]
	);
	const { handleOpenConfig } = configPanel;

	const handleKeyDown = useAgentSelectionKeyboard({
		tiles: visibleTiles,
		tileColumns,
		isNameFieldFocused,
		focusedTileIndex,
		detectedAgents,
		nameInputRef,
		tileRefs,
		setIsNameFieldFocused,
		setFocusedTileIndex,
		setSelectedAgent: selectAgent,
		needsCommand,
		onOpenConfig: handleOpenConfig,
		canProceedToNext,
		nextStep,
	});

	/**
	 * Flipping the filter renumbers the strip, so carry the focus ring by PROVIDER
	 * rather than by index - keeping the raw index would slide it onto whichever
	 * unrelated provider inherited that slot.
	 */
	const handleShowAllProvidersChange = useCallback(
		(next: boolean) => {
			const focusedId = visibleTilesRef.current[focusedTileIndex]?.id;
			setShowAllProviders(next);

			const nextTiles = selectVisibleAgentTiles(
				agentTiles,
				detectedAgents,
				next,
				state.selectedAgent
			);
			const nextIndex = focusedId ? nextTiles.findIndex((tile) => tile.id === focusedId) : -1;
			setFocusedTileIndex(nextIndex === -1 ? 0 : nextIndex);

			announce(
				next
					? `Showing all ${nextTiles.length} supported providers`
					: `Showing ${nextTiles.length} available providers`
			);
		},
		[agentTiles, announce, detectedAgents, focusedTileIndex, state.selectedAgent]
	);

	const handleTileClick = useCallback(
		(tile: (typeof AGENT_TILES)[number], index: number) => {
			if (!tile.supported || !isAgentAvailable(detectedAgents, tile.id)) return;
			setFocusedTileIndex(index);
			// Opening the settings selects the provider too, once they have loaded.
			if (needsCommand(tile.id)) {
				void handleOpenConfig(tile.id);
				return;
			}
			selectAgent(tile.id);
			announce(`${tile.name} selected`);
		},
		[announce, detectedAgents, handleOpenConfig, needsCommand, selectAgent]
	);

	const handleContinue = useCallback(() => {
		if (canProceedToNext()) {
			nextStep();
		}
	}, [canProceedToNext, nextStep]);

	if (isDetecting) {
		return <AgentSelectionLoading theme={theme} />;
	}

	const configuringAgent = buildConfiguringAgent({
		configuringAgentId,
		configuringTile: configPanel.configuringTile,
		detectedAgent: configPanel.detectedConfigAgent,
	});

	if (viewMode === 'config' && configuringAgent && configPanel.configuringTile) {
		return (
			<>
				<ScreenReaderAnnouncement
					message={announcement}
					announceKey={announcementKey}
					politeness="polite"
				/>
				<AgentConfigurationView
					theme={theme}
					containerRef={containerRef}
					isTransitioning={isTransitioning}
					isDetecting={isDetecting}
					configuringAgent={configuringAgent}
					configuringTile={configPanel.configuringTile}
					detectedConfigAgent={configPanel.detectedConfigAgent}
					sshRemotes={sshRemotes}
					sshRemoteConfig={sshRemoteConfig}
					onSshRemoteChange={handleSshRemoteChange}
					onCloseConfig={configPanel.handleCloseConfig}
					customPath={customPath}
					onCustomPathChange={configPanel.setCustomPath}
					onCustomPathBlur={configPanel.handleCustomPathBlur}
					customArgs={customArgs}
					onCustomArgsChange={configPanel.setCustomArgs}
					onCustomArgsBlur={() => {}}
					customEnvVars={customEnvVars}
					onEnvVarKeyChange={configPanel.handleEnvVarKeyChange}
					onEnvVarValueChange={configPanel.handleEnvVarValueChange}
					onEnvVarRemove={configPanel.handleEnvVarRemove}
					onEnvVarAdd={configPanel.handleEnvVarAdd}
					onEnvVarsReplace={configPanel.handleEnvVarsReplace}
					onEnvVarsBlur={() => {}}
					agentConfig={configPanel.agentConfig}
					onConfigChange={configPanel.handleConfigChange}
					onConfigBlur={configPanel.handleConfigBlur}
					availableModels={configPanel.availableModels}
					loadingModels={configPanel.loadingModels}
					onRefreshModels={configPanel.handleRefreshModels}
					onRefreshAgent={configPanel.handleRefreshAgent}
					refreshingAgent={configPanel.refreshingAgent}
					enableMaestroP={state.enableMaestroP}
					onEnableMaestroPChange={setEnableMaestroP}
					maestroPMode={state.maestroPMode}
					onMaestroPModeChange={setMaestroPMode}
					maestroPPath={state.maestroPPath ?? ''}
					onMaestroPPathChange={setMaestroPPath}
					detectedMaestroPPath={configPanel.detectedMaestroPPath}
					codexTransport={state.codexTransport}
					onCodexTransportChange={setCodexTransport}
					harnessControlMode={state.harnessControlMode}
					onHarnessControlModeChange={setHarnessControlMode}
					acpPresetId={state.acpPresetId}
					onAcpPresetChange={setAcpPresetId}
				/>
			</>
		);
	}

	return (
		<div
			ref={containerRef}
			className={`flex flex-col flex-1 min-h-0 px-8 py-6 overflow-y-auto justify-between transition-opacity duration-150 ${
				isTransitioning ? 'opacity-0' : 'opacity-100'
			}`}
			onKeyDown={handleKeyDown}
			tabIndex={-1}
		>
			<ScreenReaderAnnouncement
				message={announcement}
				announceKey={announcementKey}
				politeness="polite"
			/>

			<AgentSelectionHeader
				theme={theme}
				agentName={state.agentName}
				duplicateAgentName={duplicateAgentName}
				isNameFieldFocused={isNameFieldFocused}
				nameInputRef={nameInputRef}
				sshRemotes={sshRemotes}
				sshRemoteConfig={sshRemoteConfig}
				onAgentNameChange={setAgentName}
				onNameFocus={() => setIsNameFieldFocused(true)}
				onNameBlur={() => setIsNameFieldFocused(false)}
				onSshRemoteChange={handleSshRemoteChange}
			/>

			{sshConnectionError ? (
				<SshConnectionErrorPanel theme={theme} error={sshConnectionError} />
			) : (
				<AgentGrid
					theme={theme}
					tiles={visibleTiles}
					detectedAgents={detectedAgents}
					selectedAgent={state.selectedAgent}
					focusedTileIndex={focusedTileIndex}
					isNameFieldFocused={isNameFieldFocused}
					totalProviderCount={agentTiles.length}
					availableProviderCount={availableProviderCount}
					providerLocationLabel={locationLabel}
					showAllProviders={showAllProviders}
					tileRefs={tileRefs}
					needsCommand={needsCommand}
					onTileClick={handleTileClick}
					onOpenConfig={handleOpenConfig}
					onShowAllProvidersChange={handleShowAllProvidersChange}
					onColumnsChange={setTileColumns}
					setFocusedTileIndex={setFocusedTileIndex}
					setIsNameFieldFocused={setIsNameFieldFocused}
				/>
			)}

			<AgentSelectionFooter
				theme={theme}
				canProceed={canProceedToNext()}
				onContinue={handleContinue}
			/>
		</div>
	);
}
