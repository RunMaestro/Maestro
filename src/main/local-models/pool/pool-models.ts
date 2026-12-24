/**
 * The models a machine can bring to the Maestro Pool: installed catalog text
 * models, each with the digest of its file. Both sides use this, so "the same
 * model" means one thing: the same catalog id AND the same bytes.
 */

import {
	allLocalModels,
	getLocalModel,
	localModelGgufFile,
} from '../../../shared/local-models/model-catalog';
import { isInstalled } from '../model-store';

export interface PoolModel {
	id: string;
	name: string;
	digest: string;
}

/** A catalog text model as the pool names it, installed or not. Null for any other model. */
export function poolModel(modelId: string): PoolModel | null {
	const entry = getLocalModel(modelId);
	const file = entry && localModelGgufFile(entry);
	return file ? { id: entry.id, name: entry.displayName, digest: file.sha256 } : null;
}

export async function installedPoolModels(): Promise<PoolModel[]> {
	const models: PoolModel[] = [];
	for (const entry of allLocalModels()) {
		const model = poolModel(entry.id);
		if (model && (await isInstalled(model.id))) models.push(model);
	}
	return models;
}
