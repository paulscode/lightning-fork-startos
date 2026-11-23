import { readFile } from 'node:fs/promises'

/**
 * Whether the container can listen on IPv6, for StartOS 0.4.2's inbound IPv6
 * (lnd-startos #240). What needs it is gRPC: LND opens each rpclisten as tcp4
 * or tcp6, so IPv6 gRPC takes a [::] entry of its own, and a tcp6 listener
 * can't open where IPv6 is off, which would stop LND starting. The package
 * supports StartOS 0.4.0.2 and later, so it asks the container rather than
 * assuming: the kernel lists every IPv6 address it has in /proc/net/if_inet6,
 * ::1 included, and the file is missing or empty when IPv6 is off. The peer
 * and watchtower listeners are plain `tcp`, which Go opens dual-stack on a
 * wildcard address wherever IPv6 is available, 0.0.0.0 or [::] alike; they
 * follow the same rule so lnd.conf says what the sockets do.
 */
export async function containerHasIpv6(
  path = '/proc/net/if_inet6',
): Promise<boolean> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return hasIpv6Address(text)
}

/** Whether /proc/net/if_inet6's text lists at least one address. */
export function hasIpv6Address(ifInet6: string): boolean {
  return ifInet6.split('\n').some((line) => /^[0-9a-f]{32}\s/i.test(line))
}

/** The wildcard host LND's dual-stack listeners use: [::] or 0.0.0.0. */
export const listenHost = (ipv6: boolean) => (ipv6 ? '[::]' : '0.0.0.0')

/**
 * lnd.conf's listener settings. gRPC needs both families listed: LND opens
 * each rpclisten as tcp4 or tcp6, and a tcp6 wildcard is IPv6-only, so one
 * [::] entry would drop IPv4 gRPC, lncli's and the dashboard's 127.0.0.1
 * included. IPv4 stays first, because the REST proxy dials the first entry.
 * REST stays IPv4: StartOS proxies it over IPv4.
 */
export function lndListeners(ipv6: boolean): {
  listen: '[::]:9735' | '0.0.0.0:9735'
  rpclisten: ['0.0.0.0:10009', '[::]:10009'] | ['0.0.0.0:10009']
} {
  return ipv6
    ? { listen: '[::]:9735', rpclisten: ['0.0.0.0:10009', '[::]:10009'] }
    : { listen: '0.0.0.0:9735', rpclisten: ['0.0.0.0:10009'] }
}
