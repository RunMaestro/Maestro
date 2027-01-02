/**
 * The app side of an ONNX host process.
 *
 * Why the graphs live outside the app is written at the top of
 * `onnx-host-entry.ts`. Three things follow from it here:
 *
 *   - **One host per loaded model.** A model that takes its host down takes no
 *     other model with it, and ending the host hands all of its memory back.
 *   - **A host that dies fails only the calls in flight.** The next call starts
 *     a fresh one and opens the same graph again, so no owner has to notice. A
 *     graph carries no state between runs, which is what makes that safe.
 *   - **A host that keeps dying rests.** After {@link MAX_DEATHS_IN_A_ROW} with
 *     no answer in between, calls are refused for {@link HOST_REST_MS}. The wake
 *     word asks every 80 ms and must not start a process each time.
 */

import type { ChildProcess } from 'child_process';
import * as path from 'path';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { forkNodeChild } from '../../utils/worker-isolation';
import { LocalModelError } from '../errors';
import { loadLocalRuntime } from './load-runtime';
import { nativeRuntimeImportSpecifier } from './native-loader';
import type { OnnxHostCall, OnnxHostRequest, OnnxHostResponse } from './onnx-host-protocol';
import type { OnnxModule, OnnxSession, OnnxSessionOptions, OnnxTensor } from './onnx-types';

const LOG_CONTEXT = 'LocalModels';

export const MAX_DEATHS_IN_A_ROW = 3;
export const HOST_REST_MS = 60_000;

/**
 * ONNX Runtime for one model: every graph opened through the returned module
 * shares one host process, which ends when the last of them is released.
 *
 * The runtime is still loaded in main first, where the core loader validates it
 * and explains a failure. Main never opens a graph with it.
 */
export async function loadOnnxHostRuntime(consumerId: string): Promise<OnnxModule> {
	const ort = await loadLocalRuntime<OnnxModule>('onnx', consumerId);
	const runtimeEntry = await nativeRuntimeImportSpecifier('onnx');
	const host = new OnnxHost(consumerId);
	return {
		Tensor: ort.Tensor,
		InferenceSession: {
			create: (modelPath, options) => OnnxHostSession.open(host, runtimeEntry, modelPath, options),
		},
	};
}

interface PendingCall {
	resolve: (response: OnnxHostResponse) => void;
	reject: (error: Error) => void;
}

/** One host process, started on first use and again after it dies. */
export class OnnxHost {
	private child: ChildProcess | null = null;
	/** Counts the processes started, so a caller can tell a fresh one from its own. */
	private generation = 0;
	private nextId = 1;
	private deathsInARow = 0;
	private restUntil = 0;
	private readonly pending = new Map<number, PendingCall>();
	private readonly residents = new Set<HostResident<unknown>>();

	constructor(private readonly label: string) {}

	/** The running process's generation, starting one if there is none. */
	start(): number {
		if (this.child) return this.generation;
		if (Date.now() < this.restUntil) {
			throw new Error(
				`The ONNX process stopped ${this.deathsInARow} times in a row. Maestro tries it again in a minute.`
			);
		}
		const child = forkNodeChild(path.join(__dirname, 'onnx-host-entry.js'));
		// A resident but idle model must not keep the app alive.
		child.unref();
		child.channel?.unref();
		child.on('message', (response: OnnxHostResponse) => this.settle(response));
		child.on('error', (error) => this.lost(child, error.message));
		child.on('exit', (code, signal) =>
			this.lost(child, signal ? `signal ${signal}` : `exit code ${code}`)
		);
		this.child = child;
		return ++this.generation;
	}

