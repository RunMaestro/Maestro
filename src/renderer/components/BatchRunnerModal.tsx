import { lazy, Suspense } from 'react';
import type { BatchRunnerModalProps } from './BatchRunnerModalContent';

// Re-export pure batch helpers so legacy callers importing them from
// BatchRunnerModal never pull the heavy modal implementation into the main chunk.
export {
	DEFAULT_BATCH_PROMPT,
	validateAgentPromptHasTaskReference,
} from '../hooks/batch/batchUtils';
export type { BatchRunnerModalProps };

const BatchRunnerModalContent = lazy(() =>
	import('./BatchRunnerModalContent').then((m) => ({ default: m.BatchRunnerModalContent }))
);

export function BatchRunnerModal(props: BatchRunnerModalProps) {
	return (
		<Suspense fallback={null}>
			<BatchRunnerModalContent {...props} />
		</Suspense>
	);
}
