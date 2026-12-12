import type { Theme } from '../../../../types';
import { DocumentGenerationProgress } from '../../../Wizard/shared/DocumentGenerationProgress';

interface GenerationStatusProps {
	theme: Theme;
	isComplete: boolean;
	totalTasks: number;
	elapsedMs: number;
	subfolderName?: string;
}

export function GenerationStatus({
	theme,
	isComplete,
	totalTasks,
	elapsedMs,
	subfolderName,
}: GenerationStatusProps): JSX.Element {
	return (
		<DocumentGenerationProgress
			theme={theme}
			isComplete={isComplete}
			title={isComplete ? 'Documentation generation complete.' : 'Generating Auto Run Documents...'}
			subtitle={
				isComplete ? (
					<>
						Available under{' '}
						<span style={{ color: theme.colors.accent, fontWeight: 500 }}>
							{subfolderName || '.maestro/playbooks'}/
						</span>
					</>
				) : undefined
			}
			totalTasks={totalTasks}
			elapsedMs={elapsedMs}
		/>
	);
}
