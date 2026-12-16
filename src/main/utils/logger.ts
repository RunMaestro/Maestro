/**
 * Structured logging utility for the main process
 * Logs are stored in memory and can be retrieved via IPC
 *
 * The desktop main process also writes them to a dated file on every platform,
 * kept for 7 days, so the lines before a crash survive a relaunch (#2341):
 * <logs dir>/maestro-debug-YYYY-MM-DD.log (see getLogsDir()).
 */

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
	type MainLogLevel,
	type SystemLogEntry,
	LOG_LEVEL_PRIORITY,
	DEFAULT_MAX_LOGS,
} from '../../shared/logger-types';
import { isWindows, isMacOS } from '../../shared/platformDetection';
import { toLoggableData } from '../../shared/serializeError';
import { setMaestroLibLogger } from '../../shared/maestro-lib/host';
import { formatJsonLogLine } from '../../shared/jsonLogLine';

type ConsoleMethod = 'log' | 'debug' | 'info' | 'warn' | 'error';

/** The level a captured console line is logged at (see `consoleJson()`). */
const CONSOLE_METHOD_LEVELS: Record<ConsoleMethod, MainLogLevel> = {
	log: 'debug',
	debug: 'debug',
	info: 'info',
	warn: 'warn',
	error: 'error',
};

// Re-export types for backwards compatibility
export type { MainLogLevel as LogLevel, SystemLogEntry as LogEntry };

/**
 * Get the platform-specific logs directory path.
 * On Windows: %APPDATA%/Maestro/logs
 * On macOS: ~/Library/Application Support/Maestro/logs
 * On Linux: ~/.config/Maestro/logs (or XDG_CONFIG_HOME)
 */
function getLogsDir(): string {
	let appDataDir: string;

	if (isWindows()) {
		appDataDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
	} else if (isMacOS()) {
		appDataDir = path.join(os.homedir(), 'Library', 'Application Support');
	} else {
		appDataDir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
	}

	return path.join(appDataDir, 'Maestro', 'logs');
}

/**
 * Get today's local date as a YYYY-MM-DD string.
 */
function getTodayDateString(): string {
	const now = new Date();
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, '0');
	const day = String(now.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}

/**
 * Get the path to the debug log file with today's date.
 * Returns a dated filename: maestro-debug-YYYY-MM-DD.log using local date.
 */
function getLogFilePath(): string {
	return path.join(getLogsDir(), `maestro-debug-${getTodayDateString()}.log`);
}

/** Delay before running startup legacy log migration and old-log cleanup off the boot path. */
const DEFERRED_LOG_MAINTENANCE_DELAY_MS = 5_000;

class Logger extends EventEmitter {
	private logs: SystemLogEntry[] = [];
	private maxLogs = DEFAULT_MAX_LOGS;
	private minLevel: MainLogLevel = 'info'; // Default log level
	/** See `consoleJson()`. */
	private consoleAsJson = false;
	private fileLogEnabled = false;
	private logFilePath: string;
	private logFileStream: fs.WriteStream | null = null;
	private currentLogDate: string = '';
	private lastRotateCheckMs = 0;
	private maintenanceTimer: ReturnType<typeof setTimeout> | null = null;
	private consoleToStderr = false;
	/** `console.log` as it was before `consoleJson()` took it over. */
	private stdoutConsoleLog: ((...args: unknown[]) => void) | null = null;

	private levelPriority = LOG_LEVEL_PRIORITY;

	constructor() {
		super();
		this.logFilePath = getLogFilePath();
		this.currentLogDate = getTodayDateString();

		// Enable file logging in the desktop main process by default, on every
		// platform. The in-memory buffer dies with the process, so without the file
		// a crash leaves nothing to diagnose it from after relaunch (#2341).
		// CLI bundles also import this module, but process.type is undefined when
		// Electron runs as Node; initializing the desktop logger there pollutes
		// command output such as `maestro-cli --version`.
		if (process.type === 'browser') {
			this.enableFileLogging();
		}
	}

