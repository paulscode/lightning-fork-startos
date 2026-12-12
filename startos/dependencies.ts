import { T } from '@start9labs/start-sdk'
import { autoconfig as bitcoindAutoconfig } from 'bitcoin-core-startos/startos/actions/config/autoconfig'
import { autoconfig as companionAutoconfig } from 'knots-blake2b-startos/startos/actions/config/autoconfig'
import {
  BackendId,
  backends,
  defaultBackend,
  Sha256BackendId,
} from './backends'
import { sha256Backends, sha256WalletExists } from './sha256Node'
import { lndConfFile } from './fileModels/lnd.conf'
import { storeJson } from './fileModels/store.json'
import { i18n } from './i18n'
import {
  depBitcoindDescription,
  depCompanionDescription,
  depMempoolDescription,
  depMempoolPrunedDescription,
  depSha256Description,
  depTorDescription,
} from './manifest/i18n'
import { sdk } from './sdk'

/** The node Lightning Fork reads, chosen by the user (Select Node). */
async function selectedBackend(effects: T.Effects): Promise<BackendId> {
  return (
    (await storeJson.read((s) => s?.backend).const(effects)) ?? defaultBackend
  )
}

/**
 * The node on the SHA256 chain the bridge's own Lightning node reads, while
 * that node runs: while the bridge is on in that mode, and after, while the
 * node has a wallet (it may hold channels). A server that never ran one needs
 * none. It is polled over RPC (sha256Node.ts), so it needs no ZMQ task. Never
 * the node Lightning Fork itself reads.
 */
async function sha256NodeBackend(
  effects: T.Effects,
): Promise<Sha256BackendId | null> {
  const supervised = await lndConfFile
    .read((l) => !!l['bridgerpc.enabled'] && !!l['bridgerpc.sha256.supervised'])
    .const(effects)
  const sha256Backend = (await storeJson
    .read((s) => s?.bridgeSha256Backend)
    .const(effects)) as Sha256BackendId | null | undefined
  if (!sha256Backend || sha256Backend === (await selectedBackend(effects)))
    return null
  return supervised || (await sha256WalletExists()) ? sha256Backend : null
}

/**
 * Where Lightning Fork subscribes to blocks and transactions over ZMQ, the
 * selected node has to have it on; both packages expose the same autoconfig
 * action for exactly this. A backend that is polled instead (see backends.ts)
 * gets no such task, and neither does the official package while it is only
 * the SHA256 node's: a critical task blocks this service until satisfied, so
 * one left on a node that is not the selected ZMQ backend must go. The SDK
 * keys tasks as `<package>:<action>`. While a node is not a dependency at all,
 * StartOS hides the tasks raised on it, and this runs again once it is.
 */
async function zmqTask(effects: T.Effects, id: BackendId) {
  const backend = await selectedBackend(effects)
  if (backend !== id || backends[id].notifications !== 'zmq') {
    await sdk.action.clearTask(effects, `${id}:autoconfig`)
    return
  }
  const autoconfig =
    id === 'bitcoind' ? bitcoindAutoconfig : companionAutoconfig
  await sdk.action.createTask(effects, id, autoconfig, 'critical', {
    input: {
      kind: 'partial',
      accept: [{ zmqEnabled: true }],
      set: { zmqEnabled: true },
    },
    reason: i18n('Lightning Fork requires ZMQ enabled in the Bitcoin node'),
    when: { condition: 'input-not-matches', once: false },
  })
}

// The official package, in either of its roles: the node Lightning Fork
// reads (Select Node), or the SHA256 node's. Both roles take any version and
// the same checks (see backends.ts and sha256Node.ts), so one base serves
// both.
const bitcoind = sdk.Dependency.optional('bitcoind', {
  description: depBitcoindDescription,
  metadata: {
    // Knots rather than the guide's generic "Bitcoin": see backends.ts.
    title: backends.bitcoind.title,
    icon: 'https://raw.githubusercontent.com/Start9Labs/bitcoin-core-startos/feec0b1dae42961a257948fe39b40caf8672fce1/dep-icon.svg',
  },
  versionRange: backends.bitcoind.versionRange,
  kind: 'running',
  healthChecks: [...backends.bitcoind.healthChecks],
  enabled: async ({ effects }) =>
    (await selectedBackend(effects)) === 'bitcoind' ||
    (await sha256NodeBackend(effects)) === 'bitcoind',
}).withInit((effects) => zmqTask(effects, 'bitcoind'))

const knotsBlake2b = sdk.Dependency.optional('knots-blake2b', {
  description: depCompanionDescription,
  metadata: {
    title: backends['knots-blake2b'].title,
    icon: 'https://raw.githubusercontent.com/paulscode/knots-blake2b-startos/main/dep-icon.png',
  },
  versionRange: backends['knots-blake2b'].versionRange,
  kind: 'running',
  healthChecks: [...backends['knots-blake2b'].healthChecks],
  enabled: async ({ effects }) =>
    (await selectedBackend(effects)) === 'knots-blake2b',
}).withInit((effects) => zmqTask(effects, 'knots-blake2b'))

// The SHA256 chain, for the Lightning node the bridge runs there (see
// sha256Node.ts). Only ever required while that node runs.
const knotsPrerdts = sdk.Dependency.optional('knots-prerdts', {
  description: depSha256Description,
  metadata: {
    title: sha256Backends['knots-prerdts'].title,
    icon: 'https://raw.githubusercontent.com/paulscode/knots-prerdts-startos/main/icon.png',
  },
  versionRange: sha256Backends['knots-prerdts'].versionRange,
  kind: 'running',
  healthChecks: [...sha256Backends['knots-prerdts'].healthChecks],
  enabled: async ({ effects }) =>
    (await sha256NodeBackend(effects)) === 'knots-prerdts',
})

// Either Mempool app, when installed, feeds the dashboard's fee rates and
// transaction links; neither is ever required.
const mempool = sdk.Dependency.optional('mempool', {
  description: depMempoolDescription,
  metadata: {
    title: 'Mempool',
    icon: 'https://raw.githubusercontent.com/Start9Labs/mempool-startos/master/icon.svg',
  },
  versionRange: '*',
  kind: 'exists',
  enabled: async () => false,
})

const mempoolPruned = sdk.Dependency.optional('mempool-pruned', {
  description: depMempoolPrunedDescription,
  metadata: {
    title: 'Mempool Pruned',
    icon: 'https://raw.githubusercontent.com/paulscode/mempool-pruned-startos/master/icon.png',
  },
  versionRange: '*',
  kind: 'exists',
  enabled: async () => false,
})

const tor = sdk.Dependency.optional('tor', {
  description: depTorDescription,
  metadata: {
    title: 'Tor',
    icon: 'https://raw.githubusercontent.com/Start9Labs/tor-startos/65faea17febc739d910e8c26ff4e61f6333487a8/icon.svg',
  },
  versionRange: '^0.4.9.11:4',
  kind: 'running',
  healthChecks: ['tor'],
  enabled: async ({ effects }) =>
    !!(await lndConfFile.read((l) => l['tor.active']).const(effects)),
})

/**
 * Every package this one can depend on, all optional: exactly one Bitcoin
 * node is the one Lightning Fork reads, chosen by the user, and declaring the
 * official package required would demand it of someone running the
 * companion.
 */
export const dependencies = sdk.Dependencies.of()
  .addDependency(bitcoind)
  .addDependency(knotsPrerdts)
  .addDependency(knotsBlake2b)
  .addDependency(mempool)
  .addDependency(mempoolPruned)
  .addDependency(tor)
