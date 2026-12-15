import { Envelope, Wallet as CoreWallet, type WalletStatus } from '@0xsequence/wallet-core'
import { Config, Context, Payload } from '@0xsequence/wallet-primitives'
import { Address, Hex } from 'ox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Signatures as SignaturesDb } from '../src/dbs/signatures.js'
import { Actions, Manager } from '../src/sequence/index.js'
import { newManager } from './constants.js'

const wallet = Address.from(`0x${'11'.repeat(20)}`)
const configuration = {
  topology: { type: 'subdigest', digest: Hex.fromString(`0x${'00'.repeat(32)}`) },
  threshold: 1n,
  checkpoint: 0n,
} as Config.Config

function walletStatus(configuration: Config.Config): WalletStatus {
  const imageHash = Hex.from(Config.hashConfiguration(configuration))
  return {
    address: wallet,
    isDeployed: false,
    configuration,
    imageHash,
    pendingUpdates: [],
    counterFactual: { context: Context.KnownContexts[0]!, imageHash },
  }
}

function updateEnvelope(byte: string): Envelope.Envelope<Payload.ConfigUpdate> {
  return {
    wallet,
    chainId: 1,
    configuration,
    payload: { type: 'config-update', imageHash: Hex.fromString(`0x${byte.repeat(32)}`) },
  }
}

function guardMigrationEnvelope(byte: string): Envelope.Envelope<Payload.ConfigUpdate> {
  const signer = { type: 'signer' as const, address: wallet, weight: 1n }
  const configuration = {
    threshold: 1n,
    checkpoint: 0n,
    topology: [[signer, signer], signer],
  } as Config.Config
  const targetConfiguration = { ...configuration, checkpoint: configuration.checkpoint + 1n }
  return {
    ...updateEnvelope(byte),
    configuration,
    payload: {
      type: 'config-update',
      imageHash: Hex.from(Config.hashConfiguration(targetConfiguration)),
    },
  }
}

