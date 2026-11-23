// Listening on IPv6 only where the container has it.
//   npx tsx --test tests/ipv6.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  containerHasIpv6,
  hasIpv6Address,
  listenHost,
  lndListeners,
} from '../startos/ipv6'

// /proc/net/if_inet6 on StartOS 0.4.2: loopback, the container's ULA and
// its link-local address.
const withV6 = [
  '00000000000000000000000000000001 01 80 10 80       lo',
  'fd000003000000008a5d47fffe9d17cb 02 40 00 00     eth0',
  'fe80000000000000885d47fffe9d17cb 02 40 20 80     eth0',
  '',
].join('\n')

test('an address listed means IPv6 is on; nothing listed means off', () => {
  assert.equal(hasIpv6Address(withV6), true)
  assert.equal(hasIpv6Address(withV6.split('\n')[0] + '\n'), true)
  assert.equal(hasIpv6Address(''), false)
  assert.equal(hasIpv6Address('\n'), false)
})

test('a missing file reads as no IPv6', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ipv6-'))
  assert.equal(await containerHasIpv6(join(dir, 'absent')), false)
  writeFileSync(join(dir, 'if_inet6'), withV6)
  assert.equal(await containerHasIpv6(join(dir, 'if_inet6')), true)
})

test('listeners: dual stack with IPv6, IPv4 only without', () => {
  assert.deepEqual(lndListeners(true), {
    listen: '[::]:9735',
    rpclisten: ['0.0.0.0:10009', '[::]:10009'],
  })
  assert.deepEqual(lndListeners(false), {
    listen: '0.0.0.0:9735',
    rpclisten: ['0.0.0.0:10009'],
  })
  assert.equal(listenHost(true), '[::]')
  assert.equal(listenHost(false), '0.0.0.0')
})
