/**
 * Token Proxy Holdout Aggregation
 *
 * The rows behind the holdout test (`src/shared/local-models/token-proxy-holdout.ts`
 * holds the method and the arithmetic): which conversation a request belongs to,
 * the arm it is in, and whether the request held something to shorten.
 */

import type Database from 'better-sqlite3';
import { asTokenProxyRequestMode } from '../../shared/local-models/token-proxy';
import {
	asProxyHoldoutArm,
	compareProxyHoldout,
	type ProxyHoldoutArm,
	type ProxyHoldoutConversation,
	type ProxyHoldoutResult,
} from '../../shared/local-models/token-proxy-holdout';
import type { ProxyEffectiveMode } from '../../shared/stats-types';
import { getStmt } from './utils';

/**
 * Whether the proxy has carried a conversation before, and the arm it was given.
 * Every request of a conversation carries the same arm, so any row that states one
 * answers for all of them.
 */
export function findRecordedProxyConversation(
	db: Database.Database,
	conversationKey: string
): { seen: boolean; arm: ProxyHoldoutArm | null } {
	const row = getStmt(
		db,
		`
      SELECT COUNT(*) AS requests, MAX(holdout_arm) AS arm
      FROM proxy_requests
      WHERE conversation_key = ?
    `
	).get(conversationKey) as { requests: number; arm: string | null };
	return { seen: Number(row.requests) > 0, arm: asProxyHoldoutArm(row.arm) };
}

interface EnrolledRow {
	route: string;
	effective_mode: string | null;
	holdout_arm: string;
	conversations: number;
}

/** The requests of one conversation that one model answered. */
interface ConversationModelRow {
	conversation_key: string;
	route: string;
	effective_mode: string | null;
	holdout_arm: string;
	provider_model: string | null;
	requests: number;
	input_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	cache_write_1h_tokens: number;
	output_tokens: number;
}

/**
 * One result per provider route and compress mode that has a conversation in the
 * test since `startTime`, most conversations first. A conversation counts from its
 * first request with something to shorten, and only over the requests whose answer
 * named a usage. Its counts are summed for each model, because models differ in
 * price. A cache write the answer did not split counts as a 1-hour one, the kind
 * Claude Code makes.
 */
export function getProxyHoldout(db: Database.Database, startTime: number): ProxyHoldoutResult[] {
	const enrolledRows = getStmt(
		db,
		`
      SELECT route, effective_mode, holdout_arm, COUNT(DISTINCT conversation_key) AS conversations
      FROM proxy_requests
      WHERE started_at >= ? AND holdout_arm IS NOT NULL
      GROUP BY route, effective_mode, holdout_arm
    `
	).all(startTime) as EnrolledRow[];
	if (enrolledRows.length === 0) return [];

	const conversationRows = getStmt(
		db,
		`
      WITH touched AS (
        SELECT conversation_key, route, effective_mode, MIN(started_at) AS since
        FROM proxy_requests
        WHERE started_at >= ? AND holdout_arm IS NOT NULL AND holdout_touched = 1
        GROUP BY conversation_key, route, effective_mode
      )
      SELECT r.conversation_key,
             r.route,
             r.effective_mode,
             r.holdout_arm,
             r.provider_model,
             COUNT(*) AS requests,
             SUM(r.provider_input_tokens) AS input_tokens,
             SUM(r.provider_cache_read_tokens) AS cache_read_tokens,
             SUM(r.provider_cache_write_tokens) AS cache_write_tokens,
             SUM(COALESCE(r.provider_cache_write_1h_tokens, r.provider_cache_write_tokens))
               AS cache_write_1h_tokens,
             SUM(r.provider_output_tokens) AS output_tokens
      FROM touched t
      JOIN proxy_requests r
        ON r.conversation_key = t.conversation_key
       AND r.route = t.route
       AND r.effective_mode = t.effective_mode
       AND r.started_at >= t.since
      WHERE r.holdout_arm IS NOT NULL AND r.provider_input_tokens IS NOT NULL
      GROUP BY r.conversation_key, r.route, r.effective_mode, r.holdout_arm, r.provider_model
    `
	).all(startTime) as ConversationModelRow[];

	interface Group {
		route: string;
		mode: ProxyEffectiveMode;
		enrolled: Record<ProxyHoldoutArm, number>;
		conversations: Map<string, ProxyHoldoutConversation>;
	}
	const groups = new Map<string, Group>();
	// Open text in the table: a mode or an arm another build wrote joins no group.
	const locate = (row: {
		route: string;
		effective_mode: string | null;
		holdout_arm: string;
	}): { group: Group; arm: ProxyHoldoutArm } | null => {
		const mode = asTokenProxyRequestMode(row.effective_mode);
		const arm = asProxyHoldoutArm(row.holdout_arm);
		if (!mode || !arm) return null;
		const id = `${row.route}\n${mode}`;
		let group = groups.get(id);
		if (!group) {
			group = {
				route: row.route,
				mode,
				enrolled: { compressed: 0, 'held-out': 0 },
				conversations: new Map(),
			};
			groups.set(id, group);
		}
		return { group, arm };
	};

	for (const row of enrolledRows) {
		const at = locate(row);
		if (at) at.group.enrolled[at.arm] = Number(row.conversations);
	}
	for (const row of conversationRows) {
		const at = locate(row);
		if (!at) continue;
		const id = `${at.arm}\n${row.conversation_key}`;
		let conversation = at.group.conversations.get(id);
		if (!conversation) {
			conversation = { arm: at.arm, usage: [] };
			at.group.conversations.set(id, conversation);
		}
		conversation.usage.push({
			model: row.provider_model,
			requests: Number(row.requests),
			inputTokens: Number(row.input_tokens),
			cacheReadTokens: Number(row.cache_read_tokens),
			cacheWriteTokens: Number(row.cache_write_tokens),
			cacheWrite1hTokens: Number(row.cache_write_1h_tokens),
			outputTokens: Number(row.output_tokens),
		});
	}

	const size = ({ arms }: ProxyHoldoutResult): number =>
		arms.compressed.enrolled + arms['held-out'].enrolled;
	return [...groups.values()]
		.map((group) =>
			compareProxyHoldout({ ...group, conversations: [...group.conversations.values()] })
		)
		.sort((a, b) => size(b) - size(a) || a.route.localeCompare(b.route));
}
