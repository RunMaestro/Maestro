import { getBasename } from '../../../../shared/formatters';
import type { PipelineEdge } from '../../../../shared/cue-pipeline-types';

/** One thing a connection says about its subscription, for the canvas and the panel. */
export interface EdgeStateLabel {
	kind: 'paused' | 'autorun';
	label: string;
	title: string;
}

/**
 * What a subscription is that its graph shape does not say: paused, or an Auto
 * Run action. Read only: the editor shows both and writes them back as loaded.
 */
export function edgeStateLabels(edge: Pick<PipelineEdge, 'carried' | 'autoRun'>): EdgeStateLabel[] {
	const labels: EdgeStateLabel[] = [];
	if (edge.carried?.enabled === false) {
		labels.push({
			kind: 'paused',
			label: 'Paused',
			title: 'This subscription is paused (enabled: false). It does not run.',
		});
	}
	if (edge.autoRun) {
		const documents = edge.autoRun.documents.map((doc) => getBasename(doc)).join(', ');
		labels.push({
			kind: 'autorun',
			label: 'Auto Run',
			title: `Starts an Auto Run: ${documents || 'no documents'}`,
		});
	}
	return labels;
}
