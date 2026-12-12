import { lndConfFile } from '../fileModels/lnd.conf'
import { i18n } from '../i18n'
import { sdk } from '../sdk'
import { mainMounts, selfGrpcHost } from '../utils'

export const towerInfo = sdk.Action.withoutInput(
  // id
  'tower-info',

  // metadata
  async ({ effects }) => ({
    name: i18n('Watchtower Server Info'),
    description: i18n('Get your Tower Server URL'),
    warning: null,
    allowedStatuses: 'only-running',
    group: i18n('Watchtower'),
    visibility: (await lndConfFile
      .read((c) => c['watchtower.active'])
      .const(effects))
      ? 'enabled'
      : { disabled: i18n('Watchtower Server must be enabled') },
  }),

  // the execution function
  async ({ effects }) => {
    const res = await sdk.SubContainer.withTemp(
      effects,
      { imageId: 'lnd' },
      mainMounts,
      'tower-info',
      async (subc) => {
        return subc.execFail([
          'lncli',
          `--rpcserver=${selfGrpcHost}`,
          'tower',
          'info',
        ])
      },
    )

    if (res.stdout !== '' && typeof res.stdout === 'string') {
      const parsedRes: {
        pubkey: string
        listeners: string[]
        uris: string[]
      } = JSON.parse(res.stdout)
      return {
        version: '1',
        title: i18n('Tower Info'),
        message: i18n(
          'Share this URL with other Lightning Fork nodes on 0.21.3-beta-blake2b.14 or later to let them use your server as a watchtower. A stock LND node, or an earlier release, cannot use it.',
        ),
        result: {
          type: 'single',
          value: parsedRes.uris[0],
          copyable: true,
          qr: true,
          masked: true,
          launchable: false,
        },
      }
    } else {
      return {
        version: '1',
        title: i18n('Tower Info'),
        message: i18n('Error fetching tower info'),
        result: {
          type: 'single',
          value: JSON.stringify(res.stderr),
          copyable: true,
          qr: false,
          masked: false,
          launchable: false,
        },
      }
    }
  },
)
