/**
 * A short claim on a data directory whose headless host was asked to stop, so the desktop that asked
 * is the one that gets it.
 *
 * Between the host's exit and the desktop's lock nobody holds the directory. Another Maestro that
 * watches this machine over SSH sees the host go down in that gap and may start it again
 * (`auto-federation.ts`), and the desktop would then find the directory taken a second time. While
 * the reservation stands, only a desktop may take the lock (`acquireDataDirLock`).
 *
 * It expires by itself, soon: a takeover that dies must not keep a host from starting. The pid says
 * who asked, for the message only. The app restarts between asking and opening, so a dead pid does
 * not end it.
 */

import * as fs from 'fs';
import * as path from 'path';

import { atomicWriteFileSync } from '../../crossProcessLock';
import { isRecord } from '../../typeGuards';

export const TAKEOVER_RESERVATION_FILE_NAME = 'maestro-takeover.json';

/** Long enough for the app to restart and take the lock. */
export const TAKEOVER_RESERVATION_MS = 60_000;

export interface TakeoverReservation {
	pid: number;
	expiresAt: number;
}

const fileIn = (userDataDir: string): string =>
	path.join(userDataDir, TAKEOVER_RESERVATION_FILE_NAME);

/** Reserve the directory, or renew the reservation. */
export function reserveTakeover(userDataDir: string, now = Date.now(), pid = process.pid): void {
	const reservation: TakeoverReservation = { pid, expiresAt: now + TAKEOVER_RESERVATION_MS };
	atomicWriteFileSync(fileIn(userDataDir), JSON.stringify(reservation));
}

export function clearTakeover(userDataDir: string): void {
	fs.rmSync(fileIn(userDataDir), { force: true });
}

/** The reservation in force, if any. A file that cannot be read reserves nothing. */
export function readTakeover(userDataDir: string, now = Date.now()): TakeoverReservation | null {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(fileIn(userDataDir), 'utf-8'));
	} catch {
		return null;
	}
	if (!isRecord(raw) || typeof raw.pid !== 'number' || typeof raw.expiresAt !== 'number') {
		return null;
	}
	// Further ahead than any reservation reaches: the clock moved back, so it says nothing.
	const left = raw.expiresAt - now;
	return left > 0 && left <= TAKEOVER_RESERVATION_MS
		? { pid: raw.pid, expiresAt: raw.expiresAt }
		: null;
}
