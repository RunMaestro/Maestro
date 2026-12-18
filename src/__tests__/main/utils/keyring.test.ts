/**
 * Tests for the `@napi-rs/keyring` adapter: both entry kinds degrade to null
 * instead of throwing when the machine has no usable keyring.
 */

import { describe, it, expect } from 'vitest';
import {
	createAsyncKeyringEntry,
	createKeyringEntry,
	type KeyringModule,
} from '../../../main/utils/keyring';

class FakeEntry {
	constructor(
		readonly service: string,
		readonly account: string
	) {}
	getPassword() {
		return `${this.service}/${this.account}`;
	}
	setPassword() {}
	deletePassword() {
		return true;
	}
}

class FakeAsyncEntry {
	constructor(
		readonly service: string,
		readonly account: string
	) {}
	async getPassword() {
		return `async:${this.service}/${this.account}`;
	}
}

describe('createKeyringEntry', () => {
	it('builds an entry from the loaded module', () => {
		const entry = createKeyringEntry('svc', 'me', () => ({ Entry: FakeEntry }) as KeyringModule);
		expect(entry?.getPassword()).toBe('svc/me');
	});

	it('is null when the module will not load', () => {
		expect(createKeyringEntry('svc', 'me', () => null)).toBeNull();
	});
});

describe('createAsyncKeyringEntry', () => {
	it('builds an async entry whose read resolves off the calling thread', async () => {
		const entry = createAsyncKeyringEntry(
			'svc',
			'me',
			() => ({ Entry: FakeEntry, AsyncEntry: FakeAsyncEntry }) as KeyringModule
		);
		await expect(entry?.getPassword()).resolves.toBe('async:svc/me');
	});

	it('is null when the module has no AsyncEntry', () => {
		expect(
			createAsyncKeyringEntry('svc', 'me', () => ({ Entry: FakeEntry }) as KeyringModule)
		).toBeNull();
	});

	it('is null when constructing the entry throws', () => {
		const Throwing = class {
			constructor() {
				throw new Error('no keyring daemon');
			}
		};
		expect(
			createAsyncKeyringEntry(
				'svc',
				'me',
				() => ({ Entry: FakeEntry, AsyncEntry: Throwing }) as unknown as KeyringModule
			)
		).toBeNull();
	});
});