	private createLogFileStream(filePath: string): fs.WriteStream {
		const fd = fs.openSync(filePath, 'a');
		let stream: fs.WriteStream;

		try {
			stream = fs.createWriteStream(filePath, { fd, autoClose: true });
		} catch (error) {
			fs.closeSync(fd);
			throw error;
		}

		stream.on('error', (error) => {
			if (this.logFileStream === stream) {
				const fileLogEnabled = this.fileLogEnabled;
				const logFilePath = this.logFilePath;

				void import('./sentry')
					.then(({ captureException }) =>
						captureException(error, {
							fileLogEnabled,
							logFilePath,
						})
					)
					.catch(() => {});

				this.logFileStream = null;
				this.fileLogEnabled = false;
				console.error('[Logger] File log stream error:', error);
			}
		});

		return stream;
	}

	/**
	 * Enable logging to a file. On by default in the desktop main process,
	 * where console output is not visible in a packaged build.
	 */
	enableFileLogging(): void {
		if (this.fileLogEnabled) return;

		try {
			// Ensure the logs directory exists
			const logsDir = getLogsDir();
			if (!fs.existsSync(logsDir)) {
				fs.mkdirSync(logsDir, { recursive: true });
			}

			// Set current date and log file path to today's values
			this.currentLogDate = getTodayDateString();
			this.logFilePath = getLogFilePath();

			// Open log file in append mode
			this.logFileStream = this.createLogFileStream(this.logFilePath);
			this.fileLogEnabled = true;

			// Write a startup marker
			const startupMsg = `\n${'='.repeat(80)}\n[${new Date().toISOString()}] Maestro started - File logging enabled\nPlatform: ${process.platform}, Node: ${process.version}\nLog file: ${this.logFilePath}\n${'='.repeat(80)}\n`;
			this.logFileStream.write(startupMsg);

			// Defer legacy log migration and old-log cleanup off the startup path
			// using async fs.promises so startup never blocks on directory scans.
			this.scheduleDeferredLogMaintenance(logsDir);

			console.error(`[Logger] File logging enabled: ${this.logFilePath}`);
		} catch (error) {
			console.error(`[Logger] Failed to enable file logging:`, error);
		}
	}

	/**
	 * Disable file logging
	 */
	disableFileLogging(): void {
		if (this.maintenanceTimer) {
			clearTimeout(this.maintenanceTimer);
			this.maintenanceTimer = null;
		}
		if (!this.fileLogEnabled) return;

		if (this.logFileStream) {
			this.logFileStream.end();
			this.logFileStream = null;
		}
		this.fileLogEnabled = false;
	}

	/**
	 * Schedule legacy log migration and old-log cleanup on a deferred, unref'd
	 * timer so cold startup does not perform synchronous directory scans.
	 */
	private scheduleDeferredLogMaintenance(logsDir: string): void {
		if (this.maintenanceTimer) {
			clearTimeout(this.maintenanceTimer);
		}
		const timer = setTimeout(() => {
			if (this.maintenanceTimer === timer) {
				this.maintenanceTimer = null;
			}
			void this.runDeferredLogMaintenance(logsDir);
		}, DEFERRED_LOG_MAINTENANCE_DELAY_MS);
		timer.unref?.();
		this.maintenanceTimer = timer;
	}

	private async runDeferredLogMaintenance(logsDir: string): Promise<void> {
		await this.migrateLegacyLogFile(logsDir);
		await this.cleanOldLogs(new Date(), logsDir);
	}

	/**
	 * Migrate legacy `maestro-debug.log` to a dated filename asynchronously.
	 */
	private async migrateLegacyLogFile(logsDir: string): Promise<void> {
		try {
			const legacyPath = path.join(logsDir, 'maestro-debug.log');
			let stat: fs.Stats;
			try {
				stat = await fsp.stat(legacyPath);
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
				throw err;
			}
			const mtime = stat.mtime;
			const year = mtime.getFullYear();
			const month = String(mtime.getMonth() + 1).padStart(2, '0');
			const day = String(mtime.getDate()).padStart(2, '0');
			const mtimeDate = `${year}-${month}-${day}`;
			const targetPath = path.join(logsDir, `maestro-debug-${mtimeDate}.log`);

			let targetExists = false;
			try {
				await fsp.access(targetPath);
				targetExists = true;
			} catch {
				targetExists = false;
			}

			if (!targetExists) {
				await fsp.rename(legacyPath, targetPath);
				console.error(`[Logger] Migrated legacy log file to maestro-debug-${mtimeDate}.log`);
			} else {
				// Target dated file already exists (for example on a same-day upgrade
				// after enableFileLogging() opened today's file). Preserve the legacy
				// log under a separate non-overwriting dated filename so retention
				// cleanup still covers it without deleting pre-upgrade logs.
				let suffix = 'legacy';
				let counter = 1;
				let preservedName = `maestro-debug-${mtimeDate}-${suffix}.log`;
				let preservedPath = path.join(logsDir, preservedName);
				while (true) {
					try {
						await fsp.access(preservedPath);
						counter += 1;
						suffix = `legacy-${counter}`;
						preservedName = `maestro-debug-${mtimeDate}-${suffix}.log`;
						preservedPath = path.join(logsDir, preservedName);
					} catch {
						break;
					}
				}
				await fsp.rename(legacyPath, preservedPath);
				console.error(`[Logger] Preserved legacy log file as ${preservedName}`);
			}
		} catch (migrationError) {
			console.error('[Logger] Failed to migrate legacy log file:', migrationError);
		}
	}

