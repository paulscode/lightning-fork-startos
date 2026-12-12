import { T } from '@start9labs/start-sdk'
import { BackendId, backends } from './backends'
import { i18n } from './i18n'
import { gRPCPort, restPort } from './interfaces'
import { sdk } from './sdk'

export const lndDataDir = '/root/.lnd'
// Where the dashboard subcontainer mounts its own volume.
export const dashboardDataDir = '/data/dashboard'
export const bitcoindMnt = '/mnt/bitcoin'
export const mainVolumeHost = '/media/startos/volumes/main'
export const dashboardVolumeHost = '/media/startos/volumes/dashboard'

// For untrusted text passed as an i18n parameter. start-sdk 2 substituted
// with String.replace, which reads `$&`, `$'` and `` $` `` in the value as
// patterns, so this doubled every `$`. From 3.0.3 the SDK inserts a value
// verbatim, and doubling would show `$$`; it is kept, as the identity, to mark
// where text from outside the package reaches a message.
export const literal = (text: string) => text
// The watchtower *server* database (client sessions + their state-update
// backups), distinct from the wtclient db under data/graph. Deleted whenever
// the server is disabled — by the action and, as a backstop, by the migration.
export const watchtowerServerDir = `${mainVolumeHost}/data/watchtower`

/**
 * LND's own endpoints for its self-calls. Loopback rather than the bridge: the
 * bridge answers REST with the proxy's device cert, failing the `tls.cert` pin.
 */
export const selfRestUrl = `https://127.0.0.1:${restPort}`
export const selfGrpcHost = `127.0.0.1:${gRPCPort}`

/**
 * Environment for every lnd this package starts (both daemons, and the short
 * runs that create a wallet and migrate to SQLite): listen on plain TCP, not
 * MPTCP.
 *
 * Go 1.24 and later open every listener as MPTCP by default, and the published
 * remote-root exploit for CVE-2026-98432 (a use-after-free in the kernel's IPv4
 * TCP handshake) needs an MPTCP listener. This removes that path for lnd's peer,
 * gRPC and REST ports until StartOS ships a fixed kernel. It does not fix the
 * kernel bug, which a plain TCP listener still reaches. Neither image sets
 * GODEBUG, so nothing of theirs is overridden.
 */
export const lndEnv = { GODEBUG: 'multipathtcp=0' }

/**
 * A bridge address with the OS's bridge IP in place of its host. SDK 5's
 * `getBridgeAddress` names the host `startos.internal`, where SDK 2 gave that
 * IP. LND and the SHA256 node resolve the name for their RPC and ZMQ
 * connections (as lnd-startos leaves them), but the dashboard was only ever
 * given an IP, and what it does with a name is not this package's to know.
 * It gets this, with the port from the address (as bitcoin-core-startos
 * does).
 */
export async function bridgeIpAddress(
  effects: T.Effects,
  address: string,
): Promise<string> {
  return `${await sdk.getOsIp(effects)}:${new URL(`tcp://${address}`).port}`
}

/**
 * Connection settings for lnd.conf for the selected Bitcoin node. Each
 * address is its own `.const()` on a single string, so main re-runs only when
 * an address it uses actually changes (node install/uninstall/port-change),
 * not on a plain node update. The endpoints come from the selected package's
 * own `startos/utils.ts` (see backends.ts); the cookie is read through the
 * read-only mount of that package's volume.
 */
export const getBackendBundle = async (
  effects: T.Effects,
  backend: BackendId,
) => {
  const { endpoints, notifications } = backends[backend]

  const zmqAddr = (internalPort: number) =>
    sdk.host
      .getBridgeAddress(effects, {
        packageId: backend,
        hostId: endpoints.zmqHostId,
        internalPort,
      })
      .const()

  const rpchost = await sdk.host
    .getBridgeAddress(effects, {
      packageId: backend,
      hostId: endpoints.rpcHostId,
      internalPort: endpoints.rpcPort,
      ssl: false,
    })
    .const()

  // A backend that does not serve ZMQ is polled instead (see backends.ts);
  // every key of both modes is written so a switch between backends leaves
  // nothing of the other mode behind in lnd.conf.
  if (notifications === 'rpcpolling') {
    return {
      'bitcoin.node': 'bitcoind' as const,
      'bitcoind.rpchost': rpchost ?? undefined,
      'bitcoind.rpccookie': `${bitcoindMnt}/.cookie`,
      'bitcoind.zmqpubrawblock': undefined,
      'bitcoind.zmqpubrawtx': undefined,
      'bitcoind.rpcpolling': true,
      'bitcoind.blockpollinginterval': '10s',
      'bitcoind.txpollinginterval': '10s',
    }
  }

  const block = await zmqAddr(endpoints.zmqPortBlock)
  const tx = await zmqAddr(endpoints.zmqPortTransaction)

  return {
    'bitcoin.node': 'bitcoind' as const,
    'bitcoind.rpchost': rpchost ?? undefined,
    'bitcoind.rpccookie': `${bitcoindMnt}/.cookie`,
    'bitcoind.zmqpubrawblock': block ? `tcp://${block}` : undefined,
    'bitcoind.zmqpubrawtx': tx ? `tcp://${tx}` : undefined,
    'bitcoind.rpcpolling': undefined,
    'bitcoind.blockpollinginterval': undefined,
    'bitcoind.txpollinginterval': undefined,
  }
}

