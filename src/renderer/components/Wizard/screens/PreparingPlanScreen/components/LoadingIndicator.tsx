import { useEffect, useState } from 'react';
import type { Theme, ToolType } from '../../../../../types';
import type { CreatedFileInfo } from '../types';
import { countCreatedFileTasks } from '../utils/createdFiles';
import { PlannerModelBar } from '../../../shared/PlannerModelBar';
import { DocumentGenerationProgress } from '../../../shared/DocumentGenerationProgress';
import { AustinFactTypewriter } from './AustinFactTypewriter';
import { CreatedFilesList } from './CreatedFilesList';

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
	const [elapsedMs, setElapsedMs] = useState(0);

	useEffect(() => {
		if (!startTime) return;

		setElapsedMs(Date.now() - startTime);
		const interval = setInterval(() => {
			setElapsedMs(Date.now() - startTime);
		}, 1000);

		return () => clearInterval(interval);
	}, [startTime]);

	return (
		<div className="flex-1 flex flex-col p-6 items-center justify-center">
			<div className="flex flex-col items-center">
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