	/**
	 * Check if the date has changed and rotate to a new log file if needed.
	 * Closes the old stream, opens a new one for today's date, and triggers cleanup.
	 */
	private rotateIfNeeded(): void {
		try {
			const todayDate = getTodayDateString();
			if (todayDate === this.currentLogDate) return;

			// Close old stream if it exists
			if (this.logFileStream) {
				this.logFileStream.end();
				this.logFileStream = null;
			}

			// Stage today's log file, but don't advance state until the new stream exists
			const nextLogFilePath = getLogFilePath();

			// Ensure the logs directory exists
			const logsDir = getLogsDir();
			if (!fs.existsSync(logsDir)) {
				fs.mkdirSync(logsDir, { recursive: true });
			}

			// Open new log file in append mode
			this.logFileStream = this.createLogFileStream(nextLogFilePath);
			this.logFilePath = nextLogFilePath;
			this.currentLogDate = todayDate;

			// Write rotation marker
			const startupMsg = `\n${'='.repeat(80)}\n[${new Date().toISOString()}] Maestro log rotated - new log file\nPlatform: ${process.platform}, Node: ${process.version}\nLog file: ${this.logFilePath}\n${'='.repeat(80)}\n`;
			this.logFileStream.write(startupMsg);

			// Clean up old log files asynchronously using the captured rotation date
			void this.cleanOldLogs(new Date(), logsDir);
		} catch (error) {
			console.error('[Logger] Failed to rotate log file:', error);
			// Disable file logging so callers know logs are no longer being written to disk
			this.fileLogEnabled = false;
			this.logFileStream = null;
		}
	}

	/**
	 * Remove log files older than 7 days asynchronously.
	 * Uses console.error for cleanup messages to avoid circular issues during startup.
	 */
	private async cleanOldLogs(
		now: Date = new Date(),
		logsDir: string = getLogsDir()
	): Promise<void> {
		try {
			const files = await fsp.readdir(logsDir);
			const logFilePattern = /^maestro-debug-(\d{4}-\d{2}-\d{2})(?:-legacy(?:-\d+)?)?\.log$/;
			// Use UTC calendar-day arithmetic to avoid DST edge cases
			const todayDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000;

			for (const file of files) {
				const match = file.match(logFilePattern);
				if (!match) continue;

				const [yearStr, monthStr, dayStr] = match[1].split('-');
				const fileDay =
					Date.UTC(parseInt(yearStr, 10), parseInt(monthStr, 10) - 1, parseInt(dayStr, 10)) /
					86_400_000;
				const ageInDays = todayDay - fileDay;

				if (ageInDays > 7) {
					try {
						await fsp.unlink(path.join(logsDir, file));
						console.error(`[Logger] Cleaned up old log file: ${file}`);
					} catch (deleteError) {
						console.error(`[Logger] Failed to delete old log file ${file}:`, deleteError);
					}
				}
			}
		} catch (error) {
			console.error('[Logger] Failed to clean old log files:', error);
		}
	}

	/**
	 * Get the path to the log file
	 */
	getLogFilePath(): string {
		return this.logFilePath;
	}

	/**
	 * Check if file logging is enabled
	 */
	isFileLoggingEnabled(): boolean {
		return this.fileLogEnabled;
	}

