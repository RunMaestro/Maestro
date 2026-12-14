/**
 * MarketplaceModal
 *
 * Modal component for browsing and importing playbooks from the Playbook Exchange.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MarketplacePlaybook } from '../../../shared/marketplace-types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useMarketplace } from '../../hooks/batch/useMarketplace';
import { MarketplaceBrowseTab, MarketplaceHeader, PlaybookDetailView } from './components';
import { partitionPlaybooksByCompatibility } from './helpers';
import {
	useMarketplaceCategoryDocumentCycle,
	useMarketplaceListKeyboardNav,
	usePlaybookDetailState,
	usePlaybookImportActions,
} from './hooks';
import type { MarketplaceModalProps } from './types';
import { CatalogBrowserModal } from '../ui/CatalogBrowserModal';

export function MarketplaceModal({
	theme,
	isOpen,
	onClose,
	autoRunFolderPath,
	sessionId,
	sshRemoteId,
	onImportComplete,
}: MarketplaceModalProps) {
	const runningVersion = useMemo(
		() => (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'unknown'),
		[]
	);

	const {
		manifest,
		categories,
		isLoading,
		isRefreshing,
		isImporting,
		fromCache,
		cacheAge,
		error,
		selectedCategory,
		setSelectedCategory,
		searchQuery,
		setSearchQuery,
		filteredPlaybooks,
		refresh,
		importPlaybook,
		fetchReadme,
		fetchDocument,
	} = useMarketplace();

	const { compatiblePlaybooks, incompatiblePlaybooks, orderedPlaybooks } = useMemo(
		() => partitionPlaybooksByCompatibility(filteredPlaybooks, runningVersion),
		[filteredPlaybooks, runningVersion]
	);

	const [selectedTileIndex, setSelectedTileIndex] = useState(0);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const gridContainerRef = useRef<HTMLDivElement>(null);
	const [showHelp, setShowHelp] = useState(false);
	const helpButtonRef = useRef<HTMLButtonElement>(null);

	const detailState = usePlaybookDetailState({ fetchReadme, fetchDocument });
	const {
		selectedPlaybook,
		showDetailView,
		readmeContent,
		selectedDocFilename,
		documentContent,
		isLoadingDocument,
		targetFolderName,
		setTargetFolderName,
		handleBackToList,
		handleSelectPlaybook,
		handleSelectDocument,
	} = detailState;

	const { handleImport, handleBrowseFolder } = usePlaybookImportActions({
		selectedPlaybook,
		targetFolderName,
		autoRunFolderPath,
		sessionId,
		sshRemoteId,
		importPlaybook,
		onImportComplete,
		onClose,
		setTargetFolderName,
	});

	const handleCategoryChange = useCallback(
		(category: string) => {
			setSelectedCategory(category);
			setSelectedTileIndex(0);
		},
		[setSelectedCategory]
	);

	const handleSearchChange = useCallback(
		(value: string) => {
			setSearchQuery(value);
			setSelectedTileIndex(0);
		},
		[setSearchQuery]
	);

	useEffect(() => {
		if (isOpen) {
			const timer = setTimeout(() => searchInputRef.current?.focus(), 50);
			return () => clearTimeout(timer);
		}
	}, [isOpen]);

	const handleSelectPlaybookFromList = useCallback(
		(playbook: MarketplacePlaybook) => {
			void handleSelectPlaybook(playbook);
		},
		[handleSelectPlaybook]
	);

	useMarketplaceListKeyboardNav({
		isOpen,
		showDetailView,
		orderedPlaybooks,
		selectedTileIndex,
		setSelectedTileIndex,
		onSelectPlaybook: handleSelectPlaybookFromList,
		searchInputRef,
	});

	useMarketplaceCategoryDocumentCycle({
		isOpen,
		categories,
		selectedCategory,
		showDetailView,
		selectedPlaybook,
		selectedDocFilename,
		onCategoryChange: handleCategoryChange,
		onSelectDocument: handleSelectDocument,
	});

	return (
		<CatalogBrowserModal
			theme={theme}
			isOpen={isOpen}
			title="Playbook Exchange"
			ariaLabelledBy="marketplace-title"
			priority={MODAL_PRIORITIES.MARKETPLACE}
			resizeKey="marketplace"
			onClose={onClose}
			showHelp={showHelp}
			onCloseHelp={() => setShowHelp(false)}
			showDetailView={showDetailView && !!selectedPlaybook}
			onBackFromDetail={handleBackToList}
			detailView={
				selectedPlaybook ? (
					<PlaybookDetailView
						theme={theme}
						playbook={selectedPlaybook}
						readmeContent={readmeContent}
						selectedDocFilename={selectedDocFilename}
						documentContent={documentContent}
						isLoadingDocument={isLoadingDocument}
						targetFolderName={targetFolderName}
						isImporting={isImporting}
						runningVersion={runningVersion}
						onBack={handleBackToList}
						onSelectDocument={handleSelectDocument}
						onTargetFolderChange={setTargetFolderName}
						onBrowseFolder={handleBrowseFolder}
						onImport={handleImport}
					/>
				) : null
			}
			header={
				<MarketplaceHeader
					ref={helpButtonRef}
					theme={theme}
					fromCache={fromCache}
					cacheAge={cacheAge}
					isRefreshing={isRefreshing}
					showHelp={showHelp}
					onToggleHelp={() => setShowHelp(!showHelp)}
					onCloseHelp={() => setShowHelp(false)}
					onRefresh={() => refresh()}
					onClose={onClose}
				/>
			}
		>
			<MarketplaceBrowseTab
				theme={theme}
				manifest={manifest}
				categories={categories}
				selectedCategory={selectedCategory}
				onCategoryChange={handleCategoryChange}
				searchQuery={searchQuery}
				onSearchChange={handleSearchChange}
				filteredPlaybooks={filteredPlaybooks}
				compatiblePlaybooks={compatiblePlaybooks}
				incompatiblePlaybooks={incompatiblePlaybooks}
				selectedTileIndex={selectedTileIndex}
				isLoading={isLoading}
				error={error}
				runningVersion={runningVersion}
				onRefresh={() => refresh()}
				onSelectPlaybook={handleSelectPlaybookFromList}
				searchInputRef={searchInputRef}
				gridContainerRef={gridContainerRef}
			/>
		</CatalogBrowserModal>
	);
}