/**
 * Where the daemon records the outcome of its chain-identity check, next to
 * channel.backup: waiting (the node has not reached the BLAKE2b activation
 * height), confirmed, or refused with the reason. Read from the host path so
 * the health check works whether or not the subcontainer is up.
 */
/**
 * The Mempool apps the dashboard may take fee rates and transaction links
 * from, when installed: for each, the bridge address of the app's web UI
 * (its nginx serves the fee endpoint the app's own page reads, so the
 * dashboard shows the numbers that page shows) for the dashboard's own
 * requests, and the UI's LAN and onion addresses for the links a browser
 * follows. An app that is not installed resolves to nothing and is not
 * offered. Read once at start: an app installed later is picked up by a
 * restart of this service, which the dashboard's Mempool page says.
 */
export const mempoolApps = [
  { id: 'mempool', prefix: 'MEMPOOL_GUIDE' },
  { id: 'mempool-pruned', prefix: 'MEMPOOL_PRUNED' },
] as const
export const mempoolUiHostId = 'main'
export const mempoolUiPort = 8080

export const mempoolAppsEnv = async (
  effects: T.Effects,
): Promise<Record<string, string>> => {
  const env: Record<string, string> = {}
  for (const { id, prefix } of mempoolApps) {
    let api: string | null = null
    try {
      api = await sdk.host
        .getBridgeAddress(effects, {
          packageId: id,
          hostId: mempoolUiHostId,
          internalPort: mempoolUiPort,
          ssl: false,
        })
        .once()
    } catch (_e) {
      api = null
    }
    if (!api) continue
    env[`${prefix}_API`] = `http://${await bridgeIpAddress(effects, api)}`
    // The installed package's own title. The id "mempool" is both Start9's
    // Mempool and the Mempool Guide build, so the dashboard cannot name it
    // from the id alone; without a title it names both.
    try {
      const title = await sdk
        .getServiceManifest(effects, id, (m) => m?.title ?? null)
        .once()
      if (title) env[`${prefix}_NAME`] = title
    } catch (_e) {
      // The name is a convenience; the dashboard has a fallback.
    }
    try {
      // The app's web UI binding, with every address the host enabled for
      // it as a URL: the LAN name for a browser on the LAN, the onion
      // address for a page opened over Tor.
      const addresses = await sdk.host
        .get(
          effects,
          { hostId: mempoolUiHostId, packageId: id },
          (host) => {
            const info =
              host?.bindings?.[mempoolUiPort]?.interfaces?.webui?.addressInfo
            const urls = (info?.format() ?? []) as string[]
            return {
              lan: urls.filter((u) => /\.local(:\d+)?\/?$/.test(u)),
              onion: urls.filter((u) => /\.onion(:\d+)?\/?$/.test(u)),
            }
          },
        )
        .once()
      if (addresses?.lan[0]) env[`${prefix}_UI_URL`] = addresses.lan[0]
      if (addresses?.onion[0]) {
        env[`${prefix}_HIDDEN_SERVICE`] = addresses.onion[0].replace(
          /^https?:\/\//,
          '',
        )
      }
    } catch (_e) {
      // The addresses are a convenience for links; the rates still work.
    }
  }
  return env
}

export const chainIdentityHostPath = `${mainVolumeHost}/data/chain/bitcoin/mainnet/chain-identity.json`

export type ChainIdentityStatus = {
  state: 'waiting' | 'confirmed' | 'refused' | 'skipped'
  reason?: string
  network: string
  chain_hash: string
  activation_height: number
  activation_hash?: string
  node_headers?: number
  updated_at: string
}