	/**
	 * Write every console line as one JSON object on stderr
	 * (`cue engine start --log-format json`), in the shape
	 * `formatJsonLogLine()` defines, so the lines the shared Cue modules log
	 * here match the engine's own `onLog` lines field for field. Implies
	 * `routeConsoleToStderr()`: stdout stays the command's result channel. The
	 * desktop never calls this.
	 *
	 * Also takes over the process's `console` methods, so a module that writes
	 * with `console.*` directly (`cueDebugLog`, `cue-self-destruct.ts`, the
	 * next one somebody adds) becomes a JSON line here too instead of free text
	 * between the JSON lines. `console.log` / `console.debug` log at `debug`,
	 * `info` / `warn` / `error` at their own level, and the configured level
	 * applies as for any other line (so `[CueDebug]` is dropped at the default
	 * `info`). Text arguments form the message; an object argument contributes
	 * only its identifier fields, as with `data` anywhere else. A command's own
	 * result goes through `writeStdout()`.
	 */
	consoleJson(): void {
		this.consoleToStderr = true;
		this.consoleAsJson = true;
		if (this.stdoutConsoleLog) return;
		this.stdoutConsoleLog = console.log.bind(console);
		for (const method of Object.keys(CONSOLE_METHOD_LEVELS) as ConsoleMethod[]) {
			console[method] = (...args: unknown[]) => this.logConsoleCall(method, args);
		}
	}

	/**
	 * Print a command's result line on stdout. The same as `console.log` unless
	 * `consoleJson()` took the console over, in which case it still reaches
	 * stdout rather than becoming a log line.
	 */
	writeStdout(...args: unknown[]): void {
		(this.stdoutConsoleLog ?? console.log)(...args);
	}

	private logConsoleCall(method: ConsoleMethod, args: unknown[]): void {
		const level = CONSOLE_METHOD_LEVELS[method];
		if (!this.shouldLog(level)) return;
		const text: string[] = [];
		let data: unknown;
		for (const arg of args) {
			if (arg instanceof Error) text.push(arg.message);
			else if (arg !== null && typeof arg === 'object') data ??= arg;
			else text.push(String(arg));
		}
		this.addLog({ timestamp: Date.now(), level, message: text.join(' '), data });
	}

	setLogLevel(level: MainLogLevel): void {
		this.minLevel = level;
	}

	getLogLevel(): MainLogLevel {
		return this.minLevel;
	}

	setMaxLogBuffer(max: number): void {
		this.maxLogs = max;
		// Trim logs if current size exceeds new max
		if (this.logs.length > this.maxLogs) {
			this.logs = this.logs.slice(-this.maxLogs);
		}
	}

	getMaxLogBuffer(): number {
		return this.maxLogs;
	}

	/**
	 * Send every console echo to stderr, whatever its level.
	 *
	 * For processes whose stdout is a data channel rather than a diagnostics
	 * stream: `maestro-cli` reuses main-process modules (the WakaTime manager,
	 * agent spawning) and prints JSON on stdout, so an `info` line echoed there
	 * by `console.info` corrupts output that scripts parse.
	 */
	routeConsoleToStderr(): void {
		this.consoleToStderr = true;
	}

	private shouldLog(level: MainLogLevel): boolean {
		return this.levelPriority[level] >= this.levelPriority[this.minLevel];
	}

