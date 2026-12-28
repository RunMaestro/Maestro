/**
 * The models a machine can bring to the Maestro Pool: installed catalog models of
 * the kinds the pool runs, each with one digest over its files. Both sides use
 * this, so "the same model" means one thing: the same catalog id AND the same bytes.
 */

import { createHash } from 'crypto';

import { allLocalModels, getLocalModel } from '../../../shared/local-models/model-catalog';
import { POOL_MODEL_KINDS } from '../../../shared/local-models/pool';
import type { LocalModelEntry, LocalModelKind } from '../../../shared/local-models/types';
import { isInstalled } from '../model-store';

export interface PoolModel {
	id: string;
	name: string;
	kind: LocalModelKind;
	digest: string;
}

/** The files are pinned by hash in the catalog, so nothing is read from disk here. */
function modelDigest(entry: LocalModelEntry): string {
	const files = entry.files.map(({ path, sha256 }) => `${path}:${sha256}`).sort();
	return createHash('sha256').update(files.join('\n')).digest('hex');
}

/** A catalog model as the pool names it, installed or not. Null for a model the pool does not run. */
export function poolModel(modelId: string): PoolModel | null {
	const entry = getLocalModel(modelId);
	if (!entry || !POOL_MODEL_KINDS.includes(entry.kind)) return null;
	return { id: entry.id, name: entry.displayName, kind: entry.kind, digest: modelDigest(entry) };
}

export async function installedPoolModels(): Promise<PoolModel[]> {
	const models: PoolModel[] = [];
	for (const entry of allLocalModels()) {
		const model = poolModel(entry.id);
		if (model && (await isInstalled(model.id))) models.push(model);
	}
	return models;
}
