/** Auto Drive's decision (maestro-lib) on this app's own models and filters. */

import {
	evaluateAutoDrive as evaluate,
	type AutoDriveDecision,
	type AutoDriveRequest,
} from '../../shared/maestro-lib/auto-drive/evaluate';
import { helperModels } from '../local-models/helper-answer';
import type { ProviderAnswerDependencies } from '../local-models/provider-answer';
import { getAutoDriveFilters } from './filter-store';

export type { AutoDriveDecision, AutoDriveRequest };

export function evaluateAutoDrive(
	request: AutoDriveRequest,
	deps: ProviderAnswerDependencies
): Promise<AutoDriveDecision> {
	return evaluate(request, { filters: getAutoDriveFilters(), models: helperModels(deps) });
}
