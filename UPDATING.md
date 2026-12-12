# Updating

## Upstream daemon

The image builds `github.com/paulscode/lightning-fork` at `LIGHTNING_FORK_REF`
in `Dockerfile`. To move to a new daemon release: set the ref to the new commit
(a tag is fine; the builder records the resolved commit), set `version` in
`startos/versions/current.ts`, write release notes, `npx tsc --noEmit`,
`make x86`, install and verify against a running BLAKE2b node, then a
universal build.

### The version

The package version names the daemon release it ships, so the number users
see in the registry is the one the daemon reports:

| Daemon | Package version |
| --- | --- |
| `0.21.3-beta-blake2b.12`, the first package under this scheme | `0.21.3-beta.12:0` |
| `0.21.3-beta-blake2b.13` | `0.21.3-beta.13:0` |
| the same daemon, a package-only fix | `0.21.3-beta.13:1` |
| `0.21.3-beta-blake2b.14` | `0.21.3-beta.14:0` |
| `0.21.3-beta-blake2b.17` | `0.21.3-beta.17:0` |
| `0.21.4-beta-blake2b.18`, the first on lnd 0.21.4 | `0.21.4-beta.18:0` |
| `0.21.4-beta-blake2b.19` | `0.21.4-beta.19:0` |

That is `<lnd base>-beta.<fork release>:<package revision>`, the revision
starting at 0 for each daemon release. The daemon's own spelling,
`beta-blake2b.13`, is not a valid StartOS version: its pre-release part takes
only dot-separated segments that are all letters or all digits, so neither the
hyphen nor `blake2b` parses. The Umbrel app spells the same release
`0.21.3-beta-blake2b.13.0`.

Up to `0.21.3-beta:9` the part after the colon counted packages rather than
naming the daemon, so `:9` shipped `0.21.3-beta-blake2b.12`, and users referred
to the same release as both "beta 9" and "beta 12". Any `beta.N` sorts above
those, so the switch needs nothing beyond the new number; checked with the SDK,
including the upgrade from `:9` and `:7` through `current`'s migration. Never
publish an upstream release candidate: `beta.rc1` is not a valid version
either.

start-sdk 2.0.9 compares pre-release parts only as far as the left-hand
version has them, so `0.21.8-beta.24:x` and `0.21.8-beta.24.1:0` look equal
from the shorter side, and the package revision decides. A point release
(`beta.N.1`) after `beta.N` therefore migrates differently from each revision
of `beta.N`: from `:0` the graph sees no change and runs no `up` (harmless
while `current`'s migrations are idempotent and already ran), and from `:1`
or above it finds no path and the update fails with "cannot migrate" unless
`current` lists that revision in `migrations.other` with an exact range
(`'=0.21.8-beta.24:1'`; a key without `=` matches nothing). So a test build
should not take a revision above the release it precedes, and a migration
added in a point release does not run on nodes coming from `beta.N:0`: put
such a migration in the next `beta.N+1` instead. Before publishing, run the
package's own `versionGraph.migrate` from every version in the registry and
from any test build handed out (`npx tsx`, with a stub `effects` that has
`setDataVersion`).

start-sdk 5 orders pre-release parts in full: `0.21.8-beta.24:1` sorts below
`0.21.8-beta.24.1:0`, and every revision of `beta.N` below `beta.N.1`. With
`0.21.8-beta.24.6:0`, and with a next version of `0.21.8-beta.24.7:0`,
`0.21.8-beta.24.6:1` or `0.21.8-beta.25:0`, `canMigrateFrom` is `<=current`,
which takes every release from `0.21.4-beta.18:0` on and the test build
`0.21.8-beta.24:1`, and the graph migrates from each through `up` (checked
with the SDK, `versionGraph.migrate` with a stub `effects`). The paragraph
above describes the SDK 2 releases, up to `0.21.8-beta.24.6:0`;
`current`'s `other` entry for `0.21.8-beta.24:1` is now redundant and harmless.
StartOS itself compares versions when it offers an update, so still check
`canMigrateFrom` with `start-cli s9pk inspect` before each release.

`lndinit` is built from its source in the Dockerfile (`LNDINIT_REF`, now
the `v0.1.38-beta` commit, for lnd v0.21.4) with one patch,
`patches/lndinit-fork-channeldb-version.patch`: stock lndinit refuses a
channel database at any version but the latest stock lnd knows, and Lightning
Fork's is past that. Move the ref together with the LND base version the
daemon is rebased on, checking that the patch still applies (the build fails
if it does not).

The bridge's SHA256 node runs the stock `lightninglabs/lnd` image (`sha256-lnd`
in `startos/manifest/index.ts`, now `v0.21.8-beta`, index digest in the
comment beside it). Move it when upstream LND releases, after checking that
`lncli state`, `--wallet-unlock-password-file` with
`--wallet-unlock-allow-create`, `--routing.assumechanvalid` (deprecated
upstream, still honoured in v0.21.6; if it goes, the graph sync stalls the
bridge again on a pruned node), and the REST routes the dashboard uses still
behave as `sha256Node.ts` and the daemon's `bridgerpc` expect; keep the Umbrel
app's pin (`docker-compose.yml`, `sha256-lnd`) on the same version.

## Start9's LND package

This package tracks `Start9Labs/lnd-startos` (`upstream` remote). To pull
their changes, merge or rebase `startos-0.4` onto their `master` and re-apply
the intent of `startos/backends.ts`, `startos/dependencies.ts`, the
`chain-identity` health check in `startos/main.ts`, the node selection action,
and the removals listed in `README.md`. Their version files below `current`
must not come back: they migrate their package's data, never this one's, and
every revision of this package upgrades through `current`'s migration, so
whatever it does must be idempotent.

For the same reason, a migration written into `current` must be carried into
the next `current` when a release rewrites the file, or a node that skips a
release never runs it. `0.21.3-beta.14:0` added the first: completing a saved
Nextcloud address to the `/remote.php/dav/files/USER/` form rclone requires.
Keep it until no installed package could predate it.

`0.21.4-beta.19:0` added `down: IMPOSSIBLE`: once a node has run with Resize
Channels on, its channel database is at a version older daemons refuse to
open, and the package can't tell whether that happened. Without it the SDK
adds a downgrade edge that does nothing, so StartOS would install the older
package over the newer data and the daemon would then fail to start. Keep it
in every later `current`; to go back, roll forward with a fix instead.

## Dependencies

- `bitcoin-core-startos` (`next/28.x`) and `knots-blake2b-startos` (`main`)
  are npm `github:` dependencies; `startos/backends.ts` imports their host ids
  and ports so a change on their side is a type error here.
- The companion's minimum version (`>=1.0.0:31`) is the revision with the
  official action set (the `autoconfig` action this package drives).
