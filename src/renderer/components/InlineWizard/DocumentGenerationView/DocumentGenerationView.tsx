import { useMemo } from 'react';
import { AustinFactTypewriter } from '../../Wizard/shared/AustinFactTypewriter';
import { CreatedFilesList, type CreatedFileItem } from '../../Wizard/shared/CreatedFilesList';
import { useElapsedGenerationTime } from '../../Wizard/shared/useElapsedGenerationTime';
import { EmptyGenerationState, GenerationActions, GenerationStatus } from './components';
import type { DocumentGenerationViewProps } from './types';
import { countTasks, countTotalTasks, extractDocumentDescription } from './utils/documentStats';

export function DocumentGenerationView({
	theme,
	documents,
	currentDocumentIndex: _currentDocumentIndex,
	isGenerating,
	streamingContent: _streamingContent,
	onComplete,
	onCompleteAndStartAutoRun,
	onDocumentSelect: _onDocumentSelect,
	folderPath: _folderPath,
	onContentChange: _onContentChange,
	progressMessage: _progressMessage,
	currentGeneratingIndex: _currentGeneratingIndex,
	totalDocuments: _totalDocuments,
	onCancel,
	subfolderName,
	startedAt,
}: DocumentGenerationViewProps): JSX.Element {
	const totalTasks = countTotalTasks(documents);
	const elapsedMs = useElapsedGenerationTime(isGenerating, startedAt);
	const isComplete = !isGenerating && documents.length > 0;
	const createdFiles = useMemo<CreatedFileItem[]>(
		() =>
			documents.map((doc) => ({
				key: doc.filename,
				filename: doc.filename,
				size: new Blob([doc.content]).size,
				taskCount: countTasks(doc.content),
				description: extractDocumentDescription(doc.content),
			})),
		[documents]
	);

	if (!isGenerating && documents.length === 0) {
		return <EmptyGenerationState theme={theme} onCancel={onCancel} />;
	}

	return (
		<div
			className="flex flex-col h-full items-center p-6 phone:p-4 overflow-y-auto"
			style={{ backgroundColor: theme.colors.bgMain }}
		>
			<div className="flex flex-col items-center w-full my-auto">
				<GenerationStatus
					theme={theme}
					isComplete={isComplete}
					totalTasks={totalTasks}
					elapsedMs={elapsedMs}
					subfolderName={subfolderName}
				/>

				<CreatedFilesList files={createdFiles} theme={theme} />

				{isComplete ? (
					<GenerationActions
						theme={theme}
						documentsLength={documents.length}
						onComplete={onComplete}
						onCompleteAndStartAutoRun={onCompleteAndStartAutoRun}
					/>
				) : (
					<>
						{onCancel && (
							<button
								type="button"
								onClick={() => onCancel()}
								className="mt-4 px-4 py-2 text-sm rounded transition-colors hover:opacity-80"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textDim,
									border: `1px solid ${theme.colors.border}`,
								}}
							>
								Cancel
							</button>
						)}

						<div className="mt-8">
							<AustinFactTypewriter theme={theme} variant="compact" isVisible={true} centered />
						</div>
					</>
				)}
			</div>

			<style>{`
				@keyframes fadeSlideIn {
					from {
						opacity: 0;
						transform: translateY(-8px);
					}
					to {
						opacity: 1;
						transform: translateY(0);
					}
				}

				@keyframes bounce-dot {
					0%, 100% {
						transform: translateY(0);
					}
					50% {
						transform: translateY(-6px);
					}
				}
			`}</style>
		</div>
	);
}