export const mainMounts = sdk.Mounts.of().mountVolume({
  volume: sdk.volumes.main,
  subpath: null,
  mountpoint: lndDataDir,
  readonly: false,
})

export type GetInfo = {
  identity_pubkey: string
  alias: string
  uris: string[]
  num_peers: number
  synced_to_chain: boolean
  synced_to_graph: boolean
}

export function sleep(ms: number, abort?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    abort?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

export const channelBackupPath = `${lndDataDir}/data/chain/bitcoin/mainnet/channel.backup`
export const localRestoreBackupPath = `${lndDataDir}/channel.backup.startos-restore`
export const localRestoreBackupTempPath = `${localRestoreBackupPath}.tmp`
export const remoteRestoreDir = `${lndDataDir}/.channel-backup-restore`
export const backupAgentScript = '/usr/local/bin/backup-agent.sh'
export const backupFolderDefault = 'lnd-channel-backups'

// rclone's nextcloud vendor refuses any address that does not end in
// /remote.php/dav/files/USER — the form neither Nextcloud's UI nor StartOS's
// Nextcloud interface shows. From Start9's LND package, which runs the same
// completion over a saved address in a migration (versions/current.ts here).
export function nextcloudDavUrl(
  address: string,
  user: string,
  previousUser?: string,
): string {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw new Error(i18n('Nextcloud: that is not a valid address.'))
  }
  if (!user) return address

  const existing = url.pathname.match(/^(.*\/dav\/files\/)([^/]+)(\/.*)?$/)
  if (existing) {
    let pathUser = ''
    try {
      pathUser = decodeURIComponent(existing[2])
    } catch {}
    if (previousUser && previousUser !== user && pathUser === previousUser) {
      url.pathname = `${existing[1]}${encodeURIComponent(user)}${existing[3] ?? '/'}`
      return url.toString()
    }
    return address
  }

  const base = url.pathname
    .replace(/\/+$/, '')
    .replace(
      /\/(remote\.php\/(dav(\/files)?|webdav)|index\.php.*|apps\/.*)$/,
      '',
    )
  return `${url.origin}${base}/remote.php/dav/files/${encodeURIComponent(user)}/`
}

// Record an SSH server's host keys (an SFTP backup target, or a wallet
// import's origin). They are used only once the user has
// confirmed the fingerprints returned here.
export async function scanHostKeys(
  effects: T.Effects,
  host: string,
  port: string,
  label: string,
): Promise<{ knownHosts: string; fingerprints: string }> {
  return sdk.SubContainer.withTemp(
    effects,
    { imageId: 'lnd' },
    mainMounts,
    'keyscan',
    async (sub) => {
      const scan = await sub.exec(
        ['ssh-keyscan', '-T', '10', '-p', port, host],
        { timeout: 40_000 },
      )
      // Only whole key lines from a scan that finished: a cut-off run leaves
      // partial lines that ssh-keygen and rclone reject, or none at all.
      const lines = String(scan.stdout)
        .split('\n')
        .filter((l) => l && !l.startsWith('#'))
      const unreachable = i18n(
        '${label}: ${host} did not answer with a host key. Check the address and port, and that the server is reachable from here.',
        { label, host: literal(`${host}:${port}`) },
      )
      if (!lines.length) throw new Error(unreachable)
      if (
        scan.exitCode !== 0 ||
        !lines.every((l) =>
          /^\S+ (ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp(256|384|521)|sk-\S+) [A-Za-z0-9+/]+={0,2}$/.test(
            l,
          ),
        )
      )
        throw new Error(
          i18n(
            '${label}: the host key ${host} presented could not be read. Try again.',
            { label, host: literal(`${host}:${port}`) },
          ),
        )
      const knownHosts = lines.join('\n')
      const fp = await sub.exec(['ssh-keygen', '-lf', '-'], {
        input: knownHosts + '\n',
      })
      const fingerprints = String(fp.stdout)
        .split('\n')
        .filter((l) => l.trim())
      if (fp.exitCode !== 0 || fingerprints.length !== lines.length)
        throw new Error(
          i18n(
            '${label}: the host key ${host} presented could not be read. Try again.',
            { label, host: literal(`${host}:${port}`) },
          ),
        )
      return { knownHosts, fingerprints: fingerprints.join('\n') }
    },
  )
}
