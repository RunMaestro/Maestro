// JSONL output helper for CLI
// Outputs machine-parseable JSON lines to stdout

// Base event interface - all events have a type and timestamp
export interface JsonlEvent {
	type: string;
	timestamp: number;
	[key: string]: unknown;
}

export interface CompleteEvent extends JsonlEvent {
	type: 'complete';
	success: boolean;
	totalTasksCompleted: number;
	totalElapsedMs: number;
	totalCost?: number;
	// Set when the run ended because an agent emitted a `<!-- maestro:halt -->`
	// marker. `success` is `false` in this case.
	halted?: boolean;
	haltReason?: string;
	// Set when the operator interrupted the run (Ctrl+C / SIGTERM). `success` is
	// `false` in this case, but it is a stop, not a failure: the interrupted
	// task is recorded as "interrupted".
	stopped?: boolean;
}

/**
 * Emit a JSONL event to stdout
 */
export function emitJsonl(event: { type: string; [key: string]: unknown }): void {
	const fullEvent = {
		...event,
		timestamp: Date.now(),
	};
	console.log(JSON.stringify(fullEvent));
}

/**
 * Emit an error event
 */
export function emitError(message: string, code?: string): void {
	emitJsonl({ type: 'error', message, code });
}
