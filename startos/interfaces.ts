import { FileHelper } from '@start9labs/start-sdk'
import { readFile } from 'fs/promises'
import { i18n } from './i18n'
import { sdk } from './sdk'
import { storeJson } from './fileModels/store.json'
import { sha256P2pPort } from './sha256Ports'

// Internal ports are lnd's defaults, so lnd.conf and every tool that reads
// it stay stock. The preferred external ports differ from the official LND
// package's so both can be installed on one server: 9737 / 10010 / 8180 /
// 9913 were chosen by surveying what other common StartOS and Umbrel apps
// publish.
export const gRPCPort = 10009
export const restPort = 8080
export const peerPort = 9735
export const watchtowerPort = 9911
export const preferredGRPCPort = 10010
export const preferredRestPort = 8180
export const preferredPeerPort = 9737
export const preferredWatchtowerPort = 9913
// The dashboard's own port, and the external port asked for so the address
// stays put across reinstalls; StartOS serves it behind its own TLS.
export const dashboardPort = 3006
export const preferredDashboardPort = 3006

// Host ids (the `sdk.MultiHost.of` groups) — distinct from the interface ids
// exported on them. Used for `sdk.host.getOwn`/`get` lookups.
export const controlHostId = 'control'
export const gRPCHostId = 'grpc'
export const peerHostId = 'peer'
export const watchtowerHostId = 'watchtower'
export const dashboardHostId = 'dashboard'

// Interface ids (the exported service interfaces on the hosts above).
export const peerInterfaceId = 'peer'
export const sha256PeerHostId = 'sha256-peer'
export const sha256PeerInterfaceId = 'sha256-peer'
export const gRPCInterfaceId = 'grpc'
export const controlInterfaceId = 'control'
export const lndconnectRestId = 'lnd-connect-rest'
export const watchtowerInterfaceId = 'watchtower'
export const dashboardInterfaceId = 'dashboard'

