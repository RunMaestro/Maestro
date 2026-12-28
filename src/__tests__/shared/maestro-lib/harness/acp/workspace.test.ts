import { describe, expect, it } from 'vitest';
import {
	assertAcpDirectoryRoots,
	reachableAcpMcpServers,
	sameAcpDirectoryRoots,
} from '../../../../../shared/maestro-lib/harness/acp/workspace';

const grant = (path: string, read: boolean, write: boolean) => ({ path, read, write });

describe('assertAcpDirectoryRoots', () => {
	it('names every directory that is granted for reading only', () => {
		const grants = [
			grant('/data', true, true),
			grant('/docs', true, false),
			grant('/ref', true, false),
		];
		expect(() => assertAcpDirectoryRoots(grants, true)).toThrow('"/docs", "/ref"');
	});

	it('ignores a grant the user switched off, whatever the agent supports', () => {
		expect(assertAcpDirectoryRoots([grant('/off', false, false)], false)).toEqual([]);
		expect(
			assertAcpDirectoryRoots([grant('/off', false, false), grant(' /data ', true, true)], true)
		).toEqual(['/data']);
	});

	it('refuses any grant for an agent that takes none', () => {
		expect(() => assertAcpDirectoryRoots([grant('/data', true, true)], false)).toThrow(
			expect.objectContaining({ problem: 'directories-unsupported' })
		);
	});
});

it('compares directories without their order', () => {
	expect(sameAcpDirectoryRoots(['/a', '/b'], ['/b', '/a'])).toBe(true);
	expect(sameAcpDirectoryRoots(['/a', '/b'], ['/a'])).toBe(false);
});

it('keeps stdio servers always, and others only over a transport the agent advertised', () => {
	const stdio = { name: 'local', command: '/bin/node', args: [], env: [] };
	const http = { type: 'http' as const, name: 'web', url: 'https://example.com', headers: [] };
	const sse = { type: 'sse' as const, name: 'old', url: 'https://example.com', headers: [] };
	const servers = [stdio, http, sse];
	expect(reachableAcpMcpServers(servers, { mcpHttp: false, mcpSse: false })).toEqual([stdio]);
	expect(reachableAcpMcpServers(servers, { mcpHttp: true, mcpSse: false })).toEqual([stdio, http]);
});