	private addLog(entry: SystemLogEntry): void {
		// A raw Error stringifies to `{}`; keep its message and stack.
		if (entry.data !== undefined) entry.data = toLoggableData(entry.data);
		this.logs.push(entry);

		// Keep only the last maxLogs entries (amortized trim to avoid O(N) copy per log line)
		const trimThreshold = this.maxLogs + Math.max(100, this.maxLogs >> 2);
		if (this.logs.length > trimThreshold) {
			this.logs = this.logs.slice(-this.maxLogs);
		}

		// Emit event for real-time log streaming
		this.emit('newLog', entry);

		// Format the log message
		const timestamp = new Date(entry.timestamp).toISOString();
		const prefix = `[${timestamp}] [${entry.level.toUpperCase()}]${entry.context ? ` [${entry.context}]` : ''}`;
		const message = `${prefix} ${entry.message}`;

		// Check if we need to rotate to a new day's log file (throttled to every 30s)
		if (this.fileLogEnabled && entry.timestamp - this.lastRotateCheckMs >= 30_000) {
			this.lastRotateCheckMs = entry.timestamp;
			this.rotateIfNeeded();
		}

		// Write to file if enabled (on by default in the desktop main process)
		if (this.fileLogEnabled && this.logFileStream) {
			try {
				const dataStr = entry.data ? ` ${JSON.stringify(entry.data)}` : '';
				this.logFileStream.write(`${message}${dataStr}\n`);
			} catch {
				// Silently ignore file write errors to avoid infinite loops
			}
		}

		// Also output to console for development
		// Wrapped in try-catch to handle EPIPE errors when stdout/stderr is disconnected
		// (e.g., when a parent process consuming output dies unexpectedly)
		// Fixes MAESTRO-5C
		try {
			if (this.consoleAsJson) {
				process.stderr.write(`${formatJsonLogLine(entry)}\n`);
				return;
			}
			if (this.consoleToStderr) {
				console.error(message, entry.data || '');
				return;
			}
			switch (entry.level) {
				case 'error':
					console.error(message, entry.data || '');
					break;
				case 'warn':
					console.warn(message, entry.data || '');
					break;
				case 'info':
					console.info(message, entry.data || '');
					break;
				case 'debug':
					console.log(message, entry.data || '');
					break;
				case 'toast':
					// Toast notifications logged with info styling (purple in LogViewer)
					console.info(message, entry.data || '');
					break;
				case 'autorun':
					// Auto Run logs for workflow tracking (orange in LogViewer)
					console.info(message, entry.data || '');
					break;
				case 'cue':
					// Cue event-driven automation logs (teal in LogViewer)
					console.info(message, entry.data || '');
					break;
			}
		} catch {
			// Silently ignore EPIPE errors - console is disconnected
			// Other errors are also ignored to prevent infinite loops
		}
	}

	debug(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('debug')) return;
		this.addLog({
			timestamp: Date.now(),
			level: 'debug',
			message,
			context,
			data,
		});
	}

	info(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('info')) return;
		this.addLog({
			timestamp: Date.now(),
			level: 'info',
			message,
			context,
			data,
		});
	}

	warn(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('warn')) return;
		this.addLog({
			timestamp: Date.now(),
			level: 'warn',
			message,
			context,
			data,
		});
	}

	error(message: string, context?: string, data?: unknown): void {
		if (!this.shouldLog('error')) return;
		this.addLog({
			timestamp: Date.now(),
			level: 'error',
			message,
			context,
			data,
		});
	}

	toast(message: string, context?: string, data?: unknown): void {
		// Toast notifications are always logged (they're user-facing notifications)
		this.addLog({
			timestamp: Date.now(),
			level: 'toast',
			message,
			context,
			data,
		});
	}

	autorun(message: string, context?: string, data?: unknown): void {
		// Auto Run logs are always logged (workflow tracking cannot be turned off)
		this.addLog({
			timestamp: Date.now(),
			level: 'autorun',
			message,
			context,
			data,
		});
	}

	cue(message: string, context?: string, data?: unknown): void {
		// Cue logs are always logged (event-driven automation tracking)
		this.addLog({
			timestamp: Date.now(),
			level: 'cue',
			message,
			context,
			data,
		});
	}

	getLogs(filter?: { level?: MainLogLevel; context?: string; limit?: number }): SystemLogEntry[] {
		let filtered =
			this.logs.length > this.maxLogs ? this.logs.slice(-this.maxLogs) : [...this.logs];

		if (filter?.level) {
			const minPriority = this.levelPriority[filter.level];
			filtered = filtered.filter((log) => this.levelPriority[log.level] >= minPriority);
		}

		if (filter?.context) {
			filtered = filtered.filter((log) => log.context === filter.context);
		}

		if (filter?.limit) {
			filtered = filtered.slice(-filter.limit);
		}

		return filtered;
	}

	clearLogs(): void {
		this.logs = [];
	}
}

// Export singleton instance
export const logger = new Logger();

// maestro-lib logs through whatever its host registers (see
// src/shared/maestro-lib/host.ts). Registering here, where the logger is
// created, means every process that loads the desktop logger - the Electron
// main process and the CLI - routes the library's lines to it.
setMaestroLibLogger(logger);
