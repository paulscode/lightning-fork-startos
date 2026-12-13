import { IMPOSSIBLE, T, VersionInfo } from '@start9labs/start-sdk'
import { channelBackupJson } from '../fileModels/channel-backup.json'
import { nextcloudDavUrl } from '../utils'

export const current = VersionInfo.of({
  version: '0.21.8-beta.24.9.1:0',
  releaseNotes: {
    en_US: `- Requires StartOS 0.4.3 or newer, as 0.21.8-beta.24.7:0 did. A server on an older StartOS is not offered it; update StartOS first.
- Routing in the dashboard: see the payments other nodes sent through your channels and the fees your node earned forwarding them, over the last 24 hours, 7 days, 30 days or year. A chart shows the fees (or the number of forwards) per hour, day or month in your browser's time zone, the peers whose channels earned the most are ranked, and each forward is listed with its amount, fee and fee rate. Open Routing from the dashboard's menu, or click either of the two new Summary figures, Forwards and Earned over the last 30 days (asked for by a user).
- The dashboard's large figures now group digits the way your browser's language does, as its fee amounts already did.
- Dashboard 1.3.2-blake2b.24.9.1: the Routing view (see above). Lightning Fork itself is unchanged (v0.21.8-beta-blake2b.24.9).

From 0.21.8-beta.24.9:0, if you are updating from an earlier version:

- Coins mined to this wallet: a block's reward paid straight to the node's wallet can't be spent until the network would relay a spend of it, which on this chain can take months, and until then it isn't in your balance. The dashboard now says so: a note above the transaction list gives how much is maturing and when it can be spent, each reward reads Mining reward with its wait, and a send or a channel open that it can't cover says the money is there but still maturing. Max already left these coins out. \`lncli listchaintxns\` shows from which block a reward can be spent (\`spendable_height\`), and \`lncli listunspent --include_immature\` lists the rewards still maturing.
- After RDTS expires on 2027-09-01, Bitcoin Knots needs only 100 blocks again for coins mined from then on. The wallet now follows that too, finding where the change falls on the chain itself, rather than holding such coins for 180 days. Until then nothing changes.
- Dashboard 1.3.2-blake2b.24.9: the maturing coins (see above), and the same figures in the phone app's API for the next app release.

From 0.21.8-beta.24.8:0, if you are updating from an earlier version:

- Offers that don't name your node: in the dashboard, tick Keep my node private when you make an offer (or \`lncli offer create --no_issuer_id\`). The offer leaves out your node's id, and payers reach your node only through one of your channel peers, so all they can tell is that your node is one of that peer's neighbours. The offer then depends on that peer: if the channel closes, or the peer goes offline or stops relaying, it can't be paid until you make a new one, and the dashboard warns you when that happens. Payers pay slightly more in routing fees, as the fees shown to them are rounded up. It needs a channel with a peer that is online and relays onion messages, and isn't available with a remote signer. The node can still be found by someone who controls that peer or puts real effort in; the Lightning Fork documentation on offers lists what is and isn't hidden (asked for by a user).
- An invoice with blinded paths, such as an offer's invoice, is now paid only through its paths. A payment sent straight to this node with the invoice's payment hash fails as an unknown payment. Before, it could settle the invoice, which also showed which node had issued it. Wallets pay these invoices through their paths, so payments that work today keep working.
- Dashboard 1.3.2-blake2b.24.8: the Keep my node private choice, a Private badge on those offers, and a warning naming the peer when one can't be paid.

From 0.21.8-beta.24.7:0, if you are updating from an earlier version:

- Requires StartOS 0.4.3 or newer: this release is built with Start9's newer packaging kit (start-sdk 5). LND restarts once after the update, as the addresses it reads its Bitcoin node at are rewritten in the new form.
- Resize Channels: after a resize that adds funds, the largest single payment the channel carries (its max HTLC, as shown to the network) now grows with the channel when the old size was what limited it, as with a Core Lightning peer. It stayed at the old size, so this node's own payments above it in one part found no route (reported by Kilombino). Channels resized before this release catch up at their next reconnection. A max HTLC you set yourself stays as you set it.
- Resize Channels: on the reconnection where a resize's higher in-flight limit takes effect, a channel policy change (\`lncli updatechanpolicy\`, or an app that sets fees and limits) no longer accepts a max HTLC above what this node's own payments keep to on that connection.
- Resize Channels: the first reconnection after a resize no longer sends the peer the channel's old announcement messages, which the Core Lightning port could refuse and drop the connection once over (from Kilombino).
- A \$ in a message (an LND error, for instance) now shows as one, not two.

From 0.21.8-beta.24.6:0, if you are updating from an earlier version:

- Offers: paying an offer from a private node whose only channel is with this node now works. The private node made the invoice but could never send it back, because this node told it to reply through one of its other peers, which the private node can't reach, and the payment timed out. It now asks for the reply over the channel the two nodes share. Only the paying node needs this release (reported by GaltRanch).
- Resize Channels: the channel list (\`lncli listchannels\`, and apps that read it) now shows the reserves and the in-flight limit in force on the current connection. It showed the stored values, which can be higher than what this node's own payments keep to on the reconnection where a limit rises, or after the peer goes back to an earlier release (from Kilombino).

From 0.21.8-beta.24.5:0, if you are updating from an earlier version:

- Resize Channels: a resize now raises how much a channel can have in flight at once. That limit is set at opening from the channel's size (99% of it), and a resize never changed it, so a channel opened at 1,000,000 sat and resized to 2,000,000 still refused more than 990,000 sat in flight, however large the balance. It now rises with the new size after the next reconnection once the resize counts, and never goes down. This node accepts the higher amount from its peer from then on, and sends it only to a peer running this release or later (an earlier one still holds it to the opening limit). Its own payments use the new limit from the reconnection after that, and the channel's max HTLC, as shown to the network, rises with it unless you set your own. Resizes made while both nodes ran 0.21.8-beta.24.4 count too, with no new resize needed (from Kilombino).

From 0.21.8-beta.24.4:0, if you are updating from an earlier version:

- The bridge reads NonKYC's market again. NonKYC renamed the coin from BTCB2 to XBT on 2026-12-01, and since then a bridge following the market has quoted nothing, because the old name no longer answers. It now reads the XBT_BTC and XBT_USDT markets, and only while NonKYC names the market Bitcoin Blake2B, so a ticker later given to another coin is never read as this one (reported by Kilombino). In the dashboard, fiat amounts and the market rate that SHA256 invoice payments are checked against read the XBT markets the same way.
- The bridge, when Tor cannot read the price: it now tries again at once on a new Tor circuit, which most likely leaves through another exit. NonKYC has refused Tor's exits before, and while it does the bridge quotes nothing. A new choice in Bridge, When Tor Cannot Read the Price, lets the bridge read NonKYC and CoinCodex directly or through a SOCKS5 proxy of yours (a VPN's, for instance) instead. It is off by default, because either way shows them an address: this server's, or the proxy's. Bridge Status shows how the price was last read (suggested by Kilombino).
- Resize Channels: with each resize, Lightning Fork now tells the peer the most it lets the peer have in flight on the resized channel, and records the peer's own value (from Kilombino). 0.21.8-beta.24.5:0 applies them.
- Dashboard 1.3.2-blake2b.24.4: the XBT markets (see above), and when Tor cannot read the price, the bridge's market line says so and where to change it.

From 0.21.8-beta.24.2.1:0, if you are updating from an earlier version:

- Dashboard 1.3.2-blake2b.24.2.1: the payments list shows your newest payments. It showed the first 100 the node had made, so on a node with more, the latest never appeared (from Kilombino).

From 0.21.8-beta.24.2:0, if you are updating from an earlier version:

- The bridge prices from NonKYC. The Neoxa exchange was breached and has closed, and since then a bridge following the market has quoted nothing, because it read its price from Neoxa. It now reads NonKYC's BTCB2_BTC order book, checks it against NonKYC's BTCB2_USDT book over the BTC price, and quotes nothing while NonKYC's price is more than 10% from CoinCodex's. In the dashboard, fiat amounts and the market rate that SHA256 invoice payments are checked against come from NonKYC too (fiat from CoinCodex while NonKYC cannot be read). Bridge Status says NonKYC instead of Neoxa.
- Resized channels: after a resize that raises the channel reserve, a peer that missed one message about the resize is no longer sent an error for a payment the old reserve allows. The Core Lightning port fails the channel on that error. Such payments are now accepted until the peer has caught up, which takes at most one reconnection.
- Resized channels: on the connection where a channel's reserve changes, this node's own payments keep both the old reserve and the new one, so they can't trip a peer that applies the change at a different point. When a resize completes as the two reconnect, a payment the new reserve doesn't allow waits for the next connection instead of being sent.
- Resized channels: a peer that reconnects after restoring from a channel backup, or after losing its record of a resize, has its payments accepted under the reserve it last knew, for that connection.
- These follow the reserve rules agreed with the Core Lightning port, whose v26.06.10-blake2b.2 carries the same.
- A new channel could be force closed after a reconnection: when Lightning Fork's first update on it was a fee change and the connection dropped at the wrong moment, it lost that update on restart and then refused the peer's valid signature. Fixed from upstream LND, which rates it critical.
- On StartOS 0.4.2, peers, apps using gRPC and watchtower clients can reach this node over IPv6 as well as IPv4: LND listens on both where the server gives the service an IPv6 address, and on IPv4 only where it doesn't (from Start9's LND package).
- Lightning Fork now reads its Bitcoin node's RPC login from the node's own small public folder, on a node that has one (Bitcoin Knots (BLAKE2b) Companion 29.5.0:2 or later, or Start9's Bitcoin 31.2:4 or later), instead of being given the node's whole data directory, wallets included. The bridge's SHA256 node does the same with its SHA256 Bitcoin node. Older nodes keep working as before (from Start9's LND package).
- Revoke Macaroons now stays requested until LND has confirmed the new root key; a lost reply used to clear the request without the revocation happening. If LND still doesn't confirm it after 3 starts in a row, Lightning Fork keeps running, tries again at the next start, and says so in a notification. A Reset Wallet Transactions requested together with a revocation is no longer dropped (from Start9's LND package).
- Channel backups: rclone 1.76.0 instead of 1.75.2, a security update. It stops trusting a set of compromised certificate authorities when connecting to a backup target over HTTPS (Google Drive, Dropbox, Nextcloud), and refuses a redirect from HTTPS to plain HTTP. A Nextcloud address that redirects that way now shows as a failed target; one entered as http:// is unaffected.
- Dashboard 1.3.2-blake2b.24.2: fiat amounts and the market rate from NonKYC (see above), and rclone 1.76.0 for the backup agent it runs on Umbrel.
- Channel backups: turning a backup target on or off, or a backup succeeding or failing, now shows in the Channel Backup and Bridge Node Channel Backup checks at once, instead of up to 30 seconds later (from Start9's LND package).

From 0.21.8-beta.24.1:0, if you are updating from an earlier version:

- Channels that stayed "opening" after their funding transaction confirmed, and force closes that stayed waiting after their closing transaction confirmed, on a node without a transaction index such as one using a pruned Bitcoin Knots BLAKE2b node. 0.21.8-beta.24:0 fixed one cause; this fixes the other: when LND republished a transaction at startup, it could record that it had looked past the block that confirmed it. A channel stuck this way finds its confirmation after the update, though the first start can take longer while LND looks again (reported and tested by bmdavll).
- LND no longer shuts down when the Bitcoin node it uses is only restarting: it asks again for up to 5 minutes before deciding the node has changed chains (from Kilombino). A node that is reindexing is waited for until its chain passes the first Bitcoin BLAKE2b block, however long that takes.
- Raising the fee of a cooperative close twice in quick succession no longer makes the close fail and need retrying (from 2rdzy).
- Stop, updates and restarts can no longer be held up by a status check that never finishes: a check that has not finished after a few minutes says so, and no longer keeps the service from stopping. The same problem made Bitcoin Knots (BLAKE2b) Companion updates hang before its 29.5.0:1.
- Initialize Wallet: if LND cannot create the wallet, Start Fresh now shows LND's error instead of a recovery phrase for a wallet that was never created, and can be run again (from Start9's LND package).

From 0.21.8-beta.24:0, if you are updating from an earlier version:

- Lightning Fork on LND 0.21.8. Among its fixes: on a node without a transaction index, such as one using a pruned Bitcoin Knots BLAKE2b node, a channel could stay "opening" after its funding transaction confirmed, because LND's record of how far it had looked moved past the block that confirmed it. After this update such a channel finds its confirmation and opens. Also: a peer whose channel is still waiting for its funding to confirm gets the reconnection message it expects, so it no longer disconnects and takes your other channels with it offline; a deadlock between a failing channel and a cooperative close is fixed; and sweeps, forwarded payments across reconnections and AMP payments recover better.
- Resize Channels: after a resize, the payments and fee updates your peer sends again when you reconnect are accepted under the reserves from before the resize until its next commitment, instead of closing the connection on every reconnection.
- Apps that reconnect your peers every few minutes, such as LNDg, no longer pile up hundreds of connection attempts to a peer that is offline.
- Raising the fee of a cooperative close just after a reconnection now waits until the channel is ready for it, instead of failing (from 2rdzy).
- The bridge's SHA256 node runs LND 0.21.8.
- Channel backups use rclone 1.75.2, downloaded from rclone and checked against its published checksum, instead of 1.68.2. Messages now say that LND writes channel.backup each time it starts, once it has caught up with the chain.
- Instructions: if you publish the Peer Interface through StartTunnel to keep your home IP private, send outbound traffic through the tunnel too.
- Dashboard 1.3.2-blake2b.24: a channel whose peer has no name yet shows the peer's key instead of a loading bar, and peer names are shown without control characters.
- Needs StartOS 0.4.0.2 or newer, as since 0.21.4-beta.19:0.

From 0.21.6-beta.23:0, if you are updating from an earlier version: Lightning Fork 0.21.6-beta-blake2b.23.

- If a Bitcoin node this service uses fails to update, StartOS puts the node's data back by swapping folders, and Lightning Fork kept reading the old copy: LND, or the bridge's SHA256 node, kept the node's old RPC credentials and every call to it failed. Lightning Fork now restarts itself when its own Bitcoin node starts again and the node's new credentials have not reached it 30 seconds after the node is ready, and the bridge's SHA256 node is set up again each time its SHA256 Bitcoin node starts and is ready.
- With a pruned Bitcoin Knots BLAKE2b node, blocks it has pruned are fetched only from peers that advertise the BLAKE2b service bit, which Bitcoin Knots 29.4.3 requires before it serves blocks past the fork.
- The bridge: a swap whose hold invoice the node deleted (with the gc-canceled-invoices options on) now ends instead of retrying forever, once the bridge has checked it is reading the node that issued the invoice; on any other node it stops and is listed as needing the operator. A swap already stuck this way ends after the update.
From 0.21.6-beta.22:0, if you are updating from an earlier version: Lightning Fork on LND 0.21.6.

- Resize Channels: after an aborted resize attempt, the channel's reserves now change at the next connection, as the spec says. If your channel's peer runs Lightning Fork 0.21.4-beta.19 to .21.3, upgrade both, or reconnect after each resize locks: otherwise a later aborted attempt can leave the two sides disagreeing about reserves until they reconnect, which at worst force closes the channel.
- LND no longer proposes or accepts a commitment fee rate below 253 sat/kw. A node on an older release with a maximum commitment fee rate of 1 sat/vB cannot open a channel to yours until it raises that setting or upgrades.
- The bridge copes with a SHA256 node slow to answer, which a busy or pruned SHA256 Bitcoin node causes: it says the node is slow and why, waits up to 5 minutes before calling it unreachable, and no longer reports a slow wallet unlock as a wrong password. Quotes whose payout has no usable route are refused instead of funded and refunded.
- LND shows as running while it is slow to answer, instead of restarting the dashboard, the channel backup agent and the other services that depend on it (from Start9's LND package).
- BOLT 12: a paid invoice is kept as the payment's request. If you go back to an earlier version, BOLT 12 payments made on this one no longer show in the payment list, though they stay in the database.
- Dashboard 1.3.2-blake2b.22: whole numbers where LND reads whole numbers, the watchtower sweep fee rate, no trust in the certificate roots behind the compromised eMudhra keys, and the coinbase maturity of Bitcoin Knots 29.4.3 in the wallet.

From 0.21.4-beta.21.3:0, if you are updating from an earlier version: coinbase maturity under Bitcoin Knots 29.4.3: bitcoins mined in block 979919 or later need 25920 confirmations (about 180 days) before a spend of them is accepted, until RDTS expires in September 2027, while bitcoins mined before keep 6480 (about 45 days). The wallet now offers and counts each mined output by the rule its block falls under, and a channel funded by your own mined output waits as long. Earlier versions would have offered an output from block 979919 after 6480 confirmations, which upgraded nodes refuse to relay; that could first happen at block 986399, so nothing has gone wrong yet. This only concerns a wallet paid directly by mining. Nothing else changes.

From 0.21.4-beta.21.2:0, if you are updating from an earlier version: Fixes:

- Restoring channels from a channel backup works. In every earlier release LND refused every restore through its RPC as a backup from another chain: Recover channels in the dashboard, and the restore that runs after you recover this service from a StartOS backup. That one then took the refusal for a damaged copy, logged that it skipped it, and finished without restoring any channel. If you recovered this service from a StartOS backup before this version, its channels were not restored, though copies of the channel backup remain on the node and on your backup targets: do not recover the service again (channels opened since would be lost), and open an issue at github.com/paulscode/lightning-fork-startos so we can restore them with you. Restoring when you create the wallet was not affected.
- Apps that follow channel events (SubscribeChannelEvents) no longer have their stream cut with "internal server error" at the first payment on a channel, which started in 0.21.4-beta.19.
- The bridge's SHA256 node no longer stops answering while it learns the SHA256 Lightning network. It checked every public channel against the SHA256 Bitcoin node one block at a time, which on a pruned node took hours, and the bridge timed out waiting. It now takes channel announcements as given, as phone wallets do, so a payment may occasionally try a channel that has since closed and then route around it. Its own channels are watched on chain as before.
- The SHA256 node runs LND 0.21.6, which turns off Multipath TCP listeners itself (CVE-2026-98432), as Lightning Fork's own LND now does too.

From 0.21.4-beta.21.1:6, if you are updating from an earlier version: Security: Lightning Fork's nodes now listen on plain TCP instead of Multipath TCP. A serious Linux kernel bug, CVE-2026-98432, has a published attack that takes over a server through a Multipath TCP listener, and Go programs such as LND listen that way by default. This closes that route. It does not fix the kernel bug, which needs a StartOS update with a patched kernel; until then, if your node accepts peer connections from the internet rather than only through Tor, consider turning that off. Nothing else changes.

From 0.21.4-beta.21.1:5, if you are updating from an earlier version: troubleshooting for the bridge's SHA256 node: SHA256 Node Logging (Actions, Bridge) turns on detailed logging for that node only, and Capture SHA256 Node State then writes what it is doing into the logs, for when the bridge reports that the node does not answer. Download the logs from the Logs page, then set the logging back to Normal. Nothing else changes.

From 0.21.4-beta.21.1:3, if you are updating from an earlier version: a fix for the bridge's SHA256 node: after the SHA256 Bitcoin node restarted (an update, a reboot), the SHA256 node kept the Bitcoin node's old RPC credentials and every call failed with status 401, so the bridge stopped until Lightning Fork was restarted. It now restarts the SHA256 node by itself when the Bitcoin node's credentials change, without restarting Lightning Fork.

From 0.21.4-beta.21.1:1, if you are updating from an earlier version: for apps that connect to Lightning Fork, a copy of its TLS certificate, alone in a folder of its own, that other StartOS packages can read without seeing the macaroons or the wallet beside it. The same daemon as 0.21.4-beta.21.1:0.

From 0.21.4-beta.21.1:0, if you are updating from an earlier version: Lightning Fork is built with Go 1.27.3, which stops trusting a set of compromised certificate authority intermediates (CVE-2026-111943). Earlier builds still trusted them for the node's outbound HTTPS: fee estimates from a fee URL and, if you run the bridge, its price sources. Nothing else changes.

From 0.21.4-beta.21:0, if you are updating from an earlier version: pay short-lived SHA256 invoices through a bridge. Shops often issue invoices that live about a minute; the bridge refused anything with less than 15 minutes left and now quotes an invoice while it has at least 20 seconds. The phone app (0.2.3) gets a firm price as soon as an invoice is scanned, shows its countdown, and pays in one tap. Both the bridge and the paying node need this version. If a payout can't arrive in time, the payer is refunded within seconds.

Channel backups: a warning before Google ends a Drive sign-in (a Google Cloud app still in Testing ends it after 7 days), a refused sign-in explained with the sign-in link offered again, and a failing backup target no longer keeps LND showing as starting for 5 minutes after a restart.

Also: LND on SQLite could hang for every caller when two invoice subscriptions resumed at once; fixed. Bridge hold invoices carry the destination invoice's payment metadata.

From 0.21.4-beta.20:0, if you are updating from an earlier version: a hardened bridge after a private security review by cguida (thank you), bridge pricing from two exchanges, and no bridge outage after a difficulty retarget. From 0.21.4-beta.19:0: resize channels without closing them, off until you turn on Resize Channels in Actions, Channel Settings; turning it on upgrades the channel database, and StartOS then refuses to install an older Lightning Fork over this one.

Lightning Fork 0.21.8-beta-blake2b.24.2, dashboard 1.3.2-blake2b.24.`,
  },
  migrations: {
    // Resize Channels moves the channel database to a version older
    // daemons refuse to open, and the package can't tell whether it has
    // (UPDATING.md). Carry this into the next `current`.
    down: IMPOSSIBLE,
    // Completes a saved Nextcloud address to the /remote.php/dav/files/USER
    // form rclone requires, as Start9's LND package does in its :4
    // migration. Idempotent: a complete address comes back unchanged and
    // is not written. Carry it into the next `current` (UPDATING.md): a
    // node that skips this release would never run it otherwise.
    //
    // Best effort: an unreadable configuration must not fail the update,
    // which the backup agent reports on its own.
    up: completeNextcloudUrl,
    // The test build 0.21.8-beta.24:1 (v0.21.8-beta.24.1-rc1, sideloaded to
    // test the fix for #1) needs an entry of its own. start-sdk 2.0.9
    // compares prerelease parts only as far as the left-hand version has
    // them, so it finds 0.21.8-beta.24:1 neither below this version nor equal
    // to it: `up` alone gives it no path, the migration throws "cannot
    // migrate", and the update fails. 0.21.8-beta.24:0 compares equal and
    // needs nothing. Keep this while the test build can still be installed.
    //
    // It also breaks a revision-only bump (0.21.8-beta.24.2:0 to :1): the
    // SDK's normalize() folds "<=0.21.8-beta.24.2:1 || =0.21.8-beta.24:1"
    // into "<=0.21.8-beta.24:1", which leaves out every 24.1 and 24.2
    // release, and StartOS refuses the update. A new prerelease part
    // (24.2.1:0) normalizes correctly; check canMigrateFrom with
    // `start-cli s9pk inspect <s9pk> manifest` before each release.
    other: { '=0.21.8-beta.24:1': { up: completeNextcloudUrl } },
  },
})

async function completeNextcloudUrl({ effects }: { effects: T.Effects }) {
  try {
    const nextcloud = (await channelBackupJson.read().once())?.nextcloud
    if (!nextcloud?.url) return
    let url: string
    try {
      url = nextcloudDavUrl(nextcloud.url, nextcloud.user)
    } catch {
      return
    }
    if (url !== nextcloud.url)
      await channelBackupJson.merge(effects, {
        nextcloud: { ...nextcloud, url },
      })
  } catch (e) {
    console.warn('Could not complete the saved Nextcloud address', e)
  }
}
