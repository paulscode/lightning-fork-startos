# lightning-fork-startos

[Lightning Fork](https://github.com/paulscode/lightning-fork), an LND fork that
follows the Bitcoin BLAKE2b chain, packaged for StartOS 0.4. Derived from
[Start9's LND package](https://github.com/Start9Labs/lnd-startos) at SDK 2.0.9;
wallet setup, channel backups, cold storage mode, Tor and the watchtower are
that package's code, unchanged. What differs is below.

**Requires StartOS 0.4.3 or newer** from the first release built with start-sdk 5
(the release after 0.21.8-beta.24.6:0), and StartOS 0.4.0.2 or newer from
0.21.4-beta.19:0 to 0.21.8-beta.24.6:0. A server older than a release needs is
not offered it: installing one reports
`not found on https://start9.paulscode.com/rpc/v0`.
A server older than 0.4.0.2 can still install 0.21.4-beta.18:0. Update StartOS first.

On StartOS 0.4.1 and newer, an install from this registry with `start-cli` can fail with
`Signer(s) not accepted`. Add `--trust`, which accepts the package's signer for that
install; StartOS still checks the signature and the package's integrity:

```
start-cli -r https://start9.paulscode.com package install --trust lightning-fork "=0.21.8-beta.24:0"
```

Maintained by Paul Lamb (<https://github.com/paulscode>). Not affiliated with
Start9 or Lightning Labs.

## What it wraps

The image is built from source by `Dockerfile`: `github.com/paulscode/lightning-fork`
at the commit pinned in `LIGHTNING_FORK_REF`, whose `go.mod` pins
`github.com/paulscode/btcd-blake2b` for the 164-byte header and BLAKE2b block
id. `/etc/lightning-fork-commit` and `/etc/btcd-blake2b-version` inside the
image say exactly what it runs:

```
start-cli package attach lightning-fork -n lnd-sub -- cat /etc/lightning-fork-commit
```

`lndinit` is the stock `lightninglabs/lndinit` build; it speaks the same RPC and
reads the same database layout.

A second image, `dashboard`, is pulled by tag from
`paulscode/umbrel-lightning-fork` (a universal pack needs the image for both
architectures, and Docker cannot hold one digest reference for two platforms;
the index digest the tag resolved to at release time is recorded beside it in
the manifest): the Umbrel Lightning app's web UI, forked
for this chain (`github.com/paulscode/umbrel-lightning-fork`) and run with
`DASHBOARD_PLATFORM=startos`, which drops wallet setup, LND configuration,
Umbrel's backup server, widgets and connection strings, and puts a sign-in
screen in front of the API: one password, a session cookie with a CSRF token,
and a global lockout that backs off from the third wrong attempt. The password
lives in `dashboard.json` on the `dashboard` volume, read on every attempt, so
**Set Dashboard Password** changes it without a restart and `main` never
watches that file; **Dashboard Password** shows it masked with a copy button. The dashboard
reaches LND over the loopback the subcontainers share, and reads the selected
node's RPC cookie through the same read-only dependency mount LND uses. It
mounts nothing of LND's own volume: SDK 2 ignored `readonly` on a package's
own volumes, so a `dashboard-credentials` oneshot copies `tls.cert` and
`admin.macaroon` into the `dashboard` volume at each start instead (after
`unlock-wallet` in a lifecycle that rotates the macaroon root key), and the
dashboard's health check reads `/ping`, which reports whether a password is set.

## Node selection

Two Bitcoin nodes are declared as optional dependencies in
`startos/dependencies.ts` and exactly one is enabled, chosen by the **Select
Node** action and recorded in `store.json`:

| Choice | Package id | Endpoints imported from |
| --- | --- | --- |
| Bitcoin Knots | `bitcoind` (the official package; only its Knots flavor at 29.4.1 or later follows the BLAKE2b chain) | `bitcoin-core-startos/startos/utils` |
| Bitcoin Knots (BLAKE2b) Companion | `knots-blake2b` | `knots-blake2b-startos/startos/utils` |

`startos/backends.ts` holds each node's RPC/ZMQ host ids and ports, the
health checks it must pass (`bitcoind`+`sync-progress` for the official
package, `node`+`chain` for the companion, whose `chain` check already fails
below the activation height), and how the daemon is told about new blocks:
ZMQ for both, driven on with a critical task through each package's
`autoconfig` action (the companion from 1.0.0:34, the first whose bitcoind is
built with libzmq; earlier ones never listened on the ZMQ ports they
exported, so this package polled them over RPC). The official package's
version range is `*`: a range cannot name a flavor, and the Knots build most
BLAKE2b users run ships an empty `satisfies` list, so any narrower range
shows an unmet dependency against the very node this package is for; the
chain check at start is what enforces "Knots 29.4.1 or later". `startos/utils.ts` resolves the selected
node's bridge addresses into `lnd.conf` at start, writing every key of both
modes so a switch leaves nothing of the other behind; the RPC cookie is read
through a read-only mount of the selected package's volume: its `public`
volume, which holds only the cookie and the prune flag, where the installed
node's manifest declares one (Start9's Bitcoin from 31.2:4, the BLAKE2b
Companion from 29.5.0:2; lnd-startos #243), else its `main` volume, the whole
data directory. The choice follows the manifest, never the folder, which can
outlive the node that wrote it, and both LND and the dashboard use it.

Neither dependency constrains the *chain* the node is on. That is the
daemon's job:

## Chain identity

Lightning Fork will not use a node on the SHA256d chain. Before its chain
backend is used, and every five minutes after, it reads the block header at
the BLAKE2b activation height (961640) and requires a 164-byte header-v2
whose id it can reproduce and, on mainnet, the pinned hash
`0000000000000050c1e5f69672f459293be14f46e5a494e7a8c8541396f18eeb`. Any
doubt is a refusal: the daemon exits, and StartOS restarts it into the same
check. The outcome is written to
`data/chain/bitcoin/mainnet/chain-identity.json` in the main volume, and the
**Chain Identity** health check shows it:

| State | Health check |
| --- | --- |
| `waiting` | loading: the node has not reached block 961640 yet (shows its header count) |
| `confirmed` | success, with the activation block hash |
| `refused` | failure, with the daemon's reason and a pointer to Select Node |
| `skipped` | success; only an integration build writes it |
| anything else | failure naming the state |
| file absent | starting: the check runs after wallet unlock |

Once confirmed, the file also carries `reduced_data`, the state of the
chain's temporary block-size reduction as the node reports it; the package
does not act on it yet.

The check reads the host path only: it does not require the lnd daemon to
be healthy (a refused daemon exits and is restarted, so it never is) and
has no grace period, so the refusal is visible as soon as it is written.
`main` deletes the file when the service starts, so a verdict always belongs
to this run and the node selected now, and backups exclude it. The daemon
also accepts `--bitcoin.chain-identity-file` to write the verdict elsewhere;
this package keeps the default location because it reads the volume from the
host side.

The daemon also sets `option_blake2b` (feature bit 512, even) in `init`, in
its invoices and in its offers, which a node on the SHA256 chain must refuse, and
refuses invoices and offers that do not set it; the chain hash and the `lnbc`
prefix are unchanged, the same as on the SHA256 chain. See
[docs/blake2b.md](https://github.com/paulscode/lightning-fork/blob/blake2b/docs/blake2b.md)
in the daemon's repository for the whole design.

## Ports

Internal ports are lnd's defaults (9735 peer, 10009 gRPC, 8080 REST, 9911
watchtower) so `lnd.conf` stays stock. Where the container has IPv6 (any
address in `/proc/net/if_inet6`, checked at every start by `startos/ipv6.ts`),
peer and watchtower listen dual-stack on `[::]`, gRPC on separate `0.0.0.0`
and `[::]` listeners (lnd opens each as tcp4 or tcp6), and REST on `0.0.0.0`,
which StartOS reaches over IPv4, so StartOS 0.4.2's inbound IPv6 reaches them
(from lnd-startos #240); the bridge's SHA256 node's peer port follows the same
rule. Without IPv6 they stay on `0.0.0.0`, as gRPC's `[::]` entry (a tcp6
listener) can't open there and the package supports StartOS 0.4.0.2. (Peer and
watchtower are plain `tcp`, which Go opens dual-stack on any wildcard address
where IPv6 exists, so for them the setting only documents what happens); the dashboard listens on 3006, exported
as the `dashboard` UI interface behind StartOS's own TLS. Preferred external ports are 9737,
10010, 8180 and 9913 so this package and the official LND can be installed on
one server; on StartOS a colliding preferred port silently lands on a random
one, so read the interface addresses rather than assuming these.

Every lnd the package starts (`lnd`, `sha256-lnd`, and the temporary runs in
wallet creation and the SQLite migration) gets `GODEBUG=multipathtcp=0`
(`lndEnv` in `startos/utils.ts`), so its listeners are plain TCP. Go 1.24 and
later listen on MPTCP by default, and the published remote-root exploit for
kernel bug CVE-2026-98432 needs an MPTCP listener. This closes that path only;
the kernel bug itself is fixed by a StartOS kernel update. To check, `ss -lM`
in the service container's network namespace lists MPTCP listeners and should
show none of lnd's ports.

## For packages that depend on this one

A package that talks to LND's REST or gRPC interface can read the
certificate from a folder that holds nothing else: `public/tls.cert` in the
`main` volume. Mount it read-only (dependency mounts honour `readonly`),
rather than the whole volume, which also holds the macaroons and the wallet:

```ts
sdk.Mounts.of().mountDependency({
  dependencyId: 'lightning-fork',
  volumeId: 'main',
  subpath: 'public',
  mountpoint: '/mnt/lightning-fork',
  readonly: true,
})
```

This package has StartOS issue the certificate (`startos/init/setupCerts.ts`),
for the container's IP, 127.0.0.1, the server's IP and the gRPC interface's
addresses except public IPv4 ones, localhost and link-local. It is not issued
for `lightning-fork.startos`, so connect over the address
`sdk.getContainerIp(effects, { packageId: 'lightning-fork' })` returns. The
package reissues it when one of those addresses changes; LND restarts with
it and the copy in `public/` follows, except in a run that started with a
wallet import or a database conversion pending, where both wait for the
next start. Read it
again after a failed handshake rather than only at startup. Macaroons aren't
shared this way: an owner bakes a narrow one in the dashboard and gives it
to the other package.

## What was removed from the LND package

- The neutrino backend and `fee.url`: neutrino would have to validate BLAKE2b
  proof of work itself against a network with no filter servers.
- Wallet migration from Umbrel, myNode or another StartOS server: those hold
  channels on the SHA256d chain with peers on the SHA256d chain, and nothing
  here could close them. Initialize Wallet offers Start Fresh only. The
  import phase and `assets/import-*.sh` are kept, unreachable, as in the LND
  package: they connect only with the origin's SSH host key pinned
  (`StrictHostKeyChecking=yes` against the key the user confirmed, carried as
  `importPending.knownHosts`), and refuse an import scheduled without one.
- The version graph below `current`: every earlier revision upgrades
  through `current`'s own migration, which is idempotent (it completes a
  saved Nextcloud address, and leaves a complete one alone). Under start-sdk
  2.0.9's version ordering (see `UPDATING.md`) there were two exceptions: the
  test build `0.21.8-beta.24:1` reached it through an `other` entry, and
  `0.21.8-beta.24:0` compared equal to `current` and ran no migration. start-sdk
  5 orders both below `current`, so both now take `up`; the `other` entry
  stays, unused.

## Channel backups

`backup-agent.sh` is the LND package's agent, shared with the Umbrel build
of the dashboard (which pins it by commit and SHA-256). It copies to
`<folder>/<sha256 of the identity pubkey's hex>/channel.backup` on each
target, the layout Start9's LND package uses, and exits 7 until the node's
identity is known. `--pull` falls back to the flat `<folder>/channel.backup`
of earlier releases when the per-node file is absent. The identity comes from
`NODE_PUBKEY` when set (the Umbrel dashboard has no lncli), otherwise from
`lncli getinfo` on `LNCLI_RPCSERVER` (default `127.0.0.1:10009`) with
`LNCLI_LNDDIR` when set. The bridge's SHA256 node, when there is one, gets a
second instance (`sha256-channel-backup-agent`, health check **Bridge Node
Channel Backup**) with that node's `CHANNEL_BACKUP_FILE` and lncli, and its
own `BACKUP_STATE_FILE`, `BACKUP_LOCK_FILE`, `BACKUP_WORK_DIR` and
`BACKUP_RESTORE_DIR`; the targets are the same, and its identity names its own
folder. That node is recreated from the same seed after a restore or on a new
server, so it writes to the old node's folder: with `BACKUP_KEEP_FIRST=1` the
agent first keeps any copy already there as `channel.backup.before-<time>`
(and replaces nothing it could not keep), once per target, as recorded in a
`.kept` file that backups leave out. Restoring from such a copy is by hand:
put it at `sha256-node/data/chain/bitcoin/mainnet/channel.backup` before the
bridge recreates the node. `sh tests/backup-agent.test.sh` exercises it with
stub `lncli` and `rclone`. `current`'s migration completes a saved Nextcloud
address to the `/remote.php/dav/files/USER/` form rclone requires.

Google ends the sign-in it gives a Google Cloud app still in Testing after 7
days, and says so in the token response as `refresh_token_expires_in`;
Configure Channel Backups then gives the date in its result (a pasted refresh
token carries none). The agent records a refused Google Drive or Dropbox
sign-in as `signin` (`invalid_grant` from rclone's token refresh, `authError`
from Drive, searched over rclone's last log entry and its continuation lines,
since either can sit past the 160 characters a detail keeps, while an earlier
retry's error must not count; other targets have no sign-in), and an enabled Google Drive or Dropbox target with
no token as `nocreds`. Request URLs are removed from other errors before the
cut, so a long Drive URL no longer hides the cause. While LND's agent has a
`signin` failure on record, the action offers the authorization link again;
the bridge node's agent's record is not consulted, as it can be left over from
before the bridge was turned off. A new Client ID or App Key with its secret
left blank is refused at submit rather than paired with the previous client's
secret. The `channel-backup` health checks use the trigger's default interval
on failure (see AGENTS.md), and also run as soon as `channel-backup.json` or
the agent's state file changes (`startos/changeTrigger.ts`, from Start9's
lnd-startos #245), so a target turned on or off, or a backup's outcome, shows at
once.

## Bridge

The daemon's `bridgerpc` sub-server (off unless `bridgerpc.enabled`) pays
invoices on the SHA256 chain through a stock LND there; see `docs/bridge.md`
and `docs/bridge-sha256-node.md` in the daemon's repository. The **Bridge**
action chooses how that LND is provided:

- **Lightning Fork runs one** (`bridgerpc.sha256.supervised`, the default):
  daemon `sha256-lnd` runs the stock `lightninglabs/lnd` image (`sha256-lnd`)
  from `sha256Node.ts`, with its lnd directory at `sha256-node/` in the main
  volume. Its shell waits for Lightning Fork to write the wallet password
  (`data/chain/bitcoin/mainnet/bridge/sha256/wallet.password`); Lightning
  Fork creates its wallet from a derived seed, bakes the bridge's macaroon
  and checks its identity and chain. It reads the chosen node on the SHA256
  chain (`knots-prerdts` or `bitcoind`, store `bridgeSha256Backend`) by RPC
  polling with that package's cookie, and listens on 127.0.0.1 for gRPC
  (10019, Lightning Fork's default address) and REST (8089), and on 9739 for
  peers: the **SHA256 Lightning Peer** interface (once a node has existed),
  whose onion, when the operator adds one, is the only address it advertises;
  it uses Tor as Lightning Fork does (`tor.active`, its skip-clearnet choice
  and `tor.dns`), and not at all when Lightning Fork does not. It
  mounts only `sha256-node/` and the bridge's `bridge/sha256/` from the main
  volume. A copier in the same shell, stopped with lnd, keeps its `tls.cert`
  and the console's narrow `operator.macaroon` (baked by Lightning Fork; never
  the admin one) in the dashboard volume's `sha256/`. The daemon and the
  dependency on its chain node exist while the bridge is on in this mode and
  after, while the node has a wallet (`sha256WalletExists`); its health check
  is `lncli state`: catching up is starting, and not answering for five
  minutes once it has its password is a failure. `nodeChain.ts` tells each installed node
  package's chain from its version for the forms, which label, suggest and
  refuse accordingly. Backups keep its `channel.backup` and leave out its
  wallet, macaroons and channel database (`backups.ts`); after a restore with
  the bridge off a health check says to turn it on.
- **An LND I already run:** takes that node's gRPC lndconnect URI, writes its
  certificate (PEM) and macaroon to `data/bridge/` in the main volume, checks
  them with `lncli getinfo` before saving, and sets `bridgerpc.sha256.*`.

Turning the bridge off removes `bridgerpc.enabled`, the directions and the
rate keys, and keeps `bridgerpc.sha256.*`: a bridge off with a payment
unfinished drains it through that node (Lightning Fork quotes nothing and
stops once it is done). The Bridge health check and Bridge Status stay while
those keys are there, to show it. What counts as unfinished is Lightning
Fork's own `unfinished` count, which leaves out lost payments (final). The files, the journal and a supervised node stay. Turning it off, or moving it to another
node, is refused while `lncli bridge status` shows swaps in flight or needing
the operator. The bridge dials its SHA256 node without Tor. LND reads the
market (NonKYC, CoinCodex, CoinGecko, mempool.space) through Tor whenever
`tor.active` is set, clearnet targets included, and retries a failed read on a
new circuit; **When Tor Cannot Read the Price** in **Bridge** writes
`bridgerpc.feedfallback` (unset, `direct`, or a `socks5://` proxy, checked
against the same pattern LND uses before saving, because a value LND refuses
keeps it from starting) to read NonKYC and CoinCodex around Tor whenever that
fails too, whatever the reason. Turning the bridge off keeps it, for a payment
still being finished. Bridge Status shows Status `market_route` as
**Market read**. A bridge that cannot reach its
node stays down and tries again while LND runs as usual; Bridge Status says
why. **Bridge Status** and **Add Bridge Participant** run
`lncli bridge status|info|code` and are hidden while the bridge is
off; **Fund the SHA256 Node**, **Open SHA256 Channel** and **SHA256 Node
Recovery Phrase** (`lncli bridge sha256seed`) and **SHA256 Node Logging** (see
Diagnosing) are shown once a supervised node has existed. Codes are offered for the REST interface's onion addresses only:
any other address needs the SHA-256 of the certificate StartOS presents
there. Each code's root key id and label are kept in `store.json`
(`bridgeParticipants`), and **Remove Bridge Participant** runs
`lncli deletemacaroonid` on it.

## Building

```
npm ci
npx tsc --noEmit
make x86            # or make, for both architectures
```

The SDK supplies TypeScript, Prettier and ncc, and `make` formats `startos/`
before it bundles.

`make install` side-loads onto the host in `.startos/config.yaml`. The
workspace's `release.sh` stages universal builds for the registry.

## Diagnosing

- `chain-identity.json` (above) is the first thing to read when the service
  will not start.
- `start-cli package attach lightning-fork -n lnd-sub -- lncli getinfo`
  reports `version` ending in `-blake2b.<n>`, and `chains: [{chain: bitcoin,
  network: mainnet}]`; the chain distinction is `option_blake2b` in the
  handshake, invoices and offers, not in those strings.
- **Network and Graph Sync Progress** also checks that the Bitcoin node
  serves blocks, not just headers: once LND has been behind the chain for
  five minutes, and every five minutes after, it has LND fetch the tip block
  (`lncli chain getblock`). A failure reads *Bitcoin is not serving blocks to
  LND* with the error, and two in a row send one error notification. The
  result stays `loading`, which dependents gate on. Upstream also sets
  `routing.assumechanvalid` on a pruned node; this package never sets it for
  Lightning Fork's own node, and always for the bridge's SHA256 node, pruned
  or not (see `AGENTS.md`); that node logs *Config 'routing.assumechanvalid'
  is deprecated, please remove it* at each start, which is expected.
- **A check that never finishes cannot block a stop or freeze its check.**
  start-sdk awaits each health check's run with no limit before the next.
  Under start-sdk 2 a stop also waited for every check before the daemon it
  requires, so one call that never returned would hold up Stop, updates and
  restarts (as in Bitcoin Knots (BLAKE2b) Companion before 29.5.0:1); start-sdk
  5 stops without waiting and aborts the signal it hands each run, which the
  checks pass to the commands they run, so a stop kills them. Every readiness
  check here goes through `startos/boundedCheck.ts`:
  a run still pending after 3 minutes is left behind, the check repeats its
  last result twice and then reads *This check has not finished after 3
  minutes* (`starting`, never `failure`), and no second run starts while one
  is pending. A run that finishes after it was left behind is the next
  call's answer, so a check that always takes a little over 3 minutes still
  reports. The longest legitimate run is the sync check's block probe,
  about two and a half minutes.
- **A slow LND stays shown as running.** LND Server, Wallet Unlock and the
  sync check share one `/v1/state` probe, and a request that times out keeps
  LND's last answered state, since a timeout means LND accepted the
  connection. LND Server then stays `success` reading *LND is running but
  slow to respond*: every daemon that requires `lnd` (the unlock, the channel
  backup agent, the dashboard and its credentials, the public `tls.cert`
  copy) is stopped the moment that result leaves `success`. A `getinfo` that fails or
  runs past 25 seconds reads *LND is starting…* (`starting`) only while LND
  is still starting up; once `/v1/state` has reported `SERVER_ACTIVE` it
  reads *LND is running but not responding* (`loading`), so dependents keep
  waiting either way. A refused connection or `WAITING_TO_START` still reads
  as start-up, and a process exit is still reported by the SDK. Ported from
  lnd-startos #228.
- Paying an invoice from a node on the SHA256 chain, or from a Lightning Fork node
  older than 0.21.3-beta-blake2b.12, fails with a message saying the invoice
  does not set `option_blake2b`; that is the intended behaviour.
- The bridge's SHA256 node (`sha256-lnd`) logs to the same service log as
  Lightning Fork's own node, in the same format; its lines are the ones after
  a `Version Info` line naming a stock version such as `version=0.21.6-beta`
  (Lightning Fork's names a `-blake2b` one). It logs at lnd's default, `info`. When it
  misbehaves, for example does not answer `getinfo` within 30 s:
  1. Run **SHA256 Node Logging** (Bridge group, shown once the node has
     existed) and choose *Detailed, for troubleshooting*. It writes
     `sha256Logging` in `store.json`, which `main`'s daemon builder watches,
     so the reconciler restarts `sha256-lnd` with
     `--debuglevel=info,LTND=debug,CHRE=debug,RPCS=debug,LNWL=debug,BTWL=debug,RPCC=debug,NTFN=debug`
     (and `sha256-channel-backup-agent`, which requires it), and nothing
     else: Lightning Fork's node and its `debuglevel` in `lnd.conf` are
     untouched. Detailed also starts that lnd's profiler,
     `--pprof.profile=127.0.0.1:6061` (`sha256ProfilePort`; Lightning Fork's
     own lnd runs none). The shell first prints *The bridge's SHA256 node:
     starting lnd with --debuglevel=...*, and the `[DBG]` lines are that
     node's.
  2. Reproduce the problem. For a node that stops answering, wait until it
     does (the **SHA256 Lightning Node** health check or Bridge Status says
     so), then run **Capture SHA256 Node State** (Bridge group, enabled only
     while Detailed is on). It reads
     `http://127.0.0.1:6061/debug/pprof/goroutine?debug=2` from the action's
     own context (falling back to `wget` in a temporary `sha256-lnd`
     subcontainer) and writes it to the service log between
     `=== SHA256 node goroutines (captured <time>) ===` and
     `=== end of SHA256 node goroutines (captured <time>) ===`, one log
     entry per line, paced at about 250 lines a second for at most a minute.
     Goroutines with the same stack are folded into one entry giving their
     count, states with wait times, and ids (`goroutineDump.ts`); a stock
     lnd with nothing connected folds 2,144 lines into 391.
  3. Download the service's log from its **Logs** page in StartOS (or
     `start-cli package logs lightning-fork`).
  4. Set it back to *Normal*, which drops both flags and restarts that node
     again: detailed logs grow quickly.
