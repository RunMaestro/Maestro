import { WebSocket } from 'ws';

export const WEB_CLIENT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/**
 * Solicited replies (`priority` sends) queued behind a transfer on a chunked
 * socket. Chunk ACKs pace them and CHUNK_ACK_TIMEOUT_MS drops a reader that
 * stops acknowledging, so they do not share the 8 MiB backlog meant for
 * unsolicited broadcasts: a client's first reads (bootstrap plus the Federation
 * snapshot) together exceed it on a large host (#2411).
 */
export const WEB_CLIENT_MAX_QUEUED_REPLY_BYTES = 64 * 1024 * 1024;
export const WEB_CLIENT_CHUNK_SIZE = 65_536;
export const WEB_CLIENT_CHUNK_WINDOW_BYTES = 512 * 1024;
export const CHUNK_ACK_TIMEOUT_MS = 45_000;
const closing = new WeakSet<WebSocket>();
const FRAGMENT_CHARACTERS = 256 * 1024;
const FRAGMENT_BURST = 16;

/** Split wire text into chunks without splitting UTF-16 surrogate pairs. */
function* chunkSocketText(text: string, maxChars = WEB_CLIENT_CHUNK_SIZE): Generator<string> {
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + maxChars, text.length);
		if (
			end < text.length &&
			text.charCodeAt(end - 1) >= 0xd800 &&
			text.charCodeAt(end - 1) <= 0xdbff &&
			text.charCodeAt(end) >= 0xdc00 &&
			text.charCodeAt(end) <= 0xdfff
		) {
			end--;
		}
		yield text.slice(start, end);
		start = end;
	}
}

export interface SendBoundedOptions {
	priority?: boolean;
	/** Optional explicit permessage-deflate hint (`false` skips zlib; `true` skips prefix sniffing). */
	compress?: boolean;
}

const COMPRESSION_SNIFF_MIN_BYTES = 1024;
const COMPRESSION_SNIFF_PREFIX_CHARS = 512;
const COMPRESSED_IMAGE_DATA_URL_PREFIX_RE = /data:image\/(?:jpeg|jpg|png|webp|gif|avif);base64,/i;

/**
 * Skip per-message zlib deflation on already-compressed image frames using an O(1)
 * bounded prefix check gated on the permessage-deflate size threshold.
 */
function shouldSkipCompression(data: string, bytes: number): boolean {
	if (bytes < COMPRESSION_SNIFF_MIN_BYTES) return false;
	const prefix =
		data.length > COMPRESSION_SNIFF_PREFIX_CHARS
			? data.slice(0, COMPRESSION_SNIFF_PREFIX_CHARS)
			: data;
	return COMPRESSED_IMAGE_DATA_URL_PREFIX_RE.test(prefix);
}

interface PendingMessage {
	data: string;
	bytes: number;
	offset: number;
	compress?: boolean;
	/** Counted against `replyQueuedBytes`, not the broadcast backlog. */
	reply?: boolean;
	chunks?: Generator<string>;
	nextChunk?: string;
	finished?: boolean;
}
interface UnacknowledgedChunk {
	end: number;
	bytes: number;
	sentAt: number;
}
interface FragmentedOutput {
	current?: PendingMessage;
	queue: PendingMessage[];
	normalQueuedBytes: number;
	oversizedQueued: number;
	replyQueuedBytes: number;
	writePending?: boolean;
	continuation?: ReturnType<typeof setImmediate>;
	burst: number;
	acknowledgedOffset: number;
	unacknowledged: UnacknowledgedChunk[];
	unacknowledgedBytes: number;
	ackDeadline?: ReturnType<typeof setTimeout>;
}
const fragmented = new WeakMap<WebSocket, FragmentedOutput>();
const chunked = new WeakSet<WebSocket>();

/** Opt-in only: existing browser bundles and CLI clients retain native framing. */
export function enableWebSocketChunks(socket: WebSocket): void {
	chunked.add(socket);
}

/** Accept cumulative acknowledgements only at sent, complete chunk boundaries. */
export function acknowledgeWebSocketChunk(socket: WebSocket, offset: unknown): void {
	const output = fragmented.get(socket);
	if (!output || !Number.isSafeInteger(offset) || (offset as number) <= output.acknowledgedOffset)
		return;
	const index = output.unacknowledged.findIndex((chunk) => chunk.end === offset);
	if (index < 0) return;
	for (const chunk of output.unacknowledged.splice(0, index + 1))
		output.unacknowledgedBytes -= chunk.bytes;
	output.acknowledgedOffset = offset as number;
	armChunkDeadline(socket, output);
	sendFragment(socket, output);
}

