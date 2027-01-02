import type { ChildProcess } from 'child_process';
import { createRemoteStartFilter } from '../../launch/ssh-protocol-start';

export interface AcpByteStream {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
}

/**
 * How much agent output may wait to be read. The reader falls behind an agent that floods
 * stdout and does not read the replies, and what waits would otherwise grow without a limit.
 */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;

/**
 * Bridge startTurn's UTF-8 Node streams to ACP's byte-oriented web streams.
 * `startTurn` calls setEncoding('utf8'), so Readable.toWeb alone would feed
 * strings into ACP's Uint8Array line buffer and fail on the first frame.
 *
 * `overSsh` is for a child that is an ssh process: what the remote's login shell printed
 * before the agent began is left out.
 */
export function acpStdioStream(child: ChildProcess, overSsh = false): AcpByteStream {
	const stdout = child.stdout;
	const stdin = child.stdin;
	if (!stdout || !stdin) throw new Error('ACP child requires piped stdin and stdout');
	const encoder = new TextEncoder();
	const agentOutput = overSsh ? createRemoteStartFilter() : undefined;
	let exited = false;
	// The process counts as closed only when its output is read to the end. What is left in the
	// pipe is small, so it is taken in whether or not there is room.
	child.once('exit', () => {
		exited = true;
		stdout.resume();
	});
	const readable = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				const onData = (received: unknown) => {
					const chunk = agentOutput ? agentOutput(String(received)) : received;
					if (chunk === '') return;
					try {
						controller.enqueue(
							typeof chunk === 'string' ? encoder.encode(chunk) : (chunk as Uint8Array)
						);
					} catch (error) {
						controller.error(error);
						return;
					}
					if (!exited && (controller.desiredSize ?? 1) <= 0) stdout.pause();
				};
				const onEnd = () => controller.close();
				const onError = (error: Error) => controller.error(error);
				// Its end is not told again, and a request would wait for an answer until its limit.
				if (stdout.readableEnded || stdout.destroyed) return onEnd();
				stdout.on('data', onData);
				stdout.once('end', onEnd);
				stdout.once('error', onError);
			},
			pull() {
				// Asked for only while there is room again.
				if (stdout.isPaused()) stdout.resume();
			},
			cancel() {
				stdout.destroy();
			},
		},
		new ByteLengthQueuingStrategy({ highWaterMark: MAX_WAITING_BYTES })
	);
	const writable = new WritableStream<Uint8Array>({
		async write(chunk) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
			await promise;
		},
		close() {
			stdin.end();
		},
		abort() {
			stdin.destroy();
		},
	});
	return { readable, writable };
}
