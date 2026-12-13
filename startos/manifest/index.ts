import { setupManifest } from '@start9labs/start-sdk'
import { long, short } from './i18n'

export const manifest = setupManifest({
  id: 'lightning-fork',
  title: 'Lightning Fork',
  license: 'MIT',
  packageRepo: 'https://github.com/paulscode/lightning-fork-startos',
  upstreamRepo: 'https://github.com/paulscode/lightning-fork',
  marketingUrl: 'https://github.com/paulscode/lightning-fork',
  donationUrl: null,
  description: { short, long },
  // No osVersion: start-sdk 5 stamps 0.4.3, the oldest StartOS a package
  // built with it runs on. An explicit value is kept as written, so the
  // 0.4.0.2 that releases from 2026-10-11 to the move to SDK 5 set would
  // offer this one to servers it cannot run on.
  // `dashboard` holds the dashboard's own small state (password, settings)
  // and copies of the two LND files it needs (tls.cert, admin.macaroon), so
  // the dashboard container mounts nothing of LND's: SDK 2 did not honour
  // `readonly` on a package's own volumes.
  volumes: ['main', 'dashboard'],
  // `emulateMissing: false` on every image: SDK 3 made emulating a missing
  // architecture the default, where SDK 2 emulated none. These images are
  // built for aarch64 and x86_64 only, and are not offered anywhere else.
  images: {
    dashboard: {
      // The Umbrel Lightning app's web UI, forked for this chain and run in
      // its StartOS mode (github.com/paulscode/umbrel-lightning-fork). Pulled
      // by tag at pack time, not by digest: a universal pack pulls the image
      // for both architectures, and Docker cannot hold one digest reference
      // for two platforms ("cannot overwrite digest"). The tag is never moved
      // once published. What it resolved to when this version was released,
      // to compare with `docker buildx imagetools inspect <tag>`:
      //   index sha256:d9392d60793883190ec7444086c7a138eb2e02cfe6d9967fc49a577e48b55a5b
      // The Makefile refuses to pack while a digest placeholder is in
      // place, for a future edit that forgets this line.
      source: {
        dockerTag: 'paulscode/umbrel-lightning-fork:1.3.2-blake2b.24.9.1',
      },
      arch: ['aarch64', 'x86_64'],
      emulateMissing: false,
    },
    // The bridge's own SHA256 Lightning node: the official lnd image,
    // unmodified, pinned by tag (see the dashboard image above for why not
    // by digest). Every change this fork makes is one that must not apply
    // on the SHA256 chain, so that node runs upstream's binary. What the tag
    // resolved to when this version was released:
    //   index sha256:f17b2944b1b76396cccbe58feac469b6cefb5f407557ac77f0880f136fb935f9
    'sha256-lnd': {
      source: {
        dockerTag: 'lightninglabs/lnd:v0.21.8-beta',
      },
      arch: ['aarch64', 'x86_64'],
      emulateMissing: false,
    },
    lnd: {
      // Built from ./Dockerfile: Lightning Fork from a pinned commit of
      // github.com/paulscode/lightning-fork, plus lndinit and the sqlite3 CLI
      // used by wallet setup and the bolt → SQLite migration
      // (startos/sqliteBackend.ts).
      source: {
        dockerBuild: {},
      },
      arch: ['aarch64', 'x86_64'],
      emulateMissing: false,
    },
  },
})
