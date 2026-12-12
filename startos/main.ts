import { FileHelper, utils, z } from '@start9labs/start-sdk'
import { manifest as bitcoinManifest } from 'bitcoin-core-startos/startos/manifest'
import { base64 } from 'rfc4648'
import { initializeWallet } from './actions/initializeWallet'
import {
  unlockWallet as unlockWalletAction,
  unlockWalletTaskId,
} from './actions/unlockWallet'
import { lndConfFile } from './fileModels/lnd.conf'
import { ImportPending, startupFlagsJson } from './fileModels/startupFlags.json'
import { isUnusableCopy } from './restoreErrors'
import { shape, storeJson } from './fileModels/store.json'
import { unlockStatusJson } from './fileModels/unlock-status.json'
import { i18n } from './i18n'
import { sdk } from './sdk'
import { migrateOnStart, needsSqliteMigration } from './sqliteBackend'
import {
  certPath,
  getLndState,
  isPastUnlock,
  parseGatewayReply,
  refusedWalletPassword,
  STATE_TIMED_OUT,
  UNLOCK_TIMEOUT_MS,
} from './walletUnlocker'
import { describeFailures } from './channelBackupStatus'
import {
  backupFailureShape,
  channelBackupStateJson,
  sha256ChannelBackupStateJson,
} from './fileModels/channel-backup-state.json'
import { channelBackupJson } from './fileModels/channel-backup.json'
import {
  backupAgentScript,
  bridgeIpAddress,
  bitcoindMnt,
  chainIdentityHostPath,
  ChainIdentityStatus,
  channelBackupPath,
  dashboardDataDir,
  dashboardVolumeHost,
  mainVolumeHost,
  getBackendBundle,
  GetInfo,
  literal,
  lndDataDir,
  lndEnv,
  localRestoreBackupPath,
  localRestoreBackupTempPath,
  remoteRestoreDir,
  mainMounts,
  selfGrpcHost,
  selfRestUrl,
  sleep,
  mempoolAppsEnv,
} from './utils'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import { writePublicCert } from './init/setupCerts'
import { get as httpGet } from 'http'
import {
  dashboardPort,
  gRPCPort,
  restPort,
  sha256PeerHostId,
  sha256PeerInterfaceId,
  watchtowerPort,
} from './interfaces'
import { backends, Sha256BackendId } from './backends'
import { DependencyStart, restartOnStaleMount } from './staleMount'
import { bounded, unanswered } from './boundedCheck'
import { changeSignal, changeTrigger } from './changeTrigger'
import { rotationRetry } from './rotationRetry'
import { containerHasIpv6, listenHost, lndListeners } from './ipv6'
import {
  sha256BitcoindMnt,
  sha256DashboardMnt,
  sha256DashboardSubpath,
  sha256GrpcPort,
  sha256NodeCommand,
  Sha256Logging,
  sha256PasswordFile,
  sha256RpcHost,
  sha256WalletExists,
  sha256ChannelsToRestore,
  sha256NodeDir,
  sha256AdminMacaroon,
  sha256SecretsDir,
  sha256Backends,
} from './sha256Node'

// Bounded by the channel db an origin node hands over — multi-GB on a busy
// routing node, off a USB disk, over LAN. The SDK's 30 s exec default would
// SIGKILL the copy long before it finished.
const IMPORT_TIMEOUT_MS = 6 * 60 * 60_000

// Well past the observed 36 s – 2 m 37 s a healthy node takes to reach
// synced_to_graph, so crossing it means the elected peer is not answering.
const GRAPH_SYNC_SLOW_MS = 15 * 60_000

const BLOCK_PROBE_INTERVAL_MS = 5 * 60_000
// Starts in a row that retry an unconfirmed macaroon root key rotation by
// restarting; past it, the request waits for the next start.
const MAX_UNCONFIRMED_ROTATIONS = 3

// getinfo's block_height follows headers, which keep arriving while block
// fetches fail, so the probe asks LND for the tip block itself. busybox
// `timeout` bounds lncli inside the container: the SDK's own timeout kills
// only start-container's wrapper and orphans lncli
// (Start9Labs/start-technologies#4054). start-container reports a SIGTERM
// death as success, so success is the marker, not the exit code.
const fetchTipBlock = `set -o pipefail
hash=$(timeout 30 lncli --rpcserver="$1" chain getbestblock | jq -r .block_hash) || exit
timeout 60 lncli --rpcserver="$1" chain getblock --hash "$hash" >/dev/null && echo fetched`

