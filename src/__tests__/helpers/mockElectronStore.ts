export interface MockElectronStoreOptions {
	/** Optional ledger array that records every constructor `options` object. */
	constructorCalls?: Array<Record<string, unknown>>;
}

export function createElectronStoreMock(options: MockElectronStoreOptions = {}) {
	const ledger = options.constructorCalls;
	return {
		default: class MockStore {
			data: Record<string, unknown>;
			options: Record<string, unknown>;
			constructor(storeOptions: Record<string, unknown> = {}) {
				this.options = storeOptions;
				this.data = { ...((storeOptions.defaults as Record<string, unknown>) ?? {}) };
				ledger?.push(storeOptions);
			}
			get(key: string, defaultValue?: unknown): unknown {
				if (Object.prototype.hasOwnProperty.call(this.data, key)) {
					return this.data[key];
				}
				return defaultValue;
			}
			set(key: string, value: unknown): void {
				this.data[key] = value;
			}
		},
	};
}

export interface FakeStore<T> {
	get(key: string, defaultValue?: unknown): unknown;
	set(key: string, value: unknown): void;
	_data: T;
}

export function makeFakeStore<T extends Record<string, unknown>>(data: T): FakeStore<T> {
	const _data = { ...data };
	return {
		_data,
		get(key: string, defaultValue?: unknown): unknown {
			if (Object.prototype.hasOwnProperty.call(_data, key)) {
				return (_data as Record<string, unknown>)[key];
			}
			return defaultValue;
		},
		set(key: string, value: unknown): void {
			(_data as Record<string, unknown>)[key] = value;
		},
	};
}

export async function createMockOsWithHomedir(
	importActual: () => Promise<typeof import('os')>,
	homeDir = '/Users/test'
) {
	const actual = await importActual();
	const homedir = () => homeDir;
	return {
		...actual,
		homedir,
		default: {
			...actual,
			homedir,
		},
	};
}
