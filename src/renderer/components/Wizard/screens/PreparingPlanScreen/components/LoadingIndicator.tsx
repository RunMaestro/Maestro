import type { Theme, ToolType } from '../../../../../types';
import type { CreatedFileInfo } from '../types';
import { countCreatedFileTasks } from '../utils/createdFiles';
import { PlannerModelBar } from '../../../shared/PlannerModelBar';
import { DocumentGenerationProgress } from '../../../shared/DocumentGenerationProgress';
import { AustinFactTypewriter } from '../../../shared/AustinFactTypewriter';
import { CreatedFilesList } from '../../../shared/CreatedFilesList';
import { useElapsedGenerationTime } from '../../../shared/useElapsedGenerationTime';

export function LoadingIndicator({
	message,
	theme,
	createdFiles = [],
	startTime,
	selectedAgent,
	effectiveModel,
}: {
	message: string;
	theme: Theme;
	createdFiles?: CreatedFileInfo[];
	startTime?: number;
	selectedAgent: ToolType | null;
	/** Model writing the playbook, shown so the bill is never a surprise. */
	effectiveModel: string | null;
}): JSX.Element {
	const totalTasks = countCreatedFileTasks(createdFiles);
	const elapsedMs = useElapsedGenerationTime(Boolean(startTime), startTime, false);

	return (
		<div className="flex-1 min-h-0 flex flex-col p-6 phone:p-4 items-center overflow-y-auto">
			<div className="flex flex-col items-center w-full my-auto">
				<DocumentGenerationProgress
					theme={theme}
					title={message}
					totalTasks={totalTasks}
					elapsedMs={startTime ? elapsedMs : 0}
					afterSubtitle={
						<div className="mt-2">
							<PlannerModelBar
								theme={theme}
								selectedAgent={selectedAgent}
								effectiveModel={effectiveModel}
								topTierModel={null}
							/>
						</div>
					}
				/>

				<CreatedFilesList files={createdFiles} theme={theme} />
				<AustinFactTypewriter theme={theme} />
			</div>

			<style>{`
        @keyframes bounce-dot {
          0%, 100% {
            transform: translateY(0);
          }
          50% {
            transform: translateY(-6px);
          }
        }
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
      `}</style>
		</div>
	);
}