	/** Send a call to the process of `generation`. Rejects if that one is gone. */
	call(
		generation: number,
		call: OnnxHostCall,
		onSent?: (id: number) => void
	): Promise<OnnxHostResponse> {
		const child = this.child;
		if (!child || generation !== this.generation) {
			return Promise.reject(new Error('The ONNX process stopped before the call reached it.'));
		}
		const id = this.nextId++;
		return new Promise<OnnxHostResponse>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			child.send({ ...call, id } as OnnxHostRequest, (error) => {
				if (error && this.pending.delete(id)) reject(error);
			});
			onSent?.(id);
		});
	}

	/** Ask the host to abort a transcription. Its own response still settles it. */
	cancel(id: number): void {
		const request: OnnxHostRequest = { id, type: 'speech-cancel' };
		if (this.pending.has(id)) this.child?.send(request, () => {});
	}

	hold(resident: HostResident<unknown>): void {
		this.residents.add(resident);
	}

	/** Give a resident back. The last one out ends the process; true when it did. */
	async drop(resident: HostResident<unknown>): Promise<boolean> {
		this.residents.delete(resident);
		if (this.residents.size > 0) return false;
		await this.stop();
		return true;
	}

	/**
	 * End the process now, even during inference: unlike a worker thread it can be
	 * killed inside native code without taking the app along.
	 */
	private async stop(): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.child = null;
		this.failPending(new Error('The ONNX model was released.'));
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
		if (child.kill('SIGKILL')) await exited;
	}

	private settle(response: OnnxHostResponse): void {
		const call = this.pending.get(response.id);
		if (!call) return;
		this.pending.delete(response.id);
		if (response.type === 'error') {
			call.reject(
				response.classified
					? new LocalModelError(response.message, response.classified)
					: new Error(response.message)
			);
			return;
		}
		// Opening proves little: a graph can open fine and abort on every run.
		if (response.type === 'result' || response.type === 'text') this.deathsInARow = 0;
		call.resolve(response);
	}

	private lost(child: ChildProcess, reason: string): void {
		// Already ended by `stop`, or already reported by the other event.
		if (this.child !== child) return;
		this.child = null;
		this.deathsInARow++;
		if (this.deathsInARow >= MAX_DEATHS_IN_A_ROW) this.restUntil = Date.now() + HOST_REST_MS;
		const error = new Error(`The ONNX process stopped unexpectedly (${reason}).`);
		logger.error(`${error.message} It was running ${this.label}.`, LOG_CONTEXT);
		// The app survives this, so nothing else would ever report it.
		void captureException(error, { operation: 'onnxHost:exit', consumerId: this.label });
		this.failPending(error);
	}

	private failPending(error: Error): void {
		for (const call of this.pending.values()) call.reject(error);
		this.pending.clear();
	}
}

/** Something a host holds (a graph, a recogniser), opened again in every new process. */
export class HostResident<T> {
	private opened: { generation: number; value: Promise<T> } | null = null;
	private released = false;

	constructor(
		private readonly host: OnnxHost,
		private readonly open: (generation: number) => Promise<T>,
		/** Frees it while the process lives on for others. */
		private readonly close?: (generation: number) => Promise<unknown>
	) {
		host.hold(this);
	}

	/** Open it in the running process if it is not there yet. */
	async ready(): Promise<{ generation: number; value: T }> {
		if (this.released) throw new Error('The ONNX model was released.');
		const generation = this.host.start();
		if (this.opened?.generation !== generation) {
			this.opened = { generation, value: this.open(generation) };
		}
		const opened = this.opened;
		try {
			return { generation, value: await opened.value };
		} catch (error) {
			if (this.opened === opened) this.opened = null;
			throw error;
		}
	}

	async release(): Promise<void> {
		if (this.released) return;
		this.released = true;
		if (await this.host.drop(this)) return;
		// A process that died since took it along, so a refused close is fine.
		if (this.opened) await this.close?.(this.opened.generation).catch(() => {});
	}
}

let nextSession = 1;

export class OnnxHostSession implements OnnxSession {
	inputNames: readonly string[] = [];
	outputNames: readonly string[] = [];
	private readonly key = nextSession++;
	private readonly resident: HostResident<void>;

	private constructor(
		private readonly host: OnnxHost,
		runtimeEntry: string,
		modelPath: string,
		options?: OnnxSessionOptions
	) {
		const session = this.key;
		this.resident = new HostResident(
			host,
			async (generation) => {
				const response = await host.call(generation, {
					type: 'open',
					session,
					runtimeEntry,
					modelPath,
					options,
				});
				if (response.type !== 'opened') {
					throw new Error('The ONNX process did not open the model.');
				}
				this.inputNames = response.inputNames;
				this.outputNames = response.outputNames;
			},
			(generation) => host.call(generation, { type: 'close', session })
		);
	}

	static async open(
		host: OnnxHost,
		runtimeEntry: string,
		modelPath: string,
		options?: OnnxSessionOptions
	): Promise<OnnxHostSession> {
		const session = new OnnxHostSession(host, runtimeEntry, modelPath, options);
		try {
			await session.resident.ready();
			return session;
		} catch (error) {
			await session.release();
			throw error;
		}
	}

	async run(feeds: Record<string, OnnxTensor>): Promise<Record<string, OnnxTensor>> {
		const { generation } = await this.resident.ready();
		const plain = Object.fromEntries(
			Object.entries(feeds).map(([name, { dims, data }]) => [name, { dims: [...dims], data }])
		);
		const response = await this.host.call(generation, {
			type: 'run',
			session: this.key,
			feeds: plain,
		});
		if (response.type !== 'result') throw new Error('The ONNX process returned no output.');
		return response.outputs;
	}

	/** Free the graph. Calls in flight are rejected when it was the host's last one. */
	async release(): Promise<void> {
		await this.resident.release();
	}
}
