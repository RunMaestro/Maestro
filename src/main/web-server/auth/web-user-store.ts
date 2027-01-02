/**
 * Web Login accounts and their browser sessions, persisted as one JSON file
 * in userData (`web-users.json`).
 *
 * Deliberately NOT a key in `maestro-settings`: `settings:getAll` hands the
 * whole settings store to any bridge caller, so a hash stored there would be
 * readable by every logged-in browser. Its own file is reachable only through
 * the `webLogin:*` IPC channels, which the bridge refuses.
 *
 * Sessions are persisted beside the accounts so a phone stays signed in across
 * a Maestro restart. A session id is 256 random bits and carries no more
 * authority than the URL token already stored in plain text in the same
 * directory.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../utils/atomic-json-store';
import { logger } from '../../utils/logger';
import {
	normalizeWebDisplayName,
	normalizeWebUsername,
	validateWebPassword,
	validateWebUsername,
	type WebActingUser,
	type WebUserPublic,
} from '../../../shared/webLogin';
import { hashPassword, verifyPassword } from './password';

const AUTH_POLICY_VERSION_KEY = Symbol.for('maestro.authPolicyVersion');

function bumpAuthPolicyVersion(): void {
	const store = globalThis as unknown as Record<symbol, number | undefined>;
	store[AUTH_POLICY_VERSION_KEY] = (store[AUTH_POLICY_VERSION_KEY] ?? 1) + 1;
}

const LOG_CONTEXT = 'WebLogin';

export const WEB_USERS_FILE = 'web-users.json';

/** Sessions live this long past their last use. */
export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Minimum interval between persisting sliding session expiry updates. */
export const WEB_SESSION_SLIDE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function isValidSessionExpiry(expiresAt: unknown, now: number): expiresAt is number {
	return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now;
}

interface WebUserRecord extends WebUserPublic {
	passwordHash: string;
}

interface WebSessionRecord {
	id: string;
	userId: string;
	createdAt: number;
	/** Sliding: bumped on every successful resolve. */
	expiresAt: number;
}

interface WebUsersFile {
	version: 1;
	users: WebUserRecord[];
	sessions: WebSessionRecord[];
}

const EMPTY: WebUsersFile = { version: 1, users: [], sessions: [] };

export type WebLoginResult =
	| { ok: true; user: WebActingUser; sessionId: string }
	| { ok: false; reason: 'invalid' | 'disabled' | 'no-users' };

function toPublic(u: WebUserRecord): WebUserPublic {
	return {
		id: u.id,
		username: u.username,
		displayName: u.displayName,
		createdAt: u.createdAt,
		...(u.lastLoginAt !== undefined ? { lastLoginAt: u.lastLoginAt } : {}),
		...(u.disabled ? { disabled: true } : {}),
	};
}

function toActing(u: WebUserRecord): WebActingUser {
	return { id: u.id, username: u.username, displayName: u.displayName };
}

export class WebUserStore {
	private data: WebUsersFile = { ...EMPTY, users: [], sessions: [] };
	private usersById = new Map<string, WebUserRecord>();
	private usersByUsername = new Map<string, WebUserRecord>();
	private sessionsById = new Map<string, WebSessionRecord>();
	private version = 0;
	private loaded = false;
	private writeChain: Promise<void> = Promise.resolve();
	private readonly listeners = new Set<() => void>();

	constructor(private readonly filePath: string) {}

	/** Monotonic mutation version for O(1) WebSocket session auth caching. */
	getVersion(): number {
		return this.version;
	}

	private bumpVersion(): void {
		this.version += 1;
		bumpAuthPolicyVersion();
	}

	private rebuildIndexes(): void {
		this.usersById.clear();
		this.usersByUsername.clear();
		this.sessionsById.clear();
		for (const u of this.data.users) {
			this.usersById.set(u.id, u);
			this.usersByUsername.set(u.username, u);
		}
		for (const s of this.data.sessions) {
			this.sessionsById.set(s.id, s);
		}
	}

	/** Read the file once. Missing or unreadable reads as empty; a corrupt file is kept aside. */
	load(): void {
		if (this.loaded) return;
		this.loaded = true;
		if (!existsSync(this.filePath)) return;
		try {
			const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<WebUsersFile>;
			this.data = {
				version: 1,
				users: Array.isArray(raw.users) ? raw.users : [],
				sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
			};
			this.pruneExpired();
			this.rebuildIndexes();
			this.bumpVersion();
		} catch (err) {
			logger.error(`Could not read ${this.filePath}; starting with no accounts`, LOG_CONTEXT, err);
		}
	}

