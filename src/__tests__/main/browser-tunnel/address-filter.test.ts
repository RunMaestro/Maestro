import { describe, expect, it, vi } from 'vitest';
import {
	checkedLookup,
	isBlockedTunnelAddress,
	isBlockedTunnelHost,
} from '../../../main/browser-tunnel/address-filter';

const v4 = (address: string) => ({ address, family: 4 });
const v6 = (address: string) => ({ address, family: 6 });

/** What `net.connect` would be given to dial. */
async function dialed(host: string, answers: { address: string; family: number }[]) {
	const resolve = vi.fn(async () => answers);
	const lookup = await checkedLookup(host, resolve);
	const addresses = await new Promise((done) =>
		lookup(host, { all: true }, (_error, found) => done(found))
	);
	return { addresses, resolve };
}

describe('browser tunnel address filter', () => {
	it.each([
		'169.254.169.254',
		'169.254.0.1',
		'fe80::1',
		'fe80::1%en0',
		'febf::1',
		'fd00:ec2::254',
		'fd00:ec2::23',
		'fd20:ce::254',
		'100.100.100.200',
		'168.63.129.16',
		'::ffff:169.254.169.254',
		'::ffff:a9fe:a9fe',
		'0:0:0:0:0:ffff:a9fe:a9fe',
		'::a9fe:a9fe',
		'64:ff9b::a9fe:a9fe',
		'2002:a9fe:a9fe::1',
		'not an address',
		'',
	])('refuses %s', (address) => {
		expect(isBlockedTunnelAddress(address)).toBe(true);
	});

	it.each([
		'127.0.0.1',
		'::1',
		'::ffff:127.0.0.1',
		'0.0.0.0',
		'10.0.0.5',
		'172.16.0.1',
		'192.168.1.20',
		'100.64.0.10',
		'fd12:3456::1',
		'fec0::1',
		'169.253.255.255',
		'169.255.0.1',
		'93.184.216.34',
		'2606:4700::1111',
	])('allows %s', (address) => {
		expect(isBlockedTunnelAddress(address)).toBe(false);
	});

	it('judges a name only once it is resolved', () => {
		expect(isBlockedTunnelHost('metadata.example')).toBe(false);
		expect(isBlockedTunnelHost('169.254.169.254')).toBe(true);
	});

	it('refuses a name, or another spelling of the address, that resolves to metadata', async () => {
		for (const host of ['rebound.example', '2852039166', '0xa9fea9fe']) {
			await expect(checkedLookup(host, async () => [v4('169.254.169.254')])).rejects.toMatchObject({
				code: 'EBLOCKED',
			});
		}
		await expect(checkedLookup('169.254.169.254')).rejects.toMatchObject({ code: 'EBLOCKED' });
	});

	it('leaves out the bad addresses of a name that has a good one', async () => {
		const { addresses } = await dialed('studio.local', [v6('fe80::1%en0'), v4('192.168.1.20')]);
		expect(addresses).toEqual([v4('192.168.1.20')]);
	});

	it('hands over the addresses it checked, without a second lookup', async () => {
		const { addresses, resolve } = await dialed('localhost', [v6('::1'), v4('127.0.0.1')]);
		expect(addresses).toEqual([v6('::1'), v4('127.0.0.1')]);
		expect(resolve).toHaveBeenCalledTimes(1);
	});
});
