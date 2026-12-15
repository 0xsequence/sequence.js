import { Envelope } from '@0xsequence/wallet-core'
import { Config, Payload } from '@0xsequence/wallet-primitives'
import { Address, Hex } from 'ox'
import { afterEach, describe, expect, it } from 'vitest'
import { Actions, Manager } from '../src/sequence/index.js'
import { newManager } from './constants.js'

const wallet = Address.from(`0x${'11'.repeat(20)}`)
const configuration = {
  topology: { type: 'subdigest', digest: Hex.fromString(`0x${'00'.repeat(32)}`) },
  threshold: 1n,
  checkpoint: 0n,
} as Config.Config

function updateEnvelope(byte: string): Envelope.Envelope<Payload.ConfigUpdate> {
  return {
    wallet,
    chainId: 1,
    configuration,
    payload: { type: 'config-update', imageHash: Hex.fromString(`0x${byte.repeat(32)}`) },
  }
}

describe('Guard migration request priority', () => {
  let manager: Manager | undefined

  afterEach(async () => {
    await manager?.stop()
    manager = undefined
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
    await expect(manager.wallets.completeConfigurationUpdate(requestId)).rejects.toThrow(
      'signature-request-not-pending',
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