	/** Called after every mutation. Used to close sockets of revoked sessions. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private persist(): Promise<void> {
		this.bumpVersion();
		const snapshot: WebUsersFile = {
			version: 1,
			users: this.data.users.map((u) => ({ ...u })),
			sessions: this.data.sessions.map((s) => ({ ...s })),
		};
		this.writeChain = this.writeChain
			.then(() => atomicWriteJson(this.filePath, snapshot))
			.catch((err) => {
				logger.error(`Could not write ${this.filePath}`, LOG_CONTEXT, err);
			});
		for (const l of this.listeners) l();
		return this.writeChain;
	}

	/** Await any in-flight write (tests, shutdown). */
	flush(): Promise<void> {
		return this.writeChain;
	}

	private pruneExpired(): void {
		const now = Date.now();
		if (this.data.sessions.length === 0) return;
		let kept: WebSessionRecord[] | null = null;
		for (let i = 0; i < this.data.sessions.length; i++) {
			const s = this.data.sessions[i] as Partial<WebSessionRecord> | null | undefined;
			if (
				!s ||
				typeof s !== 'object' ||
				typeof s.id !== 'string' ||
				!isValidSessionExpiry(s.expiresAt, now)
			) {
				if (s && typeof s === 'object' && typeof s.id === 'string') {
					this.sessionsById.delete(s.id);
				}
				if (!kept) kept = this.data.sessions.slice(0, i);
			} else if (kept) {
				kept.push(s as WebSessionRecord);
			}
		}
		if (kept) this.data.sessions = kept;
	}

	private removeSessionsForUser(userId: string): void {
		if (this.data.sessions.length === 0) return;
		this.data.sessions = this.data.sessions.filter((s) => {
			if (s.userId === userId) {
				this.sessionsById.delete(s.id);
				return false;
			}
			return true;
		});
	}

	// ---- accounts ----

	hasUsers(): boolean {
		this.load();
		return this.usersById.size > 0;
	}

	listUsers(): WebUserPublic[] {
		this.load();
		return this.data.users.map(toPublic);
	}

	getUser(id: string): WebUserPublic | undefined {
		this.load();
		const u = this.usersById.get(id);
		return u ? toPublic(u) : undefined;
	}

	private findByUsername(username: string): WebUserRecord | undefined {
		const norm = normalizeWebUsername(username);
		return this.usersByUsername.get(norm);
	}

	/** Throws with a user-facing message on a bad username, password, or duplicate. */
	async createUser(input: {
		username: string;
		password: string;
		displayName?: string;
	}): Promise<WebUserPublic> {
		this.load();
		const usernameError = validateWebUsername(input.username);
		if (usernameError) throw new Error(usernameError);
		const passwordError = validateWebPassword(input.password);
		if (passwordError) throw new Error(passwordError);
		const username = normalizeWebUsername(input.username);
		if (this.findByUsername(username))
			throw new Error(`An account named "${username}" already exists.`);
		const record: WebUserRecord = {
			id: randomUUID(),
			username,
			displayName: normalizeWebDisplayName(input.displayName, username),
			createdAt: Date.now(),
			passwordHash: await hashPassword(input.password),
		};
		this.data.users.push(record);
		this.usersById.set(record.id, record);
		this.usersByUsername.set(record.username, record);
		await this.persist();
		return toPublic(record);
	}

	async setPassword(id: string, password: string): Promise<void> {
		this.load();
		const passwordError = validateWebPassword(password);
		if (passwordError) throw new Error(passwordError);
		const u = this.usersById.get(id);
		if (!u) throw new Error('No such account.');
		u.passwordHash = await hashPassword(password);
		// A reset ends every browser session for the account.
		this.removeSessionsForUser(id);
		await this.persist();
	}

	async setDisplayName(id: string, displayName: string): Promise<WebUserPublic> {
		this.load();
		const u = this.usersById.get(id);
		if (!u) throw new Error('No such account.');
		u.displayName = normalizeWebDisplayName(displayName, u.username);
		await this.persist();
		return toPublic(u);
	}

	async setDisabled(id: string, disabled: boolean): Promise<WebUserPublic> {
		this.load();
		const u = this.usersById.get(id);
		if (!u) throw new Error('No such account.');
		if (disabled) {
			u.disabled = true;
			this.removeSessionsForUser(id);
		} else {
			delete u.disabled;
		}
		await this.persist();
		return toPublic(u);
	}