export const setInterfaces = sdk.setupInterfaces(async ({ effects }) => {
  const receipts = []

  // Stable host paths — the SDK mounts volumes from /media/startos/volumes/<volumeId>,
  // so these paths persist independently of any SubContainer lifetime.
  // Using const(effects) inside withTemp registers a watch on the temp rootfs path,
  // which is deleted on teardown — the watch never fires, so setInterfaces never re-runs.
  const macHostPath =
    '/media/startos/volumes/main/data/chain/bitcoin/mainnet/admin.macaroon'
  const certHostPath = '/media/startos/volumes/main/tls.cert'

  // A macaroon root-key rotation deletes the file before re-baking it, so react
  // to a replacement and never to the gap.
  const macExists =
    (await FileHelper.string(macHostPath)
      .read(
        (macaroon) => macaroon,
        (prev, next) => next === null || prev === next,
      )
      .const(effects)) !== null

  // REST and gRPC
  if (macExists) {
    try {
      const macaroon = await readFile(macHostPath).then((buf) =>
        buf.toString('base64url'),
      )
      // `protocol: 'https'` alone would not put the proxy in front; the addSsl
      // block is what does.
      const restMulti = sdk.MultiHost.of(effects, controlHostId)
      const restMultiOrigin = await restMulti.bindPort(restPort, {
        protocol: 'https',
        preferredExternalPort: preferredRestPort,
        addSsl: { alpn: null, preferredExternalPort: preferredRestPort },
        proxy: { addXForwardedHeaders: false },
      })

      const lndConnect = sdk.createInterface(effects, {
        name: i18n('REST LND Connect'),
        id: lndconnectRestId,
        description: i18n('Used for REST connections'),
        type: 'api',
        masked: true,
        schemeOverride: { ssl: 'lndconnect', noSsl: 'lndconnect' },
        username: null,
        path: '',
        query: {
          macaroon,
        },
      })
      const restReceipt = await restMultiOrigin.export([lndConnect])
      receipts.push(restReceipt)

      // lndconnect carries one DER-encoded certificate, so send the root CA
      // that anchors the chain LND serves — it never rotates, unlike the leaf.
      // Read after REST exports, so a bad file cannot take REST down with gRPC.
      const cert = await readFile(certHostPath, 'utf8').then((pem) => {
        const chain = pem.match(
          /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
        )
        if (!chain) throw new Error(`${certHostPath} holds no certificate`)
        return Buffer.from(
          chain[chain.length - 1].replace(/-----[^-]+-----|\s/g, ''),
          'base64',
        ).toString('base64url')
      })

      const gRPCMulti = sdk.MultiHost.of(effects, gRPCHostId)

      // Not addSsl like REST: an addSsl rewrap negotiates no ALPN with the
      // client, and gRPC-go rejects that ("missing selected ALPN property").
      const gRPCMultiOrigin = await gRPCMulti.bindPort(gRPCPort, {
        protocol: null,
        transport: 'tcp',
        addSsl: null,
        preferredExternalPort: preferredGRPCPort,
        secure: { ssl: true },
      })

      const lndgRpcConnect = sdk.createInterface(effects, {
        name: i18n('gRPC LND Connect'),
        id: gRPCInterfaceId,
        description: i18n('Used for gRPC connections'),
        type: 'api',
        masked: true,
        schemeOverride: { ssl: 'lndconnect', noSsl: 'lndconnect' },
        username: null,
        path: '',
        query: {
          cert,
          macaroon,
        },
      })
      const gRPCReceipt = await gRPCMultiOrigin.export([lndgRpcConnect])
      receipts.push(gRPCReceipt)
    } catch (e) {
      console.log('Error reading macaroon/cert:', e)
    }
  } else {
    console.log('waiting for admin.macaroon to be created...')
  }

  // dashboard — the web UI, behind the password from Dashboard Password
  const dashboardMulti = sdk.MultiHost.of(effects, dashboardHostId)
  const dashboardOrigin = await dashboardMulti.bindPort(dashboardPort, {
    protocol: 'http',
    preferredExternalPort: preferredDashboardPort,
  })
  const dashboard = sdk.createInterface(effects, {
    name: i18n('Dashboard'),
    id: dashboardInterfaceId,
    description: i18n(
      'Wallet, channels and payments in the browser, behind the password from the Dashboard Password action.',
    ),
    type: 'ui',
    masked: false,
    schemeOverride: null,
    username: null,
    path: '',
    query: {},
  })
  receipts.push(await dashboardOrigin.export([dashboard]))

  // peer
  const peerMulti = sdk.MultiHost.of(effects, peerHostId)
  const peerMultiOrigin = await peerMulti.bindPort(peerPort, {
    protocol: null,
    transport: 'tcp',
    addSsl: null,
    preferredExternalPort: preferredPeerPort,
    secure: { ssl: false },
  })
  const peer = sdk.createInterface(effects, {
    name: i18n('Peer Interface'),
    id: peerInterfaceId,
    description: i18n('Used for connecting with peers'),
    type: 'p2p',
    masked: false,
    schemeOverride: null,
    username: null,
    path: '',
    query: {},
  })
  receipts.push(await peerMultiOrigin.export([peer]))

  // watchtower — always exported; LND only listens when watchtower.active=true
  const watchtowerMulti = sdk.MultiHost.of(effects, watchtowerHostId)
  const watchtowerMultiOrigin = await watchtowerMulti.bindPort(watchtowerPort, {
    protocol: null,
    transport: 'tcp',
    addSsl: null,
    preferredExternalPort: preferredWatchtowerPort,
    secure: { ssl: false },
  })
  const watchtower = sdk.createInterface(effects, {
    name: i18n('Watchtower'),
    id: watchtowerInterfaceId,
    description: i18n('Allows peers to use your watchtower server'),
    type: 'p2p',
    masked: true,
    schemeOverride: null,
    username: null,
    path: '',
    query: {},
  })
  receipts.push(await watchtowerMultiOrigin.export([watchtower]))

  // The bridge's SHA256 Lightning node, once Lightning Fork has run one: its
  // peer port, for nodes on the SHA256 chain to reach it (open a channel to
  // it, which gives it room to receive). Only its onion is advertised.
  if (await storeJson.read((s) => s.bridgeSha256Ever).const(effects)) {
    const sha256Multi = sdk.MultiHost.of(effects, sha256PeerHostId)
    const sha256Origin = await sha256Multi.bindPort(sha256P2pPort, {
      protocol: null,
      transport: 'tcp',
      addSsl: null,
      preferredExternalPort: sha256P2pPort,
      secure: { ssl: false },
    })
    const sha256Peer = sdk.createInterface(effects, {
      name: i18n('SHA256 Lightning Peer'),
      id: sha256PeerInterfaceId,
      description: i18n(
        "Where nodes on the SHA256 chain reach the bridge's SHA256 Lightning node. Add an onion address to let them open channels to it.",
      ),
      type: 'p2p',
      masked: false,
      schemeOverride: null,
      username: null,
      path: '',
      query: {},
    })
    receipts.push(await sha256Origin.export([sha256Peer]))
  }

  return receipts
})