/** Partial progress must not renew the age of data that is still unconfirmed. */
function armChunkDeadline(socket: WebSocket, output: FragmentedOutput): void {
	clearTimeout(output.ackDeadline);
	output.ackDeadline = undefined;
	const oldest = output.unacknowledged[0];
	if (!oldest) return;
	const remaining = Math.max(0, oldest.sentAt + CHUNK_ACK_TIMEOUT_MS - Date.now());
	output.ackDeadline = setTimeout(() => disconnectSlowClient(socket), remaining);
	output.ackDeadline.unref();
}

function sendFragment(socket: WebSocket, output: FragmentedOutput): void {
	const current = output.current;
	if (
		!current ||
		fragmented.get(socket) !== output ||
		socket.readyState !== WebSocket.OPEN ||
		closing.has(socket) ||
		output.writePending ||
		output.continuation
	)
		return;
	// ACKs and write completions share one continuation; neither may bypass it.
	if (output.burst >= FRAGMENT_BURST) {
		output.continuation = setImmediate(() => {
			output.continuation = undefined;
			output.burst = 0;
			if (fragmented.get(socket) === output) sendFragment(socket, output);
		});
		return;
	}
	if (current.finished) {
		if (output.unacknowledged.length > 0) return;
		output.current = output.queue.shift();
		if (output.current?.reply) output.replyQueuedBytes -= output.current.bytes;
		else if (output.current) {
			if (output.current.bytes > WEB_CLIENT_MAX_BUFFERED_BYTES) output.oversizedQueued--;
			else output.normalQueuedBytes -= output.current.bytes;
		}
		output.acknowledgedOffset = 0;
		sendFragment(socket, output);
		return;
	}
	const applicationChunks = chunked.has(socket) && current.bytes > WEB_CLIENT_CHUNK_SIZE;
	let end: number;
	let fragment: string;
	if (applicationChunks) {
		current.chunks ??= chunkSocketText(current.data);
		fragment = current.nextChunk ?? (current.chunks.next().value as string);
		end = current.offset + fragment.length;
	} else {
		end = Math.min(current.offset + FRAGMENT_CHARACTERS, current.data.length);
		// Each native fragment is encoded separately; preserve surrogate pairs.
		if (end < current.data.length) {
			const last = current.data.charCodeAt(end - 1);
			if (last >= 0xd800 && last <= 0xdbff) end--;
		}
		fragment = current.data.slice(current.offset, end);
	}
	const fin = end === current.data.length;
	// A browser emits no message event for native continuation frames until FIN.
	// Complete envelopes make real transfer progress visible to its heartbeat.
	const wireData = applicationChunks
		? JSON.stringify({
				type: 'bridge.chunk',
				data: fragment,
				offset: current.offset,
				total: current.data.length,
				final: fin,
			})
		: fragment;
	const wireBytes = Buffer.byteLength(wireData);
	if (
		applicationChunks &&
		output.unacknowledged.length > 0 &&
		output.unacknowledgedBytes + wireBytes > WEB_CLIENT_CHUNK_WINDOW_BYTES
	) {
		current.nextChunk = fragment;
		return;
	}
	current.nextChunk = undefined;
	if ((socket.bufferedAmount ?? 0) > WEB_CLIENT_MAX_BUFFERED_BYTES - wireBytes) {
		disconnectSlowClient(socket);
		return;
	}
	current.offset = end;
	current.finished = fin;
	output.writePending = true;
	output.burst++;
	if (applicationChunks) {
		output.unacknowledged.push({ end, bytes: wireBytes, sentAt: Date.now() });
		output.unacknowledgedBytes += wireBytes;
		if (output.unacknowledged.length === 1) armChunkDeadline(socket, output);
	}
	try {
		const sendOptions =
			current.compress === false
				? { fin: applicationChunks || fin, binary: false, compress: false }
				: { fin: applicationChunks || fin, binary: false };
		socket.send(wireData, sendOptions, (error) => {
			output.writePending = false;
			if (error) {
				disconnectSlowClient(socket);
				return;
			}
			sendFragment(socket, output);
		});
	} catch {
		disconnectSlowClient(socket);
	}
}

