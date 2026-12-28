import crypto from 'node:crypto';
import { BoundedTtlCache } from './memory-http-common';

export interface QueryEmbeddingSpace {
	embeddingSpace: string;
	model: string;
	revision: string;
	tokenizerRevision: string;
	dtype: string;
	device: string;
	pooling: string;
	normalize: boolean;
	dimensions: number;
	queryPrefix: string;
}

/** Process-local, bounded LRU. Retains digests, never query text; callers own their vectors. */
export class QueryEmbeddingCache {
	private readonly cache: BoundedTtlCache<Float32Array>;
	constructor(capacity = 128, ttlMs = 300_000, now: () => number = Date.now) {
		this.cache = new BoundedTtlCache<Float32Array>(
			capacity,
			ttlMs,
			now,
			'Invalid query embedding cache bounds'
		);
	}
	invalidate(): void {
		this.cache.invalidate();
	}
	get(
		text: string,
		space: QueryEmbeddingSpace,
		load: () => Promise<Float32Array>
	): Promise<Float32Array> {
		const { dimensions, embeddingSpace } = space;
		const key = crypto
			.createHash('sha256')
			.update(
				JSON.stringify([
					space.embeddingSpace,
					space.model,
					space.revision,
					space.tokenizerRevision,
					space.dtype,
					space.device,
					space.pooling,
					space.normalize,
					space.dimensions,
					space.queryPrefix,
				])
			)
			.update('\0')
			.update(text)
			.digest('hex');
		return this.cache.getOrLoad(key, load, {
			clone: (vector) => vector.slice(),
			invalidatedMessage: 'Query embedding invalidated during encoding',
			validate: (vector) => {
				if (vector.length !== dimensions || vector.some((value) => !Number.isFinite(value)))
					throw new Error('Invalid query embedding from ' + embeddingSpace);
			},
		});
	}
}
