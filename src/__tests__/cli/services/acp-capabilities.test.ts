import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAcpRecordSource } from '../../../cli/services/acp-capabilities';
import {
	acpLaunchId,
	deriveAcpCapabilities,
	setAcpRecordSource,
} from '../../../shared/acp/capabilities';
import { hasCapability } from '../../../shared/maestro-lib/providers/capabilities';
import { OPENCODE_INITIALIZE } from '../../fixtures/acp-handshakes';

let dir = '';
vi.mock('../../../cli/services/storage', () => ({ getConfigDir: () => dir }));

const OPENCODE = { toolType: 'acp', customPath: 'opencode', customArgs: 'acp' };

describe('installAcpRecordSource (CLI)', () => {
	const write = (content: string) =>
		fs.writeFileSync(path.join(dir, 'maestro-agent-capabilities.json'), content);

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-acp-caps-'));
		installAcpRecordSource();
	});

	afterEach(() => {
		setAcpRecordSource(undefined);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('reads what the desktop stored for this agent, and nothing for another', () => {
		expect(hasCapability(OPENCODE, 'supportsResume')).toBe(false);

		write(
			JSON.stringify({
				snapshots: {
					[acpLaunchId(OPENCODE)]: {
						status: 'ok',
						lastProbedAt: 1,
						acp: { negotiated: deriveAcpCapabilities(OPENCODE_INITIALIZE), observed: {} },
					},
				},
			})
		);
		expect(hasCapability(OPENCODE, 'supportsResume')).toBe(true);
		expect(hasCapability({ ...OPENCODE, customArgs: 'other' }, 'supportsResume')).toBe(false);
	});

	it.each([
		['not JSON', '{'],
		[
			'a snapshot of the wrong shape',
			JSON.stringify({ snapshots: { [acpLaunchId(OPENCODE)]: 1 } }),
		],
	])('grants nothing when the file is %s', (_label, content) => {
		write(content);
		expect(hasCapability(OPENCODE, 'supportsResume')).toBe(false);
	});
});