function disconnectSlowClient(socket: WebSocket): void {
	if (closing.has(socket)) return;
	closing.add(socket);
	clearTimeout(fragmented.get(socket)?.ackDeadline);
	clearImmediate(fragmented.get(socket)?.continuation);
	fragmented.delete(socket);
	try {
		socket.close(1013, 'Client output backlog exceeded; reconnect to resynchronize');
	} catch {
		socket.terminate();
		return;
	}
	// A peer that stopped reading cannot complete the close handshake either.
	const timer = setTimeout(() => socket.terminate(), 1000);
	timer.unref();
	socket.once('close', () => clearTimeout(timer));
}

/** Bound queued output, not supported result sizes. Native fragments preserve the wire protocol. */
export function sendBounded(
	socket: WebSocket,
	data: string,
	bytes = Buffer.byteLength(data),
	priorityOrOptions: boolean | SendBoundedOptions = false
): boolean {
	if (socket.readyState !== WebSocket.OPEN || closing.has(socket)) return false;
	const priority =
		typeof priorityOrOptions === 'boolean'
			? priorityOrOptions
			: priorityOrOptions.priority === true;
	const compressHint =
		typeof priorityOrOptions === 'boolean' ? undefined : priorityOrOptions.compress;
	let output = fragmented.get(socket);
	const compress =
		compressHint !== undefined
			? compressHint
				? undefined
				: false
			: shouldSkipCompression(data, bytes)
				? false
				: undefined;
	// Only small replies/control packets may pass a chunked transfer. Events
	// retain their original order and sequence; legacy native fragments cannot
	// be interleaved with another data message at all.
	const interleave = chunked.has(socket) && priority && bytes <= WEB_CLIENT_CHUNK_SIZE;
	if (output?.current && !interleave) {
		const buffered = socket.bufferedAmount ?? 0;
		if (chunked.has(socket) && priority) {
			if (output.replyQueuedBytes + buffered > WEB_CLIENT_MAX_QUEUED_REPLY_BYTES - bytes) {
				disconnectSlowClient(socket);
				return false;
			}
			output.queue.push({ data, bytes, offset: 0, compress, reply: true });
			output.replyQueuedBytes += bytes;
			return true;
		}
		if (bytes > WEB_CLIENT_MAX_BUFFERED_BYTES) {
			// Only chunked sockets enforce CHUNK_ACK_TIMEOUT_MS on active transfers; legacy
			// sockets keep the strict 8 MiB ceiling so a stalled peer cannot pin >8 MiB.
			if (
				!chunked.has(socket) ||
				output.oversizedQueued >= 1 ||
				buffered >= WEB_CLIENT_MAX_BUFFERED_BYTES
			) {
				disconnectSlowClient(socket);
				return false;
			}
			output.queue.push({ data, bytes, offset: 0, compress });
			output.oversizedQueued++;
			return true;
		}
		if (output.normalQueuedBytes + buffered > WEB_CLIENT_MAX_BUFFERED_BYTES - bytes) {
			disconnectSlowClient(socket);
			return false;
		}
		output.queue.push({ data, bytes, offset: 0, compress });
		output.normalQueuedBytes += bytes;
		return true;
	}
	if (bytes > (chunked.has(socket) ? WEB_CLIENT_CHUNK_SIZE : WEB_CLIENT_MAX_BUFFERED_BYTES)) {
		if (!output) {
			output = {
				queue: [],
				burst: 0,
				normalQueuedBytes: 0,
				oversizedQueued: 0,
				replyQueuedBytes: 0,
				acknowledgedOffset: 0,
				unacknowledged: [],
				unacknowledgedBytes: 0,
			};
			fragmented.set(socket, output);
			socket.once('close', () => {
				clearTimeout(fragmented.get(socket)?.ackDeadline);
				clearImmediate(fragmented.get(socket)?.continuation);
				fragmented.delete(socket);
			});
		}
		// Keep one result, a bounded backlog behind it and a bounded wire window.
		output.current = { data, bytes, offset: 0, compress };
		sendFragment(socket, output);
		return !closing.has(socket);
	}
	if ((socket.bufferedAmount ?? 0) > WEB_CLIENT_MAX_BUFFERED_BYTES - bytes) {
		disconnectSlowClient(socket);
		return false;
	}
	try {
		if (compress === false) {
			socket.send(data, { compress: false });
		} else {
			socket.send(data);
		}
		return true;
	} catch {
		disconnectSlowClient(socket);
		return false;
	}
}
