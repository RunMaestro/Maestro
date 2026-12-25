import { EventEmitter } from 'events';
import { vi } from 'vitest';

/**
 * The pid of a stand-in for a RUNNING child that reaches the real `stopProcess()`.
 * That sends nothing to a POSIX child without a pid: such a child never started.
 * The number is above every POSIX pid limit, so it never names a real process.
 *
 * Undefined on Windows, where the ladder would run `taskkill` on it. Without a pid
 * it falls back to the child's `kill()` there.
 */
export const FAKE_CHILD_PID: number | undefined =
	process.platform === 'win32' ? undefined : 999_999_999;

export class FakeReadable extends EventEmitter {
	setEncoding = vi.fn();
}

export class FakeWritable extends EventEmitter {
	write = vi.fn();
	end = vi.fn();
}

export interface MockChildProcessOptions {
	pid?: number;
	stdin?: FakeWritable | null;
}

export class MockChildProcess extends EventEmitter {
	pid: number;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	stdout = new FakeReadable();
	stderr = new FakeReadable();
	stdin: FakeWritable | null;
	killed = false;
	kill: ReturnType<typeof vi.fn>;

	constructor(options: MockChildProcessOptions = {}) {
		super();
		this.pid = options.pid ?? 54321;
		this.stdin = options.stdin === undefined ? new FakeWritable() : options.stdin;
		this.kill = vi.fn((_signal?: string) => {
			this.killed = true;
			return true;
		});
	}
}

export class FakeChildProcess extends MockChildProcess {
	constructor(options: MockChildProcessOptions = {}) {
		super({ pid: 24680, ...options });
	}
}

export interface FakePty {
	pid: number;
	onData: ReturnType<typeof vi.fn>;
	onExit: ReturnType<typeof vi.fn>;
	write: ReturnType<typeof vi.fn>;
	resize: ReturnType<typeof vi.fn>;
	kill: ReturnType<typeof vi.fn>;
}

export function makeFakePty(overrides: Partial<FakePty> = {}): FakePty {
	return {
		pid: 13579,
		onData: vi.fn(),
		onExit: vi.fn(),
		write: vi.fn(),
		resize: vi.fn(),
		kill: vi.fn(),
		...overrides,
	};
}

/**
 * Create a hoisting-safe mock module shape for `child_process` / `node:child_process`.
 * Exposes both named exports and `default` referencing the same mock functions.
 */
export function createMockChildProcessModule(overrides: Record<string, any> = {}) {
	const api: Record<string, any> = {
		spawn: vi.fn(),
		exec: vi.fn(),
		execFile: vi.fn(),
		execSync: vi.fn(),
		execFileSync: vi.fn(),
		fork: vi.fn(),
		spawnSync: vi.fn(),
		...overrides,
	};
	return {
		...api,
		default: api,
	};
}

/**
 * Merge child_process overrides onto the real module from `importOriginal`,
 * mirroring the overrides onto both named exports and `default`.
 */
export async function createPartialChildProcessMock(
	importOriginal: () => Promise<Record<string, any>>,
	overrides: Record<string, any>
) {
	const actual = await importOriginal();
	const merged = { ...actual, ...overrides };
	return { ...merged, default: merged };
}