	async deleteUser(id: string): Promise<void> {
		this.load();
		const existing = this.usersById.get(id);
		if (!existing) throw new Error('No such account.');
		this.usersById.delete(id);
		this.usersByUsername.delete(existing.username);
		this.data.users = this.data.users.filter((u) => u.id !== id);
		this.removeSessionsForUser(id);
		await this.persist();
	}

	// ---- sessions ----

	/**
	 * Verify credentials and issue a session. The password is always hashed
	 * even for an unknown username so the response time does not say whether
	 * the account exists.
	 */
	async login(username: string, password: string): Promise<WebLoginResult> {
		this.load();
		if (this.usersById.size === 0) return { ok: false, reason: 'no-users' };
		const u = this.findByUsername(username);
		const hash = u?.passwordHash ?? DUMMY_HASH;
		const matches = await verifyPassword(typeof password === 'string' ? password : '', hash);
		if (!u || !matches) return { ok: false, reason: 'invalid' };
		if (u.disabled) return { ok: false, reason: 'disabled' };
		const now = Date.now();
		const session: WebSessionRecord = {
			id: randomBytes(32).toString('base64url'),
			userId: u.id,
			createdAt: now,
			expiresAt: now + WEB_SESSION_TTL_MS,
		};
		u.lastLoginAt = now;
		this.pruneExpired();
		this.data.sessions.push(session);
		this.sessionsById.set(session.id, session);
		await this.persist();
		return { ok: true, user: toActing(u), sessionId: session.id };
	}

	/**
	 * Resolve a session id together with its expiry and next sliding-renewal-check
	 * timestamps for O(1) cached authorization checks on long-lived WebSocket connections.
	 */
	resolveSessionWithExpiry(
		sessionId: string | undefined
	): { user: WebActingUser; expiresAt: number; nextRenewalCheckAt: number } | undefined {
		if (!sessionId) return undefined;
		this.load();
		const now = Date.now();
		const s = this.sessionsById.get(sessionId);
		if (!s || !isValidSessionExpiry(s.expiresAt, now)) return undefined;
		const u = this.usersById.get(s.userId);
		if (!u || u.disabled) return undefined;
		const slid = now + WEB_SESSION_TTL_MS;
		// Persist the slide at most once a day per session; the file is not
		// worth rewriting on every request.
		if (slid - s.expiresAt > WEB_SESSION_SLIDE_INTERVAL_MS) {
			s.expiresAt = slid;
			void this.persist();
		}
		const nextRenewalCheckAt = s.expiresAt - WEB_SESSION_TTL_MS + WEB_SESSION_SLIDE_INTERVAL_MS + 1;
		return { user: toActing(u), expiresAt: s.expiresAt, nextRenewalCheckAt };
	}

	/**
	 * The account behind a session id, or `undefined` when the session is
	 * unknown, expired, or its account is gone or disabled. Slides the expiry
	 * forward without waiting on the write.
	 */
	resolveSession(sessionId: string | undefined): WebActingUser | undefined {
		return this.resolveSessionWithExpiry(sessionId)?.user;
	}

	async logout(sessionId: string | undefined): Promise<void> {
		if (!sessionId) return;
		this.load();
		if (!this.sessionsById.delete(sessionId)) return;
		this.data.sessions = this.data.sessions.filter((s) => s.id !== sessionId);
		await this.persist();
	}

	/** End every browser session of every account. Accounts and passwords stay. */
	async logoutAll(): Promise<number> {
		this.load();
		const count = this.data.sessions.length;
		if (count === 0) return 0;
		this.data.sessions = [];
		this.sessionsById.clear();
		await this.persist();
		return count;
	}

	/** Test seam. */
	resetForTests(): void {
		this.data = { version: 1, users: [], sessions: [] };
		this.usersById.clear();
		this.usersByUsername.clear();
		this.sessionsById.clear();
		this.loaded = true;
		this.bumpVersion();
	}
}

// Hashed once at module load so an unknown-username login costs the same as a
// wrong-password one. A fixed salt is fine: this hash never protects anything.
const DUMMY_HASH =
	'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' +
	'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

let singleton: WebUserStore | null = null;

/** The app-wide store, created on first use under Electron's userData. */
export function getWebUserStore(): WebUserStore {
	if (!singleton) {
		// Lazy require so the module stays importable (and testable) without Electron.

		const { app } = require('electron') as typeof import('electron');
		singleton = new WebUserStore(path.join(app.getPath('userData'), WEB_USERS_FILE));
	}
	return singleton;
}

/** Test seam: substitute a store backed by a scratch path. */
export function setWebUserStoreForTests(store: WebUserStore | null): void {
	singleton = store;
}