// GET /ping on the dashboard: its version, platform and whether a password is
// set; null when it is not listening or does not answer within five seconds.
function dashboardPing(
  port: number,
): Promise<{ platform?: string; auth?: string } | null> {
  return new Promise((resolve) => {
    const req = httpGet(
      { host: '127.0.0.1', port, path: '/ping', timeout: 5_000 },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => {
          try {
            resolve(JSON.parse(data))
          } catch {
            resolve(null)
          }
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
  })
}

// LND gates synced_to_graph on one elected peer, and holds every other peer
// passive until it finishes — so one unresponsive peer stalls all gossip, and
// from getinfo alone that looks identical to a large backfill. Elapsed time is
// what separates them.
function graphSyncMessage(info: GetInfo, pendingSince: number | null) {
  if (info.num_peers === 0) {
    return i18n('Waiting for peers')
  }

  const elapsed = pendingSince === null ? 0 : Date.now() - pendingSince
  if (elapsed < GRAPH_SYNC_SLOW_MS) {
    return i18n('Syncing to graph')
  }

  return i18n(
    'Graph sync has not completed in ${minutes} min (peers: ${peers}). LND retries with another peer every hour.',
    { minutes: Math.floor(elapsed / 60_000), peers: info.num_peers },
  )
}

// What `backup-agent.sh --pull` prints.
const pullSummary = z.looseObject({
  retrieved: z.array(z.enum(['gdrive', 'dropbox', 'nextcloud', 'sftp'])),
  unreachable: z.array(backupFailureShape),
})

/** Coarse age for a health message: seconds -> "3m" / "5h" / "2d". */
function ago(seconds: number): string {
  if (seconds < 90) return `${seconds}s`
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`
  if (seconds < 172800) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86400)}d`
}

type UnlockError = { kind: 'passphrase' | 'lnd'; message: string }

export const main = sdk.setupMain(async ({ effects }) => {
  // The channel-backup checks re-run as soon as their settings or recorded
  // outcome change (the Continuous Backups action, the agent writing a
  // result), not up to 30 s later. Subscribed once per effects: made in the
  // daemon chain, they would stack.
  const backupChanged = changeSignal([
    (cb) => channelBackupJson.read().onChange(effects, cb),
    (cb) => channelBackupStateJson.read().onChange(effects, cb),
  ])
  const sha256BackupChanged = changeSignal([
    (cb) => channelBackupJson.read().onChange(effects, cb),
    (cb) => sha256ChannelBackupStateJson.read().onChange(effects, cb),
  ])
  /**
   * ======================== Setup (optional) ========================
   */
  console.info(i18n('Starting LND!'))

  const store = await storeJson
    .read((s) => ({
      walletPassword: s.walletPassword,
      watchtowerClients: s.watchtowerClients,
      backend: s.backend,
      bridgeSha256Backend: s.bridgeSha256Backend,
    }))
    .const(effects)
  if (!store) {
    throw new Error('No store.json')
  }
  // The mode is the absence of the stored password, nothing else: one write of
  // store.json turns it on or off, and that write already restarts main.
  const coldStorage = !store.walletPassword
  // One task and one notification per lock, not one per poll: each is latched
  // only once it succeeds, and retried on the next poll until then.
  const lockNoticed = { task: false, notified: false }
  const attempt = (label: string, run: () => Promise<unknown>) =>
    run().then(
      () => true,
      (e) => {
        console.error(label, e)
        return false
      },
    )

  const onWalletLocked = async () => {
    if (!lockNoticed.task) {
      lockNoticed.task = await attempt('failed to post the unlock task', () =>
        sdk.action.createOwnTask(effects, unlockWalletAction, 'important', {
          reason: i18n('LND is locked until you enter the wallet password'),
          replayId: unlockWalletTaskId,
        }),
      )
    }
    // Cold storage means every restart takes the node offline until someone
    // acts, so it has to reach the user rather than only the dashboard.
    if (!lockNoticed.notified) {
      lockNoticed.notified = await attempt('failed to notify', () =>
        sdk.notification.create(effects, {
          level: 'warning',
          title: i18n('Wallet Locked'),
          message: i18n(
            'LND has restarted and is waiting for its wallet password. It cannot route, send or receive until you run Unlock Wallet.',
          ),
        }),
      )
    }
  }

  // Left by a lifecycle that ran with the mode on, or re-posted by one after
  // Turn Off had cleared it.
  if (!coldStorage) {
    await attempt('failed to clear the unlock task', () =>
      sdk.action.clearTask(effects, unlockWalletTaskId),
    )
  }

  // One-time startup flags live outside store.json — read with `.once`, not the
  // `.const` watch above — so flipping them back after startup doesn't restart
  // main. The action that sets resetWalletTransactions restarts LND itself via
  // sdk.restart; here we only consume and then clear.
  const startupFlags = await startupFlagsJson.read().once()
  if (!startupFlags) {
    throw new Error('No startup-flags.json')
  }
  const { resetWalletTransactions, restore, rotateMacaroonRootKey } =
    startupFlags
  let notified = startupFlags.notified
  let graphSyncPendingSince: number | null = null
  let blockProbe: {
    at: number
    error: string | null
    failures: number
    notified: boolean
  } | null = null
  let unlockError: UnlockError | null = null

  const conf = await lndConfFile.read().const(effects)
  if (!conf) {
    throw new Error('No lnd.conf')
  }

  // The selected node, not a hardcoded `bitcoind`: both packages share a
  // volume id and layout, so the mountpoint stays constant and only the
  // source changes.
  const backend = store.backend
  // The verdict on disk belongs to the previous run, possibly against a
  // different node. Drop it so the Chain Identity check can never show a
  // stale success (or a stale refusal) for the node selected now.
  await rm(chainIdentityHostPath, { force: true })
  const bitcoindSettings = await getBackendBundle(effects, backend)
  // The same node, for the dashboard's sync display: host and port apart,
  // since the dashboard takes them as two variables. Split at the last
  // colon, and unbracketed, for a bridge address that is IPv6. The host as
  // the bridge IP, which is what the dashboard was always given (see
  // bridgeIpAddress).
  const dashboardRpc = await (async () => {
    const bridged = bitcoindSettings['bitcoind.rpchost']
    const rpchost = bridged
      ? await bridgeIpAddress(effects, bridged)
      : '127.0.0.1:8332'
    const colon = rpchost.lastIndexOf(':')
    const host = colon === -1 ? rpchost : rpchost.slice(0, colon)
    const port = colon === -1 ? '8332' : rpchost.slice(colon + 1)
    return { host: host.replace(/^\[|\]$/g, ''), port }
  })()
  // The Tor package's SOCKS proxy (init/watchTorSocks.ts writes it to
  // lnd.conf), for the dashboard to reach a service for paying Bitcoin
  // invoices at an onion address. Passed as ONION_PROXY_*, which the
  // dashboard uses for onions only: as TOR_PROXY_* it would route the price
  // feeds through it as well, and break them on a server without Tor.
  const onionProxy = (() => {
    const socks = String(conf['tor.socks'] ?? '')
    const colon = socks.lastIndexOf(':')
    if (colon <= 0) return {}
    return {
      ONION_PROXY_IP: socks.slice(0, colon).replace(/^\[|\]$/g, ''),
      ONION_PROXY_PORT: socks.slice(colon + 1),
    }
  })()

  // The Mempool apps the dashboard can reach, for fee rates and links.
  const mempoolEnv = await mempoolAppsEnv(effects)

  // Enforce backend bundle — ensures rpchost, rpccookie, zmq, fee.url stay in
  // sync. This write also re-renders the conf through the file-model schema,
  // which forces db.use-native-sql (CLI-only now) and the obsolete onion-message
  // keys (custom-init/nodeann/message — bit 39 crashes on 0.21, see lnd.conf.ts)
  // to undefined, stripping any an upgraded node still carries.
  // The listeners, dual-stack on [::] where the container has IPv6
  // (startos/ipv6.ts). The watchtower's address is the user's to turn on, so
  // only an enabled one is rewritten, to the same host.
  const ipv6 = await containerHasIpv6()
  const towerListen = conf['watchtower.listen']?.length
    ? { 'watchtower.listen': [`${listenHost(ipv6)}:${watchtowerPort}`] }
    : {}
  await lndConfFile.merge(
    effects,
    { ...bitcoindSettings, ...lndListeners(ipv6), ...towerListen },
    { allowWriteAfterConst: true },
  )

  const { walletPassword, watchtowerClients } = store

  // Which of the node's volumes to read its RPC cookie from (lnd-startos
  // #243): `public`, which holds only the cookie and the prune flag, where
  // the installed node declares one (Start9's Bitcoin from 31.2:4, the
  // BLAKE2b Companion from 29.5.0:2), else `main`, the whole data directory,
  // wallets included. Decided by the node's manifest, never by looking for
  // the folder: StartOS deletes a volume only on uninstall, so a `public`
  // left by another node can still hold a dead cookie. Reactive, so updating
  // the node restarts this onto the right volume. Both have `.cookie` at the
  // root and mount at the same place. Cast because the locked manifest
  // types predate the volume; the id is passed through as given.
  const nodeVolume = (await sdk
    .getServiceManifest(effects, backend, (m) =>
      m?.volumes.includes('public') ? 'public' : 'main',
    )
    .const()) as 'main'

  const mounts = mainMounts.mountDependency<typeof bitcoinManifest>({
    dependencyId: backend as 'bitcoind',
    volumeId: nodeVolume,
    mountpoint: bitcoindMnt,
    subpath: null,
    readonly: true,
  })

  const lndSub = sdk.SubContainer.of(
    effects,
    { imageId: 'lnd' },
    mounts,
    'lnd-sub',
  )

  // Restart only when the node writes a replacement cookie — an absent cookie
  // means the node is down, and stopping LND then hangs its shutdown.
  await FileHelper.string(`${await lndSub.rootfs}${bitcoindMnt}/.cookie`)
    .read(
      (cookie) => cookie,
      (prev, next) => next === null || prev === next,
    )
    .const(effects)
  await restartOnStaleMount(
    effects,
    backend,
    backends[backend].healthChecks[0],
    `${await lndSub.rootfs}${bitcoindMnt}/.cookie`,
  )

  // LND reads its TLS pair once at startup, so re-running main is what carries
  // a reissued certificate — a new address on the gRPC interface — to a client.
  // Not armed ahead of a preparatory phase, which a re-run would abandon, and
  // not armed later in that run either: the reconciler swaps to the LND chain
  // without re-running main, so a cert reissued then waits for the next start.
  if (!startupFlags.importPending && !(await needsSqliteMigration())) {
    await FileHelper.string(certPath).read().const(effects)
  }

  // Native SQL lives on the CLI, not the conf (see lnd.conf.ts).
  const lndArgs: string[] = ['--db.use-native-sql']

  if (resetWalletTransactions) {
    lndArgs.push('--reset-wallet-transactions')
  }

  /**
   * ======================== Daemons ========================
   *
   * Three chains, one at a time, swapped by the reconciler: import → bolt →
   * SQLite conversion → LND. Each is returned from the `Daemons.dynamic`
   * builder below, whose `.const()` reads are its swap triggers — a change to
   * one of them re-runs the builder and reconciles the difference, without
   * restarting main.
   *
   * Both preparatory phases have to live here rather than ahead of the chain:
   * an action is capped at 120 s by StartOS, and awaiting hours of work inside
   * `setupMain` would leave the service stuck on "starting" with no health
   * checks, no logs of its own, and no way to stop it. As phases they report
   * progress through health checks and the service is running throughout.
   */

  /**
   * Run `assets/import-<source>.sh`, which stops LND on the origin node, copies
   * its data directory into the main volume, and leaves the origin's wallet
   * password at /tmp/old-store.json for us to adopt. Scheduled by the Initialize
   * Wallet action, which has already verified these credentials work.
   */
  const importChain = (source: ImportPending['source']) => {
    const name = i18n('Wallet Import')
    // Consecutive failures within this chain's lifetime — the oneshot's fn
    // re-runs on retry, but this closure is built once per reconcile.
    let failures = 0

    return sdk.Daemons.of(effects).addOneshot('import', {
      subcontainer: sdk.SubContainer.of(
        effects,
        { imageId: 'lnd' },
        mainMounts.mountAssets({ subpath: null, mountpoint: '/scripts' }),
        `import-${source}`,
      ),
      exec: {
        fn: async (subcontainer, abort) => {
          try {
            // Read the pending import here, not in the builder above: the
            // reconciler's configHash cannot see fn closures, so when only the
            // credentials change (corrected via a fresh Initialize Wallet run)
            // the rebuilt chain diffs to "leave alone" and the running daemon
            // survives — this re-read on each retry is what picks the new
            // credentials up.
            const pending = await startupFlagsJson
              .read((f) => f.importPending)
              .once()
            if (!pending) return null
            // Scheduled before host keys were pinned: nothing goes to an
            // origin whose key the user has not confirmed.
            if (!pending.knownHosts) {
              throw new Error(
                i18n(
                  "The origin's host key has not been verified. Run Initialize Wallet again.",
                ),
              )
            }
            const { label, env } = {
              umbrel: {
                label: 'Umbrel',
                env: {
                  UMBREL_HOST: pending.host,
                  UMBREL_PASS: pending.password,
                },
              },
              mynode: {
                label: 'myNode',
                env: {
                  MYNODE_HOST: pending.host,
                  MYNODE_PASS: pending.password,
                },
              },
              startos: {
                label: 'StartOS',
                env: {
                  STARTOS_HOST: pending.host,
                  STARTOS_PASS: pending.password,
                },
              },
            }[pending.source]
            await sdk.setHealth(effects, {
              id: 'import',
              name,
              result: 'loading',
              message: i18n(
                'Importing LND data from ${source}. Stopping the origin node and copying its data can take hours on a large node.',
                { source: label },
              ),
            })

            // Hand the abort signal to the copy: a stop leaves this fn running
            // until it returns, so without it stopping the service would wait
            // out the whole transfer. A killed copy is safe to repeat — the
            // pending flag is still set and the origin is not released until
            // the script's last step.
            const res = await subcontainer.exec(
              ['sh', `/scripts/import-${pending.source}.sh`],
              {
                env: { ...env, KNOWN_HOSTS: pending.knownHosts },
                timeout: IMPORT_TIMEOUT_MS,
                abort,
              },
            )
            if (res.exitCode !== 0) {
              const stderr = String(res.stderr)
                .trim()
                .split('\n')
                .slice(-3)
                .join(' ')
              throw new Error(`Import from ${label} failed: ${stderr}`)
            }

            const dump = await subcontainer.exec(['cat', '/tmp/old-store.json'])
            const oldStore =
              dump.exitCode === 0 && typeof dump.stdout === 'string'
                ? shape.safeParse(JSON.parse(dump.stdout))
                : null
            if (!oldStore?.success || !oldStore.data.walletPassword) {
              throw new Error(
                i18n(
                  'Failed to read the wallet password from the origin node.',
                ),
              )
            }

            // Adopt the origin's password before clearing the flag. An
            // interruption between the two only repeats the import; the reverse
            // order could leave imported data behind with no password that
            // opens it, which is what the conversion phase then fails on.
            //
            // store.json is `.const`-watched above, so this write does restart
            // main — allowWriteAfterConst only suppresses the write's own guard
            // (fileHelper.ts), not the watch. The teardown that follows aborts
            // this fn's signal but awaits its promise, so the two writes below
            // still land and the restarted main opens on the conversion phase.
            await storeJson.merge(
              effects,
              { walletPassword: oldStore.data.walletPassword },
              { allowWriteAfterConst: true },
            )

            await sdk.setHealth(effects, {
              id: 'import',
              name,
              result: 'success',
              message: i18n('Imported LND data from ${source}.', {
                source: label,
              }),
            })

            // Swaps this phase out for whatever the data needs next.
            await startupFlagsJson.merge(effects, { importPending: false })
            return null
          } catch (e) {
            // A oneshot's own health is internal to the chain — the SDK
            // publishes nothing for it — so every exit path has to leave this
            // check at a terminal result of its own, or a failed import shows
            // as an idle service.
            await sdk.setHealth(effects, {
              id: 'import',
              name,
              result: 'failure',
              message: utils.asError(e).message,
            })
            // Three straight failures is not a blip. The action is hidden and
            // its critical task was cleared when the migration was scheduled,
            // so without this there is no UI route back to correct the address
            // or password, or to fall back to Start Fresh — the exact dead end
            // this feature exists to avoid. Re-posting the critical task also
            // stops the service, which is what ends the retry loop; the
            // pending flag stays set so the wallet-exists guard knows any
            // copied data is an incomplete import.
            failures += 1
            if (failures >= 3 && !abort.aborted) {
              await sdk.action
                .createOwnTask(effects, initializeWallet, 'critical', {
                  reason: i18n(
                    'The wallet migration failed and needs attention',
                  ),
                })
                .catch((err) =>
                  console.error(
                    'failed to re-post the initialize-wallet task',
                    err,
                  ),
                )
            }
            throw e
          }
        },
      },
      requires: [],
    })
  }

  /**
   * Convert an imported bolt database to SQLite before LND opens it. Reports its
   * own phases through the `db-migration` health check and, on success, writes
   * the completion flag that swaps this phase out for LND (sqliteBackend.ts).
   */
  const conversionChain = () =>
    sdk.Daemons.of(effects).addOneshot('db-conversion', {
      subcontainer: null,
      exec: {
        // The conversion drives nested runUntilSuccess chains that take no
        // abort signal, and teardown awaits this fn — so without the race a
        // Stop would wait out the whole conversion. On abort the fn unblocks
        // and throws; the abandoned run keeps going only until main's context
        // leaves and reaps its chains. That interruption is the same one a
        // power cut inflicts, which the conversion is built to resume from.
        fn: async (_, abort) => {
          try {
            await Promise.race([
              migrateOnStart(effects),
              new Promise<never>((_resolve, reject) => {
                const stop = () =>
                  reject(new Error('Stopped during the database conversion'))
                if (abort.aborted) return stop()
                abort.addEventListener('abort', stop, { once: true })
              }),
            ])
          } catch (e) {
            if (!abort.aborted) {
              await sdk.setHealth(effects, {
                id: 'db-migration',
                name: i18n('Database Conversion'),
                result: 'failure',
                message: utils.asError(e).message,
              })
            }
            throw e
          }
          return null
        },
      },
      requires: [],
    })

  // LND has been behind the chain: once that has lasted five minutes, and
  // every five minutes after, have it fetch the tip block. Returns the last
  // fetch's error, or null while none has failed. Two failures in a row send
  // one notification per episode; the episode ends when LND catches up.
  const blockFetchError = async (signal?: AbortSignal) => {
    const now = Date.now()
    const probe = (blockProbe ??= {
      at: now,
      error: null,
      failures: 0,
      notified: false,
    })
    if (now - probe.at < BLOCK_PROBE_INTERVAL_MS) return probe.error
    const res = await lndSub
      .exec(['sh', '-c', fetchTipBlock, 'sh', selfGrpcHost], {
        timeout: 120_000,
        abort: signal,
      })
      .catch(() => null)
    // A probe cut short by a stop counts as neither a failure nor a probe,
    // as in lnd-startos.
    signal?.throwIfAborted()
    probe.at = now
    if (!res) return probe.error
    if (String(res.stdout).trim() === 'fetched') {
      probe.error = null
      probe.failures = 0
      return null
    }
    const stderr = String(res.stderr).trim()
    console.warn('sync-progress: LND could not fetch the tip block', {
      exitCode: res.exitCode,
      stderr: stderr.slice(-2_000),
    })
    const error =
      res.exitCode === 143 || res.exitCode === null
        ? i18n('timed out')
        : stderr
            .split('\n')
            .at(-1)!
            .replace(/^\[lncli\] (rpc error: code = \w+ desc = )?/, '') ||
          `exit code ${res.exitCode}`
    probe.error = error
    probe.failures += 1
    if (probe.failures >= 2 && !probe.notified) {
      probe.notified = await attempt('failed to notify', () =>
        sdk.notification.create(effects, {
          level: 'error',
          title: i18n('LND Is Not Seeing New Blocks'),
          message: i18n(
            'Bitcoin is not serving blocks to LND, so LND cannot see new blocks or respond in time to a channel breach or an expiring HTLC. Check the Bitcoin node chosen under Select Node. Last error: ${error}',
            { error: literal(error) },
          ),
        }),
      )
    }
    return error
  }

  // The bridge's own SHA256 Lightning node, when Lightning Fork runs one
  // (sha256Node.ts): a stock lnd that starts once Lightning Fork has written
  // its wallet password, reading the node on the SHA256 chain chosen in the
  // Bridge action. Present while the bridge is on in that mode, and after,
  // while that node has a wallet (it may hold channels); nothing about it
  // shows on a node that never ran one.
  const sha256Backend = store.bridgeSha256Backend as Sha256BackendId | null
  const sha256Supervised =
    !!conf['bridgerpc.enabled'] && !!conf['bridgerpc.sha256.supervised']
  // Running for the bridge, or still running after it, once it has a wallet
  // (sha256WalletExists says why).
  const sha256Wanted = sha256Supervised || (await sha256WalletExists())
  // Restored from a backup with the bridge not running it: its channels wait
  // until it is, and the health check says so.
  const sha256Restore = !sha256Wanted && (await sha256ChannelsToRestore())
  // Select Node refuses this, but a store from before that check, or one
  // edited by hand, can still name the same package for both chains.
  const sha256Conflict =
    sha256Wanted && !!sha256Backend && sha256Backend === backend
  const sha256Rpc =
    sha256Wanted && sha256Backend && sha256Backend !== backend
      ? await sha256RpcHost(effects, sha256Backend)
      : null
  // The same choice of volume as for Lightning Fork's own node (nodeVolume
  // below): the SHA256 node's `public` where its manifest declares one
  // (Knots pre-RDTS from 29.3:33, Start9's Bitcoin from 31.2:4), else `main`.
  const sha256NodeVolume = sha256Rpc
    ? ((await sdk
        .getServiceManifest(effects, sha256Backend as string, (m) =>
          m?.volumes.includes('public') ? 'public' : 'main',
        )
        .const()) as 'main')
    : ('main' as const)
  // Where that node's daemon leaves its credentials for the dashboard; a
  // subpath mount needs the directory to exist.
  if (sha256Rpc) {
    await mkdir(`${dashboardVolumeHost}/${sha256DashboardSubpath}`, {
      recursive: true,
    })
    for (const dir of [sha256NodeDir, sha256SecretsDir])
      await mkdir(`${mainVolumeHost}${dir.slice(lndDataDir.length)}`, {
        recursive: true,
        mode: 0o700,
      })
  }
  // Its onion, when the operator added one to its peer interface: the only
  // address it advertises, so the server's own is never handed out. Its
  // peers through Lightning Fork's Tor, as Lightning Fork's own are.
  const sha256Extra: string[] = []
  if (sha256Rpc) {
    const onions =
      (await sdk.host
        .getOwn(effects, sha256PeerHostId, (host) => {
          const iface =
            host &&
            Object.values(host.bindings)
              .flatMap((b) => Object.values(b.interfaces))
              .find((i) => i.id === sha256PeerInterfaceId)
          if (!iface) return [] as string[]
          return iface.addressInfo.public
            .filter({
              predicate: ({ metadata }) =>
                metadata.kind === 'plugin' && metadata.packageId === 'tor',
            })
            .format() as string[]
        })
        .const()) ?? []
    for (const onion of onions)
      sha256Extra.push(
        `--externalip=${onion.replace(/^[a-z]+:\/\//, '').replace(/\/$/, '')}`,
      )
    // Tor as Lightning Fork has it: off when it is off, every peer
    // through Tor when it sends clearnet through Tor too, and its DNS
    // server for the seeds (which StartOS's egress needs; watchTorDns).
    if (conf['tor.active'] && conf['tor.socks']) {
      sha256Extra.push('--tor.active', `--tor.socks=${conf['tor.socks']}`)
      if (conf['tor.skip-proxy-for-clearnet-targets'])
        sha256Extra.push('--tor.skip-proxy-for-clearnet-targets')
      if (conf['tor.dns']) sha256Extra.push(`--tor.dns=${conf['tor.dns']}`)
    }
  }
  const withSha256Node = <C extends { addDaemon: any; addHealthCheck: any }>(
    chain: C,
    logging: Sha256Logging,
    // When its node last started, or null: see sha256NodeStart.
    nodeStart: number | null,
  ): C => {
    // Said rather than left blank: without it the bridge only reports that
    // its node is not ready, which reads as starting for ever.
    if (sha256Conflict)
      return chain.addHealthCheck('sha256-lnd', {
        ready: {
          display: i18n('SHA256 Lightning Node'),
          fn: () => ({
            result: 'failure' as const,
            message: i18n(
              'The node chosen for it in Bridge is the one Lightning Fork reads, on the BLAKE2b chain. Choose a node on the SHA256 chain in Bridge, or another node in Select Node.',
            ),
          }),
        },
        requires: [],
      }) as C
    if (sha256Restore)
      return chain.addHealthCheck('sha256-lnd', {
        ready: {
          display: i18n('SHA256 Lightning Node'),
          // Not red: there may be no channels at all (lnd writes a
          // channel backup even with none), and nothing is wrong yet.
          fn: () => ({
            result: 'disabled' as const,
            message: i18n(
              'Restored from a backup. Turn the bridge on in Bridge, with "Lightning Fork runs one", to bring this node back and recover any channels it had.',
            ),
          }),
        },
        requires: [],
      }) as C
    // No address: the chosen node is not installed or not running. The
    // dependency shows it too; said here so the bridge's own check is not
    // left to read as starting for ever.
    if (!sha256Rpc || !sha256Backend)
      return sha256Wanted && sha256Backend
        ? (chain.addHealthCheck('sha256-lnd', {
            ready: {
              display: i18n('SHA256 Lightning Node'),
              fn: () => ({
                result: 'starting' as const,
                waiting: true,
                message: i18n(
                  'Waiting for its node on the SHA256 chain, ${name}: install or start it.',
                  { name: literal(sha256Backends[sha256Backend].title) },
                ),
              }),
            },
            requires: [],
          }) as C)
        : chain
    // Only its own directory and the one Lightning Fork keeps its
    // password and macaroons in, not the main volume, which also holds
    // Lightning Fork's wallet. (Both exist: mkdir below.)
    const sub = sdk.SubContainer.of(
      effects,
      { imageId: 'sha256-lnd' },
      sdk.Mounts.of()
        .mountVolume({
          volume: sdk.volumes.main,
          subpath: 'sha256-node',
          mountpoint: sha256NodeDir,
          readonly: false,
        })
        .mountVolume({
          volume: sdk.volumes.main,
          subpath: sha256SecretsDir.slice(lndDataDir.length + 1),
          mountpoint: sha256SecretsDir,
          readonly: false,
        })
        .mountDependency<typeof bitcoinManifest>({
          dependencyId: sha256Backend as 'bitcoind',
          volumeId: sha256NodeVolume,
          mountpoint: sha256BitcoindMnt,
          subpath: null,
          readonly: true,
        })
        .mountVolume({
          volume: sdk.volumes.dashboard,
          subpath: sha256DashboardSubpath,
          mountpoint: sha256DashboardMnt,
          readonly: false,
        }),
      // Named for its node's start, so each start of that node rebuilds
      // this with its data mounted again once its RPC is ready: a mount made
      // once keeps the directory it was made from, and a failed install of
      // the node puts its data back by renaming another into place, after
      // which its new cookie would never show here. On an ordinary restart
      // of the node the cookie watch below has usually restarted lnd once
      // already; the rebuild restarts it again, with the node up both times.
      nodeStart === null ? 'sha256-lnd-sub' : `sha256-lnd-sub-${nodeStart}`,
    )
    let sha256DownSince: number | null = null
    return (
      chain
        .addDaemon('sha256-lnd', {
          subcontainer: sub,
          exec: {
            command: sha256NodeCommand(
              sha256Rpc,
              sha256Extra,
              logging,
              listenHost(ipv6),
            ),
            env: lndEnv,
          },
          ready: {
            display: i18n('SHA256 Lightning Node'),
            // Its wallet's state, which it answers without a macaroon: a port
            // that listens says only that lnd is up, which it is long before it
            // has a wallet.
            fn: bounded(async (signal) => {
              const res = await sub
                .exec(
                  [
                    'lncli',
                    `--rpcserver=127.0.0.1:${sha256GrpcPort}`,
                    `--tlscertpath=${sha256NodeDir}/tls.cert`,
                    `--macaroonpath=${sha256AdminMacaroon}`,
                    'state',
                  ],
                  { timeout: 15_000, abort: signal },
                )
                .catch(() => null)
              let state = ''
              try {
                state =
                  res && res.exitCode === 0
                    ? JSON.parse(String(res.stdout)).state
                    : ''
              } catch {
                state = ''
              }
              if (state === 'SERVER_ACTIVE') {
                sha256DownSince = null
                return {
                  result: 'success' as const,
                  message: sha256Supervised
                    ? i18n('Running for the bridge')
                    : i18n('Running, watching its channels'),
                }
              }
              // Up and answering, but not serving yet: lnd says RPC_ACTIVE
              // all the while it catches up with its chain, which after a
              // restore or with its chain node syncing can take hours.
              if (
                state === 'RPC_ACTIVE' ||
                state === 'UNLOCKED' ||
                state === 'WAITING_TO_START'
              ) {
                sha256DownSince = null
                return {
                  result: 'starting' as const,
                  message: i18n('Syncing to chain'),
                }
              }
              const waiting =
                state === 'NON_EXISTING' ||
                (await stat(
                  `${mainVolumeHost}${sha256PasswordFile.slice(lndDataDir.length)}`,
                ).then(
                  () => false,
                  () => true,
                ))
              // Not answering for minutes once it has its password is not starting:
              // a wrong cookie, its chain node down, a crash loop. Said, with
              // where to look, rather than "Starting" for ever.
              if (waiting) {
                sha256DownSince = null
              } else {
                sha256DownSince ??= Date.now()
                if (Date.now() - sha256DownSince > 5 * 60_000)
                  return {
                    result: 'failure' as const,
                    message: i18n(
                      "Not answering for several minutes. Check its node on the SHA256 chain is running, and this service's logs.",
                    ),
                  }
              }
              return {
                result: 'starting',
                message: waiting
                  ? i18n('Waiting for the bridge to set it up')
                  : i18n('Starting'),
              }
            }, unanswered),
          },
          // Not lnd: this node watches its own channels, and must go on doing
          // so while Lightning Fork restarts or is unhealthy.
          requires: [],
        })
        // Its channel.backup off the server too, to the targets set up for
        // Lightning Fork's (Back Up Channels), in this node's own folder: a
        // second agent with this node's file and identity, and its own state.
        .addDaemon('sha256-channel-backup-agent', {
          subcontainer: sdk.SubContainer.of(
            effects,
            { imageId: 'lnd' },
            mainMounts,
            'sha256-channel-backup-sub',
          ),
          exec: {
            command: ['sh', backupAgentScript],
            env: {
              CHANNEL_BACKUP_FILE: `${sha256NodeDir}/data/chain/bitcoin/mainnet/channel.backup`,
              LNCLI_RPCSERVER: `127.0.0.1:${sha256GrpcPort}`,
              LNCLI_LNDDIR: sha256NodeDir,
              BACKUP_STATE_FILE: `${lndDataDir}/.channel-backup-sha256-state.json`,
              BACKUP_LOCK_FILE: `${lndDataDir}/.channel-backup-sha256.lock`,
              BACKUP_RESTORE_DIR: `${lndDataDir}/.channel-backup-sha256-restore`,
              BACKUP_WORK_DIR: '/tmp/lnd-channel-backup-sha256',
              BACKUP_LOG_TAG: 'sha256-channel-backup',
              // Recreated from the same seed, it writes to the old node's
              // folder: keep what is there before its first copy.
              BACKUP_KEEP_FIRST: '1',
            },
          },
          ready: {
            display: null,
            fn: async () => ({ result: 'success', message: null }),
          },
          requires: ['sha256-lnd'],
        })
        .addHealthCheck('sha256-channel-backup', {
          ready: {
            display: i18n('Bridge Node Channel Backup'),
            trigger: changeTrigger(sha256BackupChanged, 30_000, 5_000),
            fn: bounded(async () => {
              const cfg = await channelBackupJson.read().once()
              if (
                ![cfg?.gdrive, cfg?.dropbox, cfg?.nextcloud, cfg?.sftp].some(
                  (t) => t?.enabled,
                )
              )
                return {
                  result: 'disabled' as const,
                  message: i18n(
                    'No off-server target. channel.backup travels only inside the StartOS backups you take yourself, so channels opened since your last one are not covered.',
                  ),
                }
              const state = await sha256ChannelBackupStateJson.read().once()
              if (state?.failures.length)
                return {
                  result: 'failure' as const,
                  message: describeFailures(state.failures),
                }
              if (state?.lastSuccess)
                return {
                  result: 'success' as const,
                  message: i18n('Copied to every enabled target ${ago} ago', {
                    ago: ago(
                      Math.max(
                        0,
                        Math.floor(Date.now() / 1000) - state.lastSuccess,
                      ),
                    ),
                  }),
                }
              return {
                result: 'starting' as const,
                message: i18n(
                  "No channel.backup yet: the bridge's SHA256 node writes it each time it starts, once it has caught up with its chain.",
                ),
              }
            }, unanswered),
          },
          requires: ['sha256-channel-backup-agent'],
        }) as C
    )
  }

  const lndChain = (
    sha256Logging: Sha256Logging,
    sha256NodeStart: number | null,
  ) => {
    let lastLndState: string | null = null
    // A timeout means LND accepted the connection, so its last answer still
    // stands.
    const lndStateNow = async () => {
      const state = await getLndState(STATE_TIMED_OUT)
      if (state !== STATE_TIMED_OUT) lastLndState = state
      return { state: lastLndState, slow: state === STATE_TIMED_OUT }
    }
    const chain = sdk.Daemons.of(effects)
      .addOneshot('stage-local-restore', () =>
        restore
          ? {
              subcontainer: lndSub,
              exec: {
                fn: async (subcontainer, abort) => {
                  const res = await subcontainer.exec(
                    [
                      'sh',
                      '-c',
                      `rm -f '${localRestoreBackupTempPath}'; if [ -s '${channelBackupPath}' ]; then cp '${channelBackupPath}' '${localRestoreBackupTempPath}' && mv -f '${localRestoreBackupTempPath}' '${localRestoreBackupPath}'; elif [ -e '${channelBackupPath}' ]; then echo 'channel.backup is empty' >&2; exit 1; else rm -f '${localRestoreBackupPath}'; fi`,
                    ],
                    { timeout: 60_000, abort },
                  )
                  if (res.exitCode !== 0) {
                    throw new Error(
                      `failed to stage the StartOS channel backup: ${String(res.stderr).trim()}`,
                    )
                  }
                  return null
                },
              },
              requires: [],
            }
          : null,
      )
      .addDaemon('lnd', {
        exec: { command: ['lnd', ...lndArgs], env: lndEnv },
        subcontainer: lndSub,
        ready: {
          display: i18n('LND Server'),
          fn: bounded(async () => {
            const { state, slow } = await lndStateNow()
            // Any non-success here stops every daemon that requires `lnd`.
            // WAITING_TO_START (255) is earliest in the state machine — the
            // wallet unlocker sub-server isn't up yet, so don't let the
            // unlock-wallet oneshot fire. LOCKED onward means the unlocker
            // endpoint is serving.
            if (!state || state === 'WAITING_TO_START') {
              return { result: 'starting', message: null }
            }
            return {
              result: 'success',
              message: slow
                ? i18n('LND is running but slow to respond')
                : i18n('LND is ready'),
            }
          }, unanswered),
        },
        requires: restore ? ['stage-local-restore'] : [],
      })
      .addOneshot('unlock-wallet', {
        exec: {
          fn: async (subcontainer, abort) => {
            // Provenance for Turn On and Unlock Wallet: only an unlock this
            // oneshot itself performed sets the first, and every lifecycle
            // starts with neither.
            await unlockStatusJson.write(effects, {
              storedPasswordVerified: false,
              storedPasswordRefused: false,
            })
            // Only unlockwallet applies a restore's recovery window or a
            // transaction reset; changepassword, the only way to rotate the
            // macaroon root key, applies neither.
            const unlockOnly = restore || resetWalletTransactions
            // Under Cold Storage Mode the user unlocks, so a revocation queued
            // before Turn On stays armed until a start with the mode off.
            const rotateRootKey = rotateMacaroonRootKey && !coldStorage
            // Whether a call of this oneshot's own opened the wallet, and
            // whether that call was a changepassword.
            let opened = false
            let changed = false
            while (true) {
              if (abort.aborted) {
                console.log('wallet-unlock aborted')
                return null
              }

              // Skip the unlock call (and its noisy LND error log) only when
              // the wallet is strictly past LOCKED. Per stateservice.proto:
              //   NON_EXISTING=0, LOCKED=1, UNLOCKED=2, RPC_ACTIVE=3,
              //   SERVER_ACTIVE=4, WAITING_TO_START=255.
              // WAITING_TO_START means "not started yet" — keep polling.
              const state = await getLndState()
              if (isPastUnlock(state)) {
                console.log(`wallet-unlock skipped, state=${state}`)
                // Whoever opened it, the task is done.
                if (coldStorage) {
                  await attempt('failed to clear the unlock task', () =>
                    sdk.action.clearTask(effects, unlockWalletTaskId),
                  )
                }
                lockNoticed.task = lockNoticed.notified = false
                unlockError = null
                break
              }
              if (state !== 'LOCKED') {
                // NON_EXISTING, WAITING_TO_START, or endpoint unreachable —
                // wallet unlocker isn't ready for a POST yet.
                await sleep(2_000)
                continue
              }

              // Cold storage: the password is off the server, so this oneshot
              // waits for the user to unlock rather than unlocking itself. It
              // must keep waiting rather than return — sync-progress and what
              // waits behind it require it, and completing here would release
              // those against a locked wallet and skip the flag clearing below.
              if (coldStorage) {
                await onWalletLocked()
                await sleep(5_000)
                continue
              }

              if (!walletPassword)
                throw new Error('Wallet Password is undefined!')

              const pw = base64.stringify(Buffer.from(walletPassword, 'latin1'))
              // changepassword also unlocks, so it replaces the unlock call
              // rather than joining it. Passing the same password back is what
              // keeps this a macaroon rotation and not a password change; LND
              // regenerates the root key and rewrites every macaroon file.
              const body = rotateRootKey
                ? JSON.stringify({
                    current_password: pw,
                    new_password: pw,
                    new_macaroon_root_key: true,
                  })
                : restore
                  ? JSON.stringify({
                      wallet_password: pw,
                      recovery_window: 2_500,
                    })
                  : JSON.stringify({ wallet_password: pw })
              const res = await subcontainer.exec(
                [
                  'curl',
                  '--no-progress-meter',
                  '-X',
                  'POST',
                  '--cacert',
                  `${lndDataDir}/tls.cert`,
                  rotateRootKey
                    ? `${selfRestUrl}/v1/changepassword`
                    : `${selfRestUrl}/v1/unlockwallet`,
                  '--data-binary',
                  '@-',
                ],
                { input: body, timeout: UNLOCK_TIMEOUT_MS },
              )
              const stdout = res.stdout.toString().trim()
              const reply = parseGatewayReply(stdout)
              const message =
                typeof reply?.message === 'string' && reply.message.trim()
                  ? reply.message.trim()
                  : null

              // A successful rotation response carries the new admin macaroon.
              console.log('wallet-unlock response', {
                exitCode: res.exitCode,
                stdout: rotateRootKey ? '(redacted)' : stdout,
                stderr: String(res.stderr).trim(),
              })
              // Only a reply carrying the new admin macaroon proves a rotation:
              // a timed-out or cut-off curl leaves stdout empty.
              if (
                res.exitCode === 0 &&
                (rotateRootKey
                  ? typeof reply?.admin_macaroon === 'string' &&
                    reply.admin_macaroon.length > 0
                  : stdout === '{}' ||
                    stdout.includes('wallet already unlocked'))
              ) {
                if (!rotateRootKey) {
                  unlockError = null
                  // A wallet found already open proves nothing about the
                  // stored password.
                  await unlockStatusJson.merge(effects, {
                    storedPasswordVerified: stdout === '{}',
                    storedPasswordRefused: false,
                  })
                }
                opened = rotateRootKey || stdout === '{}'
                changed = rotateRootKey
                break
              }
              if (!rotateRootKey) {
                unlockError = message
                  ? {
                      kind: refusedWalletPassword.test(message)
                        ? 'passphrase'
                        : 'lnd',
                      message,
                    }
                  : null
                if (unlockError?.kind === 'passphrase') {
                  await unlockStatusJson.merge(effects, {
                    storedPasswordRefused: true,
                  })
                }
              }
              await sleep(10_000)
            }
            // Cleared here, not from a dependent oneshot: a restart lands in
            // the window between the two and arms the flag for every start after.
            //
            // changepassword hands the unlock to LND before it waits for the
            // admin macaroon, so a reply lost to a timeout still leaves LND
            // unlocked, and the loop above then sees it past LOCKED with no
            // proof the root key changed. Such an unlock keeps every request
            // armed; so does a rotation, for the reset it did not apply.
            const unresolvedChange = rotateRootKey && !opened
            // A box whose reply is lost every time would restart forever:
            // after 3 starts in a row without a confirmation the request
            // stays armed for the next start, but this one carries on, and
            // the user is told once.
            const retry = rotationRetry(
              unresolvedChange,
              (await startupFlagsJson.read().once())?.unconfirmedRotations ?? 0,
              MAX_UNCONFIRMED_ROTATIONS,
            )
            await startupFlagsJson.merge(effects, {
              ...(changed || unresolvedChange
                ? {}
                : { resetWalletTransactions: false }),
              ...(changed ? { rotateMacaroonRootKey: false } : {}),
              unconfirmedRotations: retry.tries,
            })
            if (retry.notify)
              await attempt('failed to notify', () =>
                sdk.notification.create(effects, {
                  level: 'warning',
                  title: i18n('Revoke Macaroons could not be confirmed'),
                  message: i18n(
                    'LND took the request for a new macaroon root key but did not confirm it after 3 tries, so earlier macaroons may still work. Lightning Fork keeps running and tries again at its next start. If this repeats, check that LND has enough time and disk to start, then run Revoke Macaroons again.',
                  ),
                }),
              )
            // Restart before releasing what requires this oneshot (the
            // restore among them), so the next start unlocks with
            // unlockwallet, or retries the rotation. A failed restart request
            // is retried rather than releasing the chain.
            if (retry.restart || (changed && unlockOnly)) {
              await new Promise<void>((resolve) => {
                if (abort.aborted) return resolve()
                abort.addEventListener('abort', () => resolve(), { once: true })
                void (async () => {
                  while (!abort.aborted) {
                    try {
                      await sdk.restart(effects)
                      return
                    } catch (e) {
                      console.error('failed to restart for the unlock', e)
                      await sleep(5_000, abort)
                    }
                  }
                })()
              })
            }
            return null
          },
        },
        subcontainer: lndSub,
        requires: ['lnd'],
      })
      .addHealthCheck('wallet-unlock', {
        ready: {
          display: i18n('Wallet Unlock'),
          trigger: sdk.trigger.statusTrigger(30_000, {
            starting: 1_000,
            failure: 10_000,
          }),
          fn: bounded(async () => {
            const { state } = await lndStateNow()
            if (state === 'LOCKED' && unlockError) {
              return {
                result: 'failure',
                message:
                  unlockError.kind === 'passphrase'
                    ? i18n('LND refused the stored wallet password: ${error}', {
                        error: literal(unlockError.message),
                      })
                    : i18n('LND could not unlock the wallet: ${error}', {
                        error: literal(unlockError.message),
                      }),
              }
            }
            // Under cold storage a locked wallet is not a passing phase: the
            // node stays offline until someone acts, so it has to read as a
            // fault rather than as start-up.
            if (state === 'LOCKED' && coldStorage) {
              return {
                result: 'failure',
                message: i18n('Locked. Run Unlock Wallet to bring LND online.'),
              }
            }
            if (isPastUnlock(state)) {
              return { result: 'success', message: i18n('Wallet is unlocked') }
            }
            return { result: 'starting', message: null }
          }, unanswered),
        },
        requires: ['lnd'],
      })
      .addHealthCheck('chain-identity', {
        ready: {
          display: i18n('Chain Identity'),
          trigger: sdk.trigger.statusTrigger(30_000, {
            starting: 2_000,
            loading: 5_000,
            failure: 10_000,
          }),
          fn: bounded(async () => {
            // The daemon writes this file before its RPC server is up and
            // exits on a refusal, so this check must not depend on the lnd
            // daemon being healthy (it never is while the node is refused)
            // nor soften failures during a grace period; it reads the host
            // path and nothing else. A missing file means the check has not
            // run yet in this run of the service (it runs after wallet
            // unlock, and main deletes the previous run's file at start).
            let status: ChainIdentityStatus
            try {
              status = JSON.parse(
                await readFile(chainIdentityHostPath, 'utf8'),
              ) as ChainIdentityStatus
            } catch {
              return {
                result: 'starting',
                message: i18n(
                  'Waiting for the daemon to check which chain the Bitcoin node is on',
                ),
              }
            }
            switch (status.state) {
              case 'confirmed':
                return {
                  result: 'success',
                  message: i18n(
                    'On the Bitcoin BLAKE2b chain: block ${height} is ${hash}',
                    {
                      height: String(status.activation_height),
                      hash: literal(status.activation_hash ?? ''),
                    },
                  ),
                }
              case 'waiting':
                return {
                  result: 'loading',
                  message: i18n(
                    'Waiting for the Bitcoin node to reach block ${height} (it has ${headers}); the chain cannot be identified before then',
                    {
                      height: String(status.activation_height),
                      headers: String(status.node_headers ?? 0),
                    },
                  ),
                }
              case 'refused':
                return {
                  result: 'failure',
                  message: i18n(
                    'The selected Bitcoin node is not on the Bitcoin BLAKE2b chain. Choose a Bitcoin Knots node (29.4.1 or later) or the BLAKE2b Companion under Select Node. Detail: ${reason}',
                    { reason: literal(status.reason ?? '') },
                  ),
                }
              case 'skipped':
                // Only an integration build writes this; a release build
                // never does.
                return {
                  result: 'success',
                  message: i18n(
                    'Chain check skipped: this is an integration build',
                  ),
                }
              default:
                return {
                  result: 'failure',
                  message: i18n(
                    'Unknown chain-identity state ${state}; treat the node as unverified',
                    { state: literal(String(status.state)) },
                  ),
                }
            }
          }, unanswered),
          gracePeriod: 0,
        },
        requires: [],
      })
      .addHealthCheck('sync-progress', {
        ready: {
          display: i18n('Network and Graph Sync Progress'),
          fn: bounded(async (signal) => {
            let res
            try {
              // The SDK's own timeout orphans lncli (see fetchTipBlock).
              res = await lndSub.exec(
                [
                  'timeout',
                  '25',
                  'lncli',
                  `--rpcserver=${selfGrpcHost}`,
                  'getinfo',
                ],
                { timeout: 30_000, abort: signal },
              )
            } catch {
              signal?.throwIfAborted()
              // The LND subcontainer can be momentarily absent while main is
              // re-running (e.g. Bitcoin's .cookie rotates on its restart,
              // which tears down lnd-sub to rebuild it). With no PID 1 in the
              // subcontainer, exec can't join its namespaces and throws a
              // filesystem I/O error (".../proc/1/ns/pid: No such file or
              // directory") instead of returning a result. Treat that as "still
              // coming up" — the lnd daemon's own `ready` check reflects a
              // genuine crash separately.
              return { message: i18n('LND is starting…'), result: 'starting' }
            }
            if (
              res.exitCode === 0 &&
              res.stdout !== '' &&
              typeof res.stdout === 'string'
            ) {
              const info: GetInfo = JSON.parse(res.stdout)

              if (info.synced_to_graph) {
                graphSyncPendingSince = null
              } else if (graphSyncPendingSince === null) {
                graphSyncPendingSince = Date.now()
              }

              if (info.synced_to_chain) {
                blockProbe = null
              } else {
                const error = await blockFetchError(signal)
                if (error !== null) {
                  return {
                    message: i18n(
                      'Bitcoin is not serving blocks to LND: ${error}',
                      { error: literal(error) },
                    ),
                    result: 'loading',
                  }
                }
              }

              if (info.synced_to_chain && info.synced_to_graph) {
                // Here rather than in a oneshot requiring this check: the
                // oneshot re-launched and stopped on every flap of it. The
                // closure flag rules within a lifecycle; the on-disk flag
                // re-seeds it at the next start.
                if (!notified) {
                  notified = await attempt('failed to notify', async () => {
                    await sdk.notification.create(effects, {
                      level: 'success',
                      title: i18n('Sync Complete'),
                      message: i18n('LND is synced to chain and graph.'),
                    })
                    await startupFlagsJson.merge(effects, { notified: true })
                  })
                }
                return {
                  message: i18n('Synced to chain and graph'),
                  result: 'success',
                }
              } else if (!info.synced_to_chain && info.synced_to_graph) {
                return {
                  message: i18n('Syncing to chain'),
                  result: 'loading',
                }
              } else if (!info.synced_to_graph && info.synced_to_chain) {
                return {
                  message: graphSyncMessage(info, graphSyncPendingSince),
                  result: 'loading',
                }
              }

              return {
                message: i18n('Syncing to graph and chain'),
                result: 'loading',
              }
            }

            // `lncli getinfo` only succeeds once LND's RPC server is fully
            // active, and its start-up refusal changes wording per LND
            // release, so a failure is read against /v1/state instead: once
            // that has reported SERVER_ACTIVE, LND is up and its RPCs are
            // stalled, not starting. A genuine crash is owned by the lnd
            // daemon, which the SDK marks failed when the process exits.
            if ((await lndStateNow()).state === 'SERVER_ACTIVE') {
              return {
                message: i18n('LND is running but not responding'),
                result: 'loading',
              }
            }
            return {
              message: i18n('LND is starting…'),
              result: 'starting',
            }
          }, unanswered),
        },
        requires: ['lnd', 'unlock-wallet'],
      })
      .addOneshot('restore', () =>
        restore
          ? {
              subcontainer: lndSub,
              exec: {
                fn: async (subcontainer, abort) => {
                  const run = (command: string[], timeout: number) =>
                    subcontainer.exec(command, { timeout, abort })
                  const tail = (out: unknown) =>
                    String(out).trim().split('\n').slice(-2).join(' ')
                  const warning = i18n(
                    'Lightning Labs strongly recommends against continuing to use a LND node after running restorechanbackup. Please recover and sweep any remaining funds to another wallet. Afterwards LND should be uninstalled. LND can then be re-installed fresh if you would like to continue using LND.',
                  )
                  const notice = (message: string) =>
                    sdk.setHealth(effects, {
                      id: 'restored',
                      name: i18n('Backup Restoration Detected'),
                      message,
                      result: 'failure',
                    })

                  // restorechanbackup answers "server is still in the process
                  // of starting" until SERVER_ACTIVE, which waits on the chain
                  // sync.
                  const deadline = Date.now() + 60 * 60_000
                  while ((await getLndState()) !== 'SERVER_ACTIVE') {
                    if (abort.aborted)
                      throw new Error('aborted before LND finished starting')
                    if (Date.now() > deadline)
                      throw new Error(
                        'LND did not finish starting within an hour',
                      )
                    await sleep(5_000, abort)
                  }

                  // Every copy is offered and LND keeps the union: it skips
                  // channels it already holds, so nothing has to be compared.
                  let noticed = false
                  const offer = async (path: string, label: string) => {
                    if (!noticed) {
                      await notice(warning)
                      noticed = true
                    }
                    const res = await run(
                      [
                        'lncli',
                        `--rpcserver=${selfGrpcHost}`,
                        'restorechanbackup',
                        '--multi_file',
                        path,
                      ],
                      3_600_000,
                    )
                    if (res.exitCode === 0) {
                      console.log(`restored channels from ${label}`)
                      return
                    }
                    const reason = tail(res.stderr)
                    // Only a file LND cannot open is the copy's own fault:
                    // another seed's, or damaged.
                    if (isUnusableCopy(reason)) {
                      console.warn(
                        `skipped the channel.backup from ${label}: ${reason}`,
                      )
                      return
                    }
                    throw new Error(
                      `restorechanbackup failed for ${label}: ${reason}`,
                    )
                  }

                  const staged = await run(
                    ['test', '-s', localRestoreBackupPath],
                    30_000,
                  )
                  if (staged.exitCode === 0) {
                    await offer(localRestoreBackupPath, 'the StartOS backup')
                  } else if (staged.exitCode !== 1) {
                    throw new Error(
                      `failed to check the staged channel backup: ${tail(staged.stderr)}`,
                    )
                  }

                  // A target that cannot be reached is waited for: its copy may
                  // be the only one holding a channel opened since the StartOS
                  // backup. Clearing the target's credentials ends the wait.
                  const offered = new Set<string>()
                  let identityMisses = 0
                  while (true) {
                    const pull = await run(
                      ['sh', backupAgentScript, '--pull'],
                      600_000,
                    )
                    // 7: the agent could not learn the node's identity,
                    // which names its folder on each target. LND is up by
                    // now, so that is a getinfo that failed this once;
                    // ask again shortly rather than abandon the restore.
                    if (pull.exitCode === 7) {
                      identityMisses += 1
                      // An hour of it is not a one-off: fail as before.
                      if (identityMisses > 120)
                        throw new Error(
                          `could not retrieve the channel backups: LND has not reported the node's identity for an hour: ${tail(pull.stderr)}`,
                        )
                      if (identityMisses === 10)
                        await notice(
                          `${warning} ${i18n(
                            "The channel backups cannot be retrieved yet: LND has not reported the node's identity, which names its folder on each backup target.",
                          )}`,
                        )
                      await sleep(30_000, abort)
                      if (abort.aborted)
                        throw new Error('aborted while waiting for LND')
                      continue
                    }
                    identityMisses = 0
                    if (pull.exitCode !== 0 && pull.exitCode !== 6) {
                      throw new Error(
                        `could not retrieve the channel backups: ${tail(pull.stderr)}`,
                      )
                    }
                    const summary = pullSummary.parse(
                      JSON.parse(String(pull.stdout).trim()),
                    )
                    for (const provider of summary.retrieved) {
                      if (offered.has(provider)) continue
                      await offer(`${remoteRestoreDir}/${provider}`, provider)
                      offered.add(provider)
                    }
                    if (pull.exitCode === 0) break
                    await notice(
                      `${warning} ${i18n(
                        'A backup target has not answered, so the channel.backup it holds has not been restored yet: ${detail} To stop waiting for it, clear its saved credentials in Configure Channel Backups.',
                        {
                          detail: literal(
                            describeFailures(summary.unreachable),
                          ),
                        },
                      )}`,
                    )
                    await sleep(300_000, abort)
                    if (abort.aborted)
                      throw new Error('aborted while waiting for a target')
                  }

                  const removed = await run(
                    [
                      'rm',
                      '-rf',
                      localRestoreBackupPath,
                      localRestoreBackupTempPath,
                      remoteRestoreDir,
                    ],
                    30_000,
                  )
                  if (removed.exitCode !== 0) {
                    throw new Error(
                      `failed to remove the staged channel backups: ${tail(removed.stderr)}`,
                    )
                  }
                  await startupFlagsJson.merge(effects, { restore: false })
                  return null
                },
              },
              requires: ['lnd', 'unlock-wallet'],
            }
          : null,
      )
      .addHealthCheck('reachability', () =>
        !conf.externalip?.length && !conf.externalhosts?.length
          ? {
              ready: {
                display: i18n('Node Reachability'),
                fn: () => ({
                  result: 'disabled',
                  message: i18n(
                    'Your node can peer with other nodes, but other nodes cannot peer with you. Optionally add a Tor domain, public domain, or public IP address to change this behavior.',
                  ),
                }),
              },
              requires: ['lnd'],
            }
          : null,
      )
      .addOneshot('add-watchtowers', () =>
        watchtowerClients.length > 0
          ? ({
              subcontainer: lndSub,
              exec: {
                fn: async (subcontainer: typeof lndSub, abort) => {
                  // The form is the list of towers: one removed from it is
                  // removed from LND too, which otherwise keeps using it.
                  // Only towers this package added are reachable here, since
                  // the form is the only way to add one on StartOS.
                  const wanted = new Set(
                    (watchtowerClients || []).map((uri) =>
                      uri.split('@')[0].trim().toLowerCase(),
                    ),
                  )
                  const listed = await subcontainer.exec(
                    [
                      'lncli',
                      `--rpcserver=${selfGrpcHost}`,
                      'wtclient',
                      'towers',
                    ],
                    { abort },
                  )
                  let known: string[] = []
                  try {
                    if (listed.exitCode === 0)
                      known = (
                        (
                          JSON.parse(String(listed.stdout)) as {
                            towers?: { pubkey: string }[]
                          }
                        ).towers ?? []
                      ).map((t) => t.pubkey.toLowerCase())
                  } catch {
                    console.log(
                      `Could not read the watchtower list: ${String(listed.stderr)}`,
                    )
                  }
                  for (const pubkey of known) {
                    if (abort.aborted || wanted.has(pubkey)) continue
                    const removed = await subcontainer.exec(
                      [
                        'lncli',
                        `--rpcserver=${selfGrpcHost}`,
                        'wtclient',
                        'remove',
                        pubkey,
                      ],
                      { abort },
                    )
                    console.log(
                      removed.exitCode === 0
                        ? `Watchtower ${pubkey} removed: no longer configured`
                        : `Error removing watchtower ${pubkey}: ${String(removed.stderr)}`,
                    )
                  }

                  // Setup watchtowers at runtime because for some reason they can't be setup in lnd.conf
                  for (const tower of watchtowerClients || []) {
                    if (abort.aborted) break
                    console.log(`Watchtower client adding ${tower}`)
                    let res = await subcontainer.exec(
                      [
                        'lncli',
                        `--rpcserver=${selfGrpcHost}`,
                        'wtclient',
                        'add',
                        tower,
                      ],
                      { abort },
                    )

                    if (
                      res.exitCode === 0 &&
                      res.stdout !== '' &&
                      typeof res.stdout === 'string'
                    ) {
                      console.log(`Result adding tower ${tower}: ${res.stdout}`)
                    } else {
                      console.log(
                        `Error adding tower ${tower}: ${String(res.stderr)}`,
                      )
                    }
                  }
                  return null
                },
              },
              requires: ['lnd', 'unlock-wallet', 'sync-progress'],
            } as const)
          : null,
      )
      .addDaemon('channel-backup-agent', {
        subcontainer: sdk.SubContainer.of(
          effects,
          { imageId: 'lnd' },
          mounts,
          'channel-backup-sub',
        ),
        exec: { command: ['sh', backupAgentScript] },
        ready: {
          display: null,
          fn: async () => ({ result: 'success', message: null }),
        },
        requires: restore
          ? ['lnd', 'unlock-wallet', 'restore']
          : ['lnd', 'unlock-wallet'],
      })
      .addHealthCheck('channel-backup', {
        ready: {
          display: i18n('Channel Backup'),
          // No longer interval on failure: a failure within the first 10 s
          // shows as starting, and LND's actions stay disabled until the next
          // check (see AGENTS.md). A change to either file runs it at once.
          trigger: changeTrigger(backupChanged, 30_000, 5_000),
          fn: bounded(async () => {
            const cfg = await channelBackupJson.read().once()
            if (
              ![cfg?.gdrive, cfg?.dropbox, cfg?.nextcloud, cfg?.sftp].some(
                (t) => t?.enabled,
              )
            ) {
              return {
                result: 'disabled',
                message: i18n(
                  'No off-server target. channel.backup travels only inside the StartOS backups you take yourself, so channels opened since your last one are not covered.',
                ),
              }
            }
            const state = await channelBackupStateJson.read().once()
            if (state?.failures.length) {
              return {
                result: 'failure',
                message: describeFailures(state.failures),
              }
            }
            if (state?.lastSuccess) {
              return {
                result: 'success',
                message: i18n('Copied to every enabled target ${ago} ago', {
                  ago: ago(
                    Math.max(
                      0,
                      Math.floor(Date.now() / 1000) - state.lastSuccess,
                    ),
                  ),
                }),
              }
            }
            return {
              result: 'starting',
              message: i18n(
                'No channel.backup yet: LND writes it each time it starts, once it has caught up with the chain.',
              ),
            }
          }, unanswered),
        },
        requires: ['channel-backup-agent'],
      })
      // A copy of tls.cert, alone in main's public/ folder, for packages that
      // depend on this one: they mount main with subpath 'public' read-only
      // (dependency mounts honour readonly) and see the certificate and
      // nothing else, not the macaroons or the wallet beside it. A folder
      // rather than the file itself, because a bind mount of a single file
      // keeps the old one after a replace, and setupCerts reissues tls.cert
      // when the container's or the node's addresses change. Rewritten at
      // every start, to match the cert LND starts with: main re-runs when
      // tls.cert is reissued, but only where its watch is armed (above, not
      // in a run that started with an import or a conversion pending, which
      // keeps both the copy and LND on the old cert until the next start).
      // setupCerts writes the first copy, in init.
      .addOneshot('public-tls-cert', {
        subcontainer: null,
        exec: {
          fn: async (_, abort) => {
            while (!abort.aborted) {
              try {
                await writePublicCert(await readFile(certPath))
                return null
              } catch (e) {
                // setupCerts writes tls.cert in init, so this only retries a
                // read or a write that failed.
                console.log(`public tls.cert not ready yet: ${String(e)}`)
                await sleep(2_000, abort)
              }
            }
            return null
          },
        },
        requires: ['lnd'],
      })
      // The dashboard's credentials: copies of tls.cert and admin.macaroon
      // in the dashboard's own volume, so the dashboard mounts nothing of
      // LND's. (The SDK's own-volume mounts ignore `readonly`, so a mount of
      // the LND volume would have been writable by a browser-facing Node app;
      // narrowing it to the mainnet directory would still have covered
      // wallet.db.) Fresh at every start: main re-runs when tls.cert is
      // reissued where its watch is armed (see public-tls-cert), and a
      // macaroon rotation happens inside unlock-wallet, which this waits for
      // in the lifecycle that rotates.
      .addOneshot('dashboard-credentials', {
        subcontainer: null,
        exec: {
          fn: async (_, abort) => {
            const copies: Array<[string, string]> = [
              [certPath, `${dashboardVolumeHost}/tls.cert`],
              [
                `${mainVolumeHost}/data/chain/bitcoin/mainnet/admin.macaroon`,
                `${dashboardVolumeHost}/admin.macaroon`,
              ],
            ]
            while (!abort.aborted) {
              try {
                for (const [from, to] of copies) {
                  const bytes = await readFile(from)
                  // Never through whatever is at the .tmp path: the
                  // dashboard can write its volume, and a link it left
                  // there would aim this copy anywhere. Removed, then
                  // created afresh (wx fails rather than follow one).
                  await rm(`${to}.tmp`, { force: true })
                  await writeFile(`${to}.tmp`, bytes, {
                    mode: 0o600,
                    flag: 'wx',
                  })
                  await rename(`${to}.tmp`, to)
                }
                return null
              } catch (e) {
                // LND is up, so both files are moments away.
                console.log(`dashboard credentials not ready yet: ${String(e)}`)
                await sleep(2_000, abort)
              }
            }
            return null
          },
        },
        requires:
          rotateMacaroonRootKey && !coldStorage
            ? ['lnd', 'unlock-wallet']
            : ['lnd'],
      })
      // The dashboard: the Umbrel Lightning app's web UI, forked for this
      // chain and run in its StartOS mode, which drops the wallet setup, LND
      // configuration, backup and connection-string features this package
      // provides itself (github.com/paulscode/umbrel-lightning-fork). It
      // reaches LND over the loopback the subcontainers share, reads the
      // node's cookie for the Bitcoin RPC calls behind its sync display, and
      // checks every request against dashboard.json, so Dashboard Password
      // takes effect without a restart and main never watches that file.
      // Requires only LND (through the credentials copy): while the wallet is
      // locked it shows a page that says so, which is more use than a stopped
      // daemon.
      .addDaemon('dashboard', {
        subcontainer: sdk.SubContainer.of(
          effects,
          { imageId: 'dashboard' },
          sdk.Mounts.of()
            .mountVolume({
              volume: sdk.volumes.dashboard,
              subpath: null,
              mountpoint: dashboardDataDir,
              readonly: false,
            })
            .mountDependency<typeof bitcoinManifest>({
              dependencyId: backend as 'bitcoind',
              volumeId: nodeVolume,
              mountpoint: bitcoindMnt,
              subpath: null,
              readonly: true,
            }),
          'dashboard-sub',
        ),
        exec: {
          command: ['node', 'bin/www'],
          // module-alias and the static frontend path resolve from here.
          cwd: '/app/apps/backend',
          env: {
            DASHBOARD_PLATFORM: 'startos',
            DASHBOARD_PASSWORD_FILE: `${dashboardDataDir}/dashboard.json`,
            PORT: String(dashboardPort),
            LND_HOST: '127.0.0.1',
            LND_PORT: String(gRPCPort),
            LND_GRPC_PORT: String(gRPCPort),
            LND_REST_PORT: String(restPort),
            LND_NETWORK: 'mainnet',
            TLS_FILE: `${dashboardDataDir}/tls.cert`,
            // The backend appends admin.macaroon; the trailing slash matters.
            MACAROON_DIR: `${dashboardDataDir}/`,
            JSON_STORE_FILE: `${dashboardDataDir}/state.json`,
            JSON_SETTINGS_FILE: `${dashboardDataDir}/settings.json`,
            // The companion app: where it reaches the dashboard (kept current
            // by init/dashboardEndpoints.ts), and LND's certificate chain,
            // whose root is the server's root CA that signs the dashboard's
            // LAN HTTPS too; the app pins that root.
            // The bridge's SHA256 node, when Lightning Fork runs it: copies
            // of its credentials its daemon keeps current (sha256Node.ts).
            // It listens on the loopback this daemon shares.
            ...(sha256Wanted
              ? {
                  SHA256_TLS_FILE: `${dashboardDataDir}/${sha256DashboardSubpath}/tls.cert`,
                  SHA256_MACAROON_FILE: `${dashboardDataDir}/${sha256DashboardSubpath}/operator.macaroon`,
                }
              : {}),
            MOBILE_ENDPOINTS_FILE: `${dashboardDataDir}/endpoints.json`,
            MOBILE_CA_FILE: `${dashboardDataDir}/tls.cert`,
            BITCOIN_HOST: dashboardRpc.host,
            RPC_PORT: dashboardRpc.port,
            RPC_COOKIE_FILE: `${bitcoindMnt}/.cookie`,
            DEVICE_DOMAIN_NAME: '',
            EXPLORER_PORT: '',
            EXPLORER_HIDDEN_SERVICE: '',
            ...mempoolEnv,
            ...onionProxy,
          },
        },
        ready: {
          display: i18n('Dashboard'),
          // Calmer than the default second-by-second poll: node loads grpc
          // and its protos before it listens, seconds on ARM.
          trigger: sdk.trigger.statusTrigger(30_000, {
            starting: 5_000,
            failure: 10_000,
          }),
          // /ping answers without a password and says whether one is set;
          // without one every other request is a 503, which a check that
          // only wanted an HTTP response would have called healthy.
          fn: bounded(async () => {
            const ping = await dashboardPing(dashboardPort)
            if (!ping) {
              return {
                result: 'starting',
                message: i18n('The dashboard is not answering yet'),
              }
            }
            if (ping.auth !== 'configured') {
              return {
                result: 'failure',
                message: i18n(
                  'No dashboard password is set. Run Set Dashboard Password to set one.',
                ),
              }
            }
            return {
              result: 'success',
              message: i18n('The dashboard is serving'),
            }
          }, unanswered),
        },
        requires: ['dashboard-credentials'],
      })
    // The bridge, when it is on: what lncli bridge status says, so a stale
    // rate, an unreachable SHA256 node or an empty side shows here rather
    // than only as quotes refused. Absent while the bridge is off, which is
    // nearly every node.
    // Also while off with the bridge's SHA256 node still configured: a
    // bridge turned off finishes what was under way, and says so here.
    if (
      !conf['bridgerpc.enabled'] &&
      !conf['bridgerpc.sha256.supervised'] &&
      !conf['bridgerpc.sha256.rpchost']
    )
      return withSha256Node(chain, sha256Logging, sha256NodeStart)
    return withSha256Node(chain, sha256Logging, sha256NodeStart).addHealthCheck(
      'bridge',
      {
        ready: {
          display: i18n('Bridge'),
          trigger: sdk.trigger.statusTrigger(60_000, {
            starting: 10_000,
            failure: 60_000,
          }),
          fn: bounded(async (signal) => {
            let res
            try {
              res = await lndSub.exec(
                [
                  'timeout',
                  '25',
                  'lncli',
                  `--rpcserver=${selfGrpcHost}`,
                  'bridge',
                  'status',
                ],
                { timeout: 30_000, abort: signal },
              )
            } catch {
              signal?.throwIfAborted()
              return { result: 'starting', message: i18n('LND is starting…') }
            }
            if (res.exitCode !== 0 || typeof res.stdout !== 'string') {
              return { result: 'starting', message: i18n('LND is starting…') }
            }
            let status: {
              enabled?: boolean
              directions?: string[]
              refusals?: string[]
              needs_operator?: string[]
              unfinished?: number
            }
            try {
              status = JSON.parse(res.stdout)
            } catch {
              return { result: 'starting', message: i18n('LND is starting…') }
            }
            // A lost swap, or one the bridge stopped on, needs a person
            // whatever else is true, so it outranks everything below.
            const attention = status.needs_operator ?? []
            if (attention.length > 0) {
              return { result: 'failure', message: attention.join('; ') }
            }
            // A direction configured off is not a fault.
            const refusals = (status.refusals ?? []).filter(
              (r) =>
                !/configured but not enabled|the bridge is not enabled on this node/.test(
                  r,
                ),
            )
            if (!status.enabled) {
              // Off, and finishing what was under way (or unable to).
              if ((status.unfinished ?? 0) > 0 || refusals.length > 0)
                return {
                  result:
                    /finishing the swaps/.test(refusals.join(' ')) &&
                    refusals.length === 1
                      ? ('starting' as const)
                      : ('failure' as const),
                  message: refusals.join('; ') || i18n('Off'),
                }
              return { result: 'disabled' as const, message: i18n('Off') }
            }
            if (refusals.length === 0) {
              return {
                result: 'success',
                message: i18n('Serving ${directions}', {
                  directions: (status.directions ?? []).join(', '),
                }),
              }
            }
            // Measuring each chain's block rate and catching up take a few
            // minutes after every start; that is not a fault.
            const settling = refusals.every((r) =>
              /still measuring|not synced|has not started|not ready yet|still connecting|reading the market|quotes once there is a rate/.test(
                r,
              ),
            )
            return {
              result: settling ? 'starting' : 'failure',
              message: refusals[0],
            }
          }, unanswered),
        },
        requires: ['lnd'],
      },
    )
  }

  return sdk.Daemons.dynamic(effects, async ({ effects: dynEffects }) => {
    const importPending = await startupFlagsJson
      .read((f) => f.importPending)
      .const(dynEffects)
    // Arms the second swap trigger: the conversion phase writes this flag when
    // it finishes. Its other inputs are on-disk files that needsSqliteMigration
    // stats for itself, and dbSchemaFinalized is deliberately not watched — it
    // flips mid-conversion, and swapping chains then would abandon the run.
    await startupFlagsJson.read((f) => f.dbMigrationComplete).const(dynEffects)
    // Read here, not with the store at the top of main: a change then
    // rebuilds the chains and the reconciler restarts the SHA256 node (its
    // command line differs) and what requires it, leaving Lightning Fork's
    // own node running.
    const sha256Logging =
      (await storeJson.read((s) => s.sha256Logging).const(dynEffects)) ??
      'normal'
    // A start of the SHA256 node rebuilds its subcontainer (see its name in
    // withSha256Node) once its RPC is ready; a stop changes nothing, so it is
    // waited out as before.
    const sha256NodeStart =
      sha256Wanted && sha256Backend && !sha256Conflict
        ? await new DependencyStart(
            dynEffects,
            sha256Backend,
            sha256Backends[sha256Backend].healthChecks[0],
          ).const()
        : null

    // Order is load-bearing: LND must never open an un-imported or un-converted
    // data directory, so each preparatory phase holds the chain until the flag
    // or the on-disk state that selected it is gone.
    // The bridge's SHA256 node runs through these too: it watches its own
    // channels, whatever Lightning Fork is doing to its own data.
    if (importPending)
      return withSha256Node(
        importChain(importPending.source),
        sha256Logging,
        sha256NodeStart,
      )
    if (await needsSqliteMigration())
      return withSha256Node(conversionChain(), sha256Logging, sha256NodeStart)
    return lndChain(sha256Logging, sha256NodeStart)
  })
})