describe('Guard migration request priority', () => {
  let manager: Manager | undefined
  let secondManager: Manager | undefined

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all([manager?.stop(), secondManager?.stop()])
    manager = undefined
    secondManager = undefined
  })

  it('defers migration without replacing a pending ordinary update', async () => {
    manager = newManager()
    const ordinaryId = await manager.signatures.request(updateEnvelope('01'), Actions.SessionUpdate)

    await expect(manager.signatures.request(updateEnvelope('02'), Actions.MigrateGuard)).rejects.toThrow(
      'guard-migration-deferred',
    )
    expect(await manager.signatures.list()).toEqual([
      expect.objectContaining({ id: ordinaryId, action: Actions.SessionUpdate, status: 'pending' }),
    ])
  })

  it('lets an ordinary update preempt an idle pending migration', async () => {
    manager = newManager()
    const migrationId = await manager.signatures.request(updateEnvelope('01'), Actions.MigrateGuard)
    const ordinaryId = await manager.signatures.request(updateEnvelope('02'), Actions.SessionUpdate)

    const requests = await manager.signatures.list()
    expect(requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: migrationId, action: Actions.MigrateGuard, status: 'cancelled' }),
        expect.objectContaining({ id: ordinaryId, action: Actions.SessionUpdate, status: 'pending' }),
      ]),
    )
  })

  it('reuses the same pending migration instead of cancelling its collected signatures', async () => {
    manager = newManager()
    const migrationId = await manager.signatures.request(updateEnvelope('01'), Actions.MigrateGuard)
    const reusedId = await manager.signatures.request(updateEnvelope('01'), Actions.MigrateGuard)

    expect(reusedId).toBe(migrationId)
    expect(await manager.signatures.list()).toEqual([
      expect.objectContaining({ id: migrationId, action: Actions.MigrateGuard, status: 'pending' }),
    ])
  })

  it('keeps an ordinary update queued during a submitted migration pending for correction', async () => {
    const sharedSignatures = new SignaturesDb(`guard-completion-${Date.now()}`)
    manager = newManager({ enableGuardMigration: true, networks: [], signaturesDb: sharedSignatures })
    secondManager = newManager({ enableGuardMigration: true, networks: [], signaturesDb: sharedSignatures })

    const migrationId = await manager.signatures.request(updateEnvelope('01'), Actions.MigrateGuard)
    const ordinaryId = await secondManager.signatures.request(updateEnvelope('02'), Actions.SessionUpdate)

    await manager.signatures.complete(migrationId)

    const requests = await manager.signatures.list()
    expect(requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: migrationId, action: Actions.MigrateGuard, status: 'completed' }),
        expect.objectContaining({ id: ordinaryId, action: Actions.SessionUpdate, status: 'pending' }),
      ]),
    )
  })

  it('rejects a stale base before saving and accepts only an exact already-applied target on retry', async () => {
    const coreWallet = new CoreWallet(wallet)
    const expectedConfigurationHash = Hex.from(Config.hashConfiguration(configuration))
    const staleConfiguration = { ...configuration, checkpoint: 1n }
    vi.spyOn(coreWallet, 'getStatus').mockResolvedValue(walletStatus(staleConfiguration))
    vi.spyOn(coreWallet.stateProvider, 'getConfiguration').mockResolvedValue(staleConfiguration)
    const saveUpdate = vi.spyOn(coreWallet.stateProvider, 'saveUpdate').mockResolvedValue()

    await expect(
      coreWallet.submitUpdate(Envelope.toSigned(updateEnvelope('01')), { expectedConfigurationHash }),
    ).rejects.toThrow('configuration-update-stale')
    expect(saveUpdate).not.toHaveBeenCalled()

    const targetConfiguration = {
      ...configuration,
      checkpoint: 2n,
      topology: { type: 'subdigest' as const, digest: Hex.fromString(`0x${'22'.repeat(32)}`) },
    }
    const targetHash = Hex.from(Config.hashConfiguration(targetConfiguration))
    const targetEnvelope = {
      ...updateEnvelope('02'),
      payload: { type: 'config-update' as const, imageHash: targetHash },
    }
    vi.spyOn(coreWallet, 'getStatus').mockResolvedValue(walletStatus(targetConfiguration))
    vi.spyOn(coreWallet.stateProvider, 'getConfiguration').mockResolvedValue(targetConfiguration)

    await expect(
      coreWallet.submitUpdate(Envelope.toSigned(targetEnvelope), { expectedConfigurationHash }),
    ).resolves.toBeUndefined()
    expect(saveUpdate).not.toHaveBeenCalled()
  })

  it('serializes competing ordinary and migration request admissions', async () => {
    manager = newManager()
    const outcomes = await Promise.allSettled([
      manager.signatures.request(updateEnvelope('01'), Actions.SessionUpdate),
      manager.signatures.request(updateEnvelope('02'), Actions.MigrateGuard),
    ])

    const requests = await manager.signatures.list()
    const pending = requests.filter((request) => request.status === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]?.action).toBe(Actions.SessionUpdate)
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)
  })

  it('does not complete a disabled, cancelled, or terminal migration request', async () => {
    manager = newManager({ enableGuardMigration: true, networks: [] })
    const requestId = await manager.signatures.request(updateEnvelope('01'), Actions.MigrateGuard)
    const sequence = (manager as any).shared.sequence

    sequence.enableGuardMigration = false
    await expect(manager.wallets.completeConfigurationUpdate(requestId)).rejects.toThrow('guard-migration-disabled')
    expect((await manager.signatures.list())[0]?.status).toBe('pending')

    sequence.enableGuardMigration = true
    await manager.signatures.cancel(requestId)
    const getStatus = vi
      .spyOn(CoreWallet.prototype, 'getStatus')
      .mockResolvedValue(walletStatus({ ...configuration, checkpoint: 1n }))
    await expect(manager.wallets.completeConfigurationUpdate(requestId)).rejects.toThrow(
      'signature-request-not-pending',
    )
    expect(getStatus).toHaveBeenCalledOnce()
    sequence.enableGuardMigration = false
    await expect(manager.wallets.completeConfigurationUpdate(requestId)).rejects.toThrow('guard-migration-disabled')
    expect(getStatus).toHaveBeenCalledOnce()
    expect((await manager.signatures.list())[0]?.status).toBe('cancelled')
  })

  it('reconciles a cancelled migration only when its exact target is already current', async () => {
    const sharedSignatures = new SignaturesDb(`guard-reconcile-${Date.now()}`)
    manager = newManager({ enableGuardMigration: true, networks: [], signaturesDb: sharedSignatures })
    secondManager = newManager({ enableGuardMigration: true, networks: [], signaturesDb: sharedSignatures })
    const requestId = await manager.signatures.request(guardMigrationEnvelope('01'), Actions.MigrateGuard)
    const ordinaryId = await secondManager.signatures.request(updateEnvelope('02'), Actions.SessionUpdate)
    const request = await manager.signatures.get(requestId)
    if (!Payload.isConfigUpdate(request.envelope.payload)) throw new Error('test-request-payload-invalid')
    expect(request.status).toBe('cancelled')

    const targetConfiguration = {
      ...request.envelope.configuration,
      checkpoint: request.envelope.configuration.checkpoint + 1n,
    }
    const appliedStatus = walletStatus(targetConfiguration)
    expect(appliedStatus.imageHash).toBe(request.envelope.payload.imageHash)
    const getStatus = vi.spyOn(CoreWallet.prototype, 'getStatus').mockResolvedValue(appliedStatus)
    const submitUpdate = vi.spyOn(CoreWallet.prototype, 'submitUpdate').mockResolvedValue()
    const prepareSettlement = vi.spyOn(manager.wallets, 'prepareGuardSettlement')

    await manager.wallets.completeConfigurationUpdate(requestId)

    expect(getStatus).toHaveBeenCalledOnce()
    expect(submitUpdate).not.toHaveBeenCalled()
    expect(prepareSettlement).not.toHaveBeenCalled()
    expect(await manager.signatures.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: requestId, status: 'completed' }),
        expect.objectContaining({ id: ordinaryId, action: Actions.SessionUpdate, status: 'pending' }),
      ]),
    )
  })

  it('does not send a disabled or cancelled settlement request', async () => {
    manager = newManager({ enableGuardMigration: true, networks: [] })
    const envelope: Envelope.Envelope<Payload.Calls> = {
      wallet,
      chainId: 0,
      configuration,
      payload: { type: 'call', space: 1n, nonce: 0n, calls: [] },
    }
    const requestId = await manager.signatures.request(envelope, Actions.GuardSettlement)
    const sequence = (manager as any).shared.sequence

    sequence.enableGuardMigration = false
    await expect(manager.wallets.completeGuardSettlement(requestId)).rejects.toThrow('guard-migration-disabled')
    expect((await manager.signatures.list())[0]?.status).toBe('pending')

    sequence.enableGuardMigration = true
    await manager.signatures.cancel(requestId)
    await expect(manager.wallets.completeGuardSettlement(requestId)).rejects.toThrow('signature-request-not-pending')
  })
})
