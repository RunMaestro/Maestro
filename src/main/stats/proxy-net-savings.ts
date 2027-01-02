/**
 * Token Proxy Net Savings Query
 *
 * The rows behind the net savings of the token proxy
 * (`src/shared/local-models/token-proxy-savings.ts` holds the method and the
 * arithmetic). Part of `getProxyRequestUsage()`, so the app and the CLI cannot
 * disagree.
 */

import type Database from 'better-sqlite3';
import {
	PROXY_MAX_CACHE_LIFETIME_MS,
	sumProxyNetSavings,
	type ProxyNetSavings,
	type ProxySavingsRequest,
} from '../../shared/local-models/token-proxy-savings';
import { getStmt } from './utils';

interface MeasuredRow {
	conversation_key: string;
	route: string;
	provider_model: string | null;
	started_at: number;
	input_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	cache_write_1h_tokens: number | null;
	output_tokens: number;
	tokens_not_sent: number;
	tokens_in_new_blocks: number;
}

function toRequest(row: MeasuredRow, startTime: number): ProxySavingsRequest {
	return {
		conversationKey: row.conversation_key,
		route: row.route,
		model: row.provider_model,
		startedAt: Number(row.started_at),
		inputTokens: Number(row.input_tokens),
		cacheReadTokens: Number(row.cache_read_tokens),
		cacheWriteTokens: Number(row.cache_write_tokens),
		cacheWrite1hTokens:
			row.cache_write_1h_tokens === null ? null : Number(row.cache_write_1h_tokens),
		outputTokens: Number(row.output_tokens),
		tokensNotSent: Number(row.tokens_not_sent),
		tokensInNewBlocks: Number(row.tokens_in_new_blocks),
		counted: Number(row.started_at) >= startTime,
	};
}

/**
 * The net savings of the requests carried since `startTime`. A request is measured
 * when its row names its conversation (since migration v29) and the provider's
 * counts. A shortened request that a background target answered cost the provider
 * nothing, so it is in neither group.
 */
export function getProxyNetSavings(db: Database.Database, startTime: number): ProxyNetSavings {
	// The first requests of the range follow ones before it, as long as a cache lives.
	const rows = getStmt(
		db,
		`
      SELECT conversation_key,
             route,
             provider_model,
             started_at,
             provider_input_tokens AS input_tokens,
             provider_cache_read_tokens AS cache_read_tokens,
             provider_cache_write_tokens AS cache_write_tokens,
             provider_cache_write_1h_tokens AS cache_write_1h_tokens,
             provider_output_tokens AS output_tokens,
             MAX(0, COALESCE(original_tokens - sent_tokens, 0)) AS tokens_not_sent,
             CASE WHEN json_valid(new_blocks) THEN (
               SELECT COALESCE(SUM(
                 json_extract(value, '$.originalTokens') - json_extract(value, '$.compressedTokens')
               ), 0)
               FROM json_each(new_blocks)
             ) ELSE 0 END AS tokens_in_new_blocks
      FROM proxy_requests
      WHERE started_at >= ? - ${PROXY_MAX_CACHE_LIFETIME_MS}
        AND conversation_key IS NOT NULL
        AND provider_input_tokens IS NOT NULL
      ORDER BY conversation_key, started_at
    `
	).all(startTime) as MeasuredRow[];

	const notMeasured = getStmt(
		db,
		`
      SELECT COUNT(*) AS requests,
             COALESCE(SUM(original_tokens - sent_tokens), 0) AS tokens_not_sent
      FROM proxy_requests
      WHERE started_at >= ?
        AND original_tokens > sent_tokens
        AND routed_to IS NULL
        AND (conversation_key IS NULL OR provider_input_tokens IS NULL)
    `
	).get(startTime) as { requests: number; tokens_not_sent: number };

	return sumProxyNetSavings(
		rows.map((row) => toRequest(row, startTime)),
		{
			requests: Number(notMeasured.requests),
			tokensNotSent: Number(notMeasured.tokens_not_sent),
		}
	);
}
