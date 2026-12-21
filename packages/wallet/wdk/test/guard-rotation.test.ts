import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AbiFunction, Address, Bytes, Hex, Mnemonic, Provider, RpcTransport, Secp256k1, Signature } from 'ox'
import { Wallet as CoreWallet } from '@0xsequence/wallet-core'
import { Config, Constants, Payload } from '@0xsequence/wallet-primitives'
import type { Relayer } from '@0xsequence/relayer'
import {
  Actions,
  guardSettlementSpace,
  Manager,
  type SignerActionable,
  type SignerReady,
} from '../src/sequence/index.js'
import { Kinds } from '../src/sequence/types/signer.js'
import { LOCAL_RPC_URL, newManager } from './constants.js'

// Throwaway guard keys, they only ever sign inside this test
const oldWalletGuardPk = Secp256k1.randomPrivateKey()
const oldSessionsGuardPk = Secp256k1.randomPrivateKey()
const newWalletGuardPk = Secp256k1.randomPrivateKey()
const newSessionsGuardPk = Secp256k1.randomPrivateKey()

const guardKeys = new Map<string, Hex.Hex>(
  [oldWalletGuardPk, oldSessionsGuardPk, newWalletGuardPk, newSessionsGuardPk].map((pk) => [
    Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: pk })).toLowerCase(),
    pk,
  ]),
)

function addressOf(pk: Hex.Hex): Address.Address {
  return Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: pk }))
}

const newerWalletGuardPk = Secp256k1.randomPrivateKey()
guardKeys.set(addressOf(newerWalletGuardPk).toLowerCase(), newerWalletGuardPk)

const oldGuards = { wallet: addressOf(oldWalletGuardPk), sessions: addressOf(oldSessionsGuardPk) }
const newGuards = { wallet: addressOf(newWalletGuardPk), sessions: addressOf(newSessionsGuardPk) }
const newerGuards = { wallet: addressOf(newerWalletGuardPk), sessions: addressOf(newSessionsGuardPk) }

const provider = Provider.from(RpcTransport.fromHttp(LOCAL_RPC_URL))
// Anvil's first dev account, unlocked on the local fork
const relayerAccount: Address.Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'

// Stands in for the Sequence relayer: sponsors the settlement and sends it from a funded dev account
const relayed: { to: Address.Address; data: Hex.Hex; chainId: number }[] = []
let failNextRelay = false
let sponsorSettlement = true
const testRelayer = {
  kind: 'standard',
  type: 'test',
  id: 'test-relayer',
  isAvailable: async () => true,
  feeTokens: async () => ({ isFeeRequired: false }),
  feeOptions: async () => ({ options: [], sponsored: sponsorSettlement }),
  relay: async (to: Address.Address, data: Hex.Hex, chainId: number) => {
    if (failNextRelay) {
      failNextRelay = false
      throw new Error('relayer unavailable')
    }
    relayed.push({ to, data, chainId })
    const opHash = await provider.request({
      method: 'eth_sendTransaction',
      params: [{ from: relayerAccount, to, data }],
    })
    // Wait until it is mined, and fail like a relayer would if it reverted
    for (let i = 0; i < 50; i++) {
      const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [opHash] })
      if (receipt) {
        if (receipt.status !== '0x1') {
          throw new Error(`settlement reverted: ${opHash}`)
        }
        return { opHash }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`settlement not mined: ${opHash}`)
  },
  status: async () => ({ status: 'confirmed' }),
} as unknown as Relayer.Relayer

async function fund(wallet: Address.Address) {
  await provider.request({ method: 'anvil_setBalance' as any, params: [wallet, '0x16345785D8A0000'] as any })
}

async function onChainImageHash(manager: Manager, wallet: Address.Address) {
  const status = await new CoreWallet(wallet, {
    stateProvider: (manager as any).shared.sequence.stateProvider,
  }).getStatus(provider)
  return { onChain: status.onChainImageHash, latest: status.imageHash, deployed: status.isDeployed }
}

// Stands in for guard.sequence.app: signs the requested digest with the key behind `signer`,
// and records which guard was asked to sign.
const guardRequests: Address.Address[] = []
const realFetch = globalThis.fetch
const guardFetch = vi.fn(async (url: string, init: { body: string }) => {
  if (!String(url).startsWith('https://guard.test/')) {
    return realFetch(url, init as any)
  }
  const { signer, request } = JSON.parse(init.body)
  guardRequests.push(signer)
  const pk = guardKeys.get(signer.toLowerCase())
  if (!pk) {
    return new Response(JSON.stringify({ error: 'unknown signer' }), { status: 400 })
  }
  const signature = Secp256k1.sign({ payload: Bytes.fromHex(request.msg), privateKey: pk })
  return new Response(JSON.stringify({ sig: Signature.toHex(signature) }), { status: 200 })
})

async function signAll(manager: Manager, requestId: string) {
  // Devices sign first, the guard refuses to sign first
  const request = await manager.signatures.get(requestId)
  const device = request.signers.find((s) => s.handler?.kind === Kinds.LocalDevice)
  await (device as SignerReady).handle()

  const afterDevice = await manager.signatures.get(requestId)
  const guard = afterDevice.signers.find((s) => s.handler?.kind === Kinds.Guard && s.status === 'ready')
  expect(guard).toBeDefined()
  await (guard as SignerReady).handle()
}

describe('Guard rotation', () => {
  let manager: Manager | undefined

  beforeEach(() => {
    // The guard client uses window.fetch
    vi.stubGlobal('fetch', guardFetch)
    ;(window as any).fetch = guardFetch
  })

  afterEach(async () => {
    await manager?.stop()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    guardRequests.length = 0
    relayed.length = 0
    failNextRelay = false
    sponsorSettlement = true
  })

  function rotate(manager: Manager) {
    // Simulates shipping a new release: new guards become current, the old ones become legacy
    const sequence = (manager as any).shared.sequence
    sequence.guardAddresses = { ...newGuards }
    sequence.legacyGuardAddresses = { wallet: [oldGuards.wallet], sessions: [oldGuards.sessions] }
  }

  async function signUpWithOldGuards(mnemonic = Mnemonic.random(Mnemonic.english)) {
    manager = newManager(
      {
        guardUrl: 'https://guard.test',
        guardAddresses: { ...oldGuards },
        enableGuardMigration: true,
        relayers: [testRelayer],
      },
      undefined,
      `guard_rotation_${Date.now()}`,
    )
    manager.registerGuardUI(vi.fn())

    const wallet = await manager.wallets.signUp({
      mnemonic,
      kind: 'mnemonic',
      noGuard: false,
    })
    return wallet!
  }

  it('Should resolve legacy guard addresses to their role', async () => {
    manager = newManager({ guardAddresses: { ...newGuards }, legacyGuardAddresses: { wallet: [oldGuards.wallet] } })
    const guards = (manager as any).shared.modules.guards
    const signers = (manager as any).shared.modules.signers

    const [role, signer] = guards.getByAddress(oldGuards.wallet)
    expect(role).toBe('wallet')
    expect(signer.address).toBe(oldGuards.wallet)
    expect(await signers.kindOf(Address.from('0x' + '11'.repeat(20)), oldGuards.wallet)).toBe(Kinds.Guard)

    // Unknown addresses are still not guards
    expect(guards.getByAddress(oldGuards.sessions)).toBeUndefined()
  })

  it('Should not migrate wallets that already use the current guards', async () => {
    const wallet = await signUpWithOldGuards()
    expect(await manager!.wallets.needsGuardMigration(wallet)).toBe(false)
    expect(await manager!.wallets.migrateGuard(wallet)).toBeUndefined()
  })

  it('Should ignore an undefined legacy guard list', () => {
    manager = newManager({ legacyGuardAddresses: { wallet: undefined } })
    expect((manager as any).shared.modules.guards.getByAddress(oldGuards.wallet)).toBeUndefined()
  })

  it('Should leave legacy guards in an ordinary update when migration is disabled', async () => {
    manager = newManager({
      guardUrl: 'https://guard.test',
      guardAddresses: { ...oldGuards },
      enableGuardMigration: false,
      relayers: [testRelayer],
    })
    manager.registerGuardUI(vi.fn())
    const wallet = await manager.wallets.signUp({
      mnemonic: Mnemonic.random(Mnemonic.english),
      kind: 'mnemonic',
      noGuard: false,
    })
    expect(wallet).toBeDefined()
    rotate(manager)

    expect(await manager.wallets.migrateGuard(wallet!)).toBeUndefined()

    const requestId = await manager.wallets.requestConfigurationUpdate(wallet!, {}, Actions.SessionUpdate)
    const request = await manager.signatures.get(requestId)
    expect(Payload.isConfigUpdate(request.envelope.payload)).toBe(true)
    if (!Payload.isConfigUpdate(request.envelope.payload)) throw new Error('expected configuration update')

    const nextConfiguration = await (manager as any).shared.sequence.stateProvider.getConfiguration(
      request.envelope.payload.imageHash,
    )
    expect(nextConfiguration).toBeDefined()
    expect(manager.wallets.referencesLegacyGuard(nextConfiguration)).toBe(true)
  })

  it('Should open and sign in a second app with migration off after the first app moves the wallet', async () => {
    const mnemonic = Mnemonic.random(Mnemonic.english)
    const wallet = await signUpWithOldGuards(mnemonic)
    await fund(wallet)
    const legacyMnemonic = Mnemonic.random(Mnemonic.english)
    const legacyWallet = await manager!.wallets.signUp({ kind: 'mnemonic', mnemonic: legacyMnemonic, noGuard: false })
    rotate(manager!)
    await migrateAndSign(wallet)
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(newGuards.wallet)
    const [settlementId] = await pendingSettlement()
    await signAll(manager!, settlementId!)
    expect(await manager!.wallets.completeGuardSettlement(settlementId!)).toEqual([
      { chainId: 42161, opHash: expect.any(String) },
    ])

    const enabledApp = manager!
    const stateProvider = (enabledApp as any).shared.sequence.stateProvider
    await enabledApp.stop()
    const disabledApp = newManager({
      stateProvider,
      guardUrl: 'https://guard.test',
      guardAddresses: newGuards,
      legacyGuardAddresses: { wallet: [oldGuards.wallet], sessions: [oldGuards.sessions] },
      relayers: [testRelayer],
    })
    manager = disabledApp
    disabledApp.registerGuardUI(vi.fn())

    const open = async (app: Manager, address: Address.Address, walletMnemonic: string) => {
      const id = await app.wallets.login({ wallet: address })
      const unsubscribe = app.registerMnemonicUI(async (respond) => respond(walletMnemonic))
      const request = await app.signatures.get(id)
      const loginSigner = request.signers.find(
        (signer) => signer.handler?.kind === Kinds.LoginMnemonic && signer.status === 'actionable',
      )
      expect(loginSigner).toBeDefined()
      await (loginSigner as SignerActionable).handle()
      const ready = await app.signatures.get(id)
      const guard = ready.signers.find((signer) => signer.handler?.kind === Kinds.Guard && signer.status === 'ready')
      await (guard as SignerReady).handle()
      await app.wallets.completeLogin(id)
      unsubscribe()
      expect((await app.wallets.get(address))?.status).toBe('ready')
    }
    guardRequests.length = 0
    await open(disabledApp, wallet, mnemonic)
    expect(guardRequests).toEqual([newGuards.wallet])
    expect((await disabledApp.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(newGuards.wallet)
    await open(disabledApp, legacyWallet!, legacyMnemonic)
    expect(guardRequests).toEqual([newGuards.wallet, oldGuards.wallet])
    expect((await disabledApp.wallets.getConfiguration(legacyWallet!)).walletGuard?.address).toBe(oldGuards.wallet)
    expect(await disabledApp.wallets.prepareGuardSettlement(wallet)).toBeUndefined()
    expect(await disabledApp.wallets.migrateGuard(legacyWallet!)).toBeUndefined()
    expect(await pendingSettlement()).toEqual([])

    const newWallet = await disabledApp.wallets.signUp({
      kind: 'mnemonic',
      mnemonic: Mnemonic.random(Mnemonic.english),
      noGuard: false,
    })
    expect((await disabledApp.wallets.getConfiguration(newWallet!)).walletGuard?.address).toBe(newGuards.wallet)
  }, 30_000)

  it('Should migrate a wallet to the new guards, co-signed by the old guard', async () => {
    const wallet = await signUpWithOldGuards()
    rotate(manager!)

    // Before migrating, the wallet still shows its old guards
    const before = await manager!.wallets.getConfiguration(wallet)
    expect(before.walletGuard?.address).toBe(oldGuards.wallet)
    expect(before.walletGuard?.kind).toBe(Kinds.Guard)
    expect(await manager!.wallets.needsGuardMigration(wallet)).toBe(true)

    const requestId = await manager!.wallets.migrateGuard(wallet)
    expect(requestId).toBeDefined()
    await signAll(manager!, requestId!)

    // The update is validated against the current configuration, so the old guard signs it
    expect(guardRequests).toEqual([oldGuards.wallet])

    await manager!.wallets.completeConfigurationUpdate(requestId!)
    await expect(manager!.wallets.completeConfigurationUpdate(requestId!)).rejects.toThrow(
      'signature-request-not-pending',
    )

    const after = await manager!.wallets.getConfiguration(wallet)
    expect(after.walletGuard?.address).toBe(newGuards.wallet)
    const sessionsModule = (manager as any).shared.sequence.extensions.sessions
    expect(after.moduleGuards.get(sessionsModule)?.address).toBe(newGuards.sessions)

    // Only the guard addresses changed: the recovery multisig stays in the guard branch
    expect(Config.findSignerLeaf(after.raw.guardTopology!, oldGuards.wallet)).toBeUndefined()
    expect(Config.getSigners(after.raw.guardTopology!).signers.length).toBe(
      Config.getSigners(before.raw.guardTopology!).signers.length,
    )

    expect(await manager!.wallets.needsGuardMigration(wallet)).toBe(false)
  })

  it('Should keep an ordinary configuration update independent from Guard migration', async () => {
    const wallet = await signUpWithOldGuards()
    ;((manager as any).shared.sequence.networks as unknown[]).length = 0
    rotate(manager!)

    const requestId = await manager!.wallets.requestConfigurationUpdate(wallet, {}, Actions.SessionUpdate)
    await signAll(manager!, requestId)
    await manager!.wallets.completeConfigurationUpdate(requestId)

    expect(guardRequests).toEqual([oldGuards.wallet])
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(oldGuards.wallet)

    const migrationId = await manager!.wallets.migrateGuard(wallet)
    expect(migrationId).toBeDefined()
    await signAll(manager!, migrationId!)
    await manager!.wallets.completeConfigurationUpdate(migrationId!)
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(newGuards.wallet)
  })

  it('Should leave a signed migration pending while disabled and reject a cancelled migration', async () => {
    const wallet = await signUpWithOldGuards()
    ;((manager as any).shared.sequence.networks as unknown[]).length = 0
    rotate(manager!)

    const firstMigration = await manager!.wallets.migrateGuard(wallet)
    expect(firstMigration).toBeDefined()
    await signAll(manager!, firstMigration!)

    const sequence = (manager as any).shared.sequence
    sequence.enableGuardMigration = false
    await expect(manager!.wallets.completeConfigurationUpdate(firstMigration!)).rejects.toThrow(
      'guard-migration-disabled',
    )
    expect((await manager!.signatures.get(firstMigration!)).status).toBe('pending')
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(oldGuards.wallet)

    sequence.enableGuardMigration = true
    await manager!.signatures.cancel(firstMigration!)
    await expect(manager!.wallets.completeConfigurationUpdate(firstMigration!)).rejects.toThrow(
      'signature-request-not-pending',
    )
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(oldGuards.wallet)

    const replacementMigration = await manager!.wallets.migrateGuard(wallet)
    expect(replacementMigration).toBeDefined()
    await signAll(manager!, replacementMigration!)
    await manager!.wallets.completeConfigurationUpdate(replacementMigration!)
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(newGuards.wallet)
  })

  it('Should defer migration when an ordinary update is preparing or pending', async () => {
    const wallet = await signUpWithOldGuards()
    ;((manager as any).shared.sequence.networks as unknown[]).length = 0
    rotate(manager!)

    let signalEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve
    })
    let releasePreparation!: () => void
    const preparationGate = new Promise<void>((resolve) => {
      releasePreparation = resolve
    })
    const recovery = (manager as any).shared.modules.recovery
    const assertConfiguration = recovery.assertConfiguration.bind(recovery)
    let holdFirstPreparation = true
    vi.spyOn(recovery, 'assertConfiguration').mockImplementation(async (configuration: unknown) => {
      if (holdFirstPreparation) {
        holdFirstPreparation = false
        signalEntered()
        await preparationGate
      }
      return assertConfiguration(configuration)
    })

    const migration = manager!.wallets.migrateGuard(wallet)
    await entered
    const ordinary = manager!.wallets.requestConfigurationUpdate(wallet, {}, Actions.SessionUpdate)
    releasePreparation()

    await expect(migration).rejects.toThrow('guard-migration-deferred')
    const ordinaryId = await ordinary
    expect((await manager!.signatures.get(ordinaryId)).action).toBe(Actions.SessionUpdate)
    await signAll(manager!, ordinaryId)
    await manager!.wallets.completeConfigurationUpdate(ordinaryId)

    const nextMigrationId = await manager!.wallets.migrateGuard(wallet)
    expect(nextMigrationId).toBeDefined()
    await signAll(manager!, nextMigrationId!)
    await manager!.wallets.completeConfigurationUpdate(nextMigrationId!)
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(newGuards.wallet)
  })

  it('Should not move the guards when logging out', async () => {
    const wallet = await signUpWithOldGuards()
    rotate(manager!)

    // The device that signs a logout is leaving: the next update by a remaining device moves the wallet
    const requestId = await manager!.wallets.logout(wallet)
    await signAll(manager!, requestId)
    expect(guardRequests).toEqual([oldGuards.wallet])
    await manager!.wallets.completeConfigurationUpdate(requestId)

    const status = await new CoreWallet(wallet, {
      stateProvider: (manager as any).shared.sequence.stateProvider,
    }).getStatus()
    expect(Config.findSignerLeaf(status.configuration.topology, oldGuards.wallet)).toBeDefined()
    expect(Config.findSignerLeaf(status.configuration.topology, newGuards.wallet)).toBeUndefined()
    expect((await manager!.signatures.list()).filter((r) => r.action === 'guard-settlement').length).toBe(0)
  })

  async function migrateAndSign(wallet: Address.Address) {
    const migrationId = await manager!.wallets.migrateGuard(wallet)
    await signAll(manager!, migrationId!)
    await manager!.wallets.completeConfigurationUpdate(migrationId!)
  }

  async function pendingSettlement() {
    const pending = (await manager!.signatures.list()).filter(
      (r) => r.action === 'guard-settlement' && r.status === 'pending',
    )
    return pending.map((r) => r.id)
  }

  it('Should settle the migrated configuration on chains where the wallet is funded', async () => {
    const wallet = await signUpWithOldGuards()
    await fund(wallet)
    rotate(manager!)

    // Settling is refused while the wallet still has the old guard
    await expect(manager!.wallets.prepareGuardSettlement(wallet)).rejects.toThrow('guard-migration-pending')

    await migrateAndSign(wallet)
    guardRequests.length = 0

    // Completing the migration queues the settlement
    const [settlementId] = await pendingSettlement()
    expect(settlementId).toBeDefined()
    const request = await manager!.signatures.get(settlementId!)
    const before = await onChainImageHash(manager!, wallet)
    expect(request.envelope.chainId).toBe(0)
    expect(request.envelope.payload).toEqual({
      type: 'call',
      space: guardSettlementSpace(before.latest),
      nonce: 0n,
      calls: [
        expect.objectContaining({
          to: wallet,
          data: AbiFunction.encodeData(Constants.UPDATE_IMAGE_HASH, [before.latest]),
        }),
      ],
    })

    // The new guard co-signs it, and the relayer sends it
    await signAll(manager!, settlementId!)
    expect(guardRequests).toEqual([newGuards.wallet])
    const results = await manager!.wallets.completeGuardSettlement(settlementId!)
    expect(results).toEqual([{ chainId: 42161, opHash: expect.any(String) }])
    await expect(manager!.wallets.completeGuardSettlement(settlementId!)).rejects.toThrow(
      'signature-request-not-pending',
    )

    // The wallet is deployed with the new configuration on-chain, nothing is left to settle
    const after = await onChainImageHash(manager!, wallet)
    expect(after.deployed).toBe(true)
    expect(after.onChain).toBe(after.latest)
    expect(await manager!.wallets.prepareGuardSettlement(wallet)).toBeUndefined()
  }, 30_000)

  it('Should keep a signed settlement pending while disabled and reject a cancelled settlement', async () => {
    const wallet = await signUpWithOldGuards()
    await fund(wallet)
    rotate(manager!)
    await migrateAndSign(wallet)

    const [settlementId] = await pendingSettlement()
    expect(settlementId).toBeDefined()
    await signAll(manager!, settlementId!)

    const sequence = (manager as any).shared.sequence
    sequence.enableGuardMigration = false
    await expect(manager!.wallets.completeGuardSettlement(settlementId!)).rejects.toThrow('guard-migration-disabled')
    expect((await manager!.signatures.get(settlementId!)).status).toBe('pending')
    expect(relayed).toEqual([])

    sequence.enableGuardMigration = true
    await manager!.signatures.cancel(settlementId!)
    await expect(manager!.wallets.completeGuardSettlement(settlementId!)).rejects.toThrow(
      'signature-request-not-pending',
    )
    expect(relayed).toEqual([])
  }, 30_000)

  it('Should not settle where the wallet is neither deployed nor funded', async () => {
    const wallet = await signUpWithOldGuards()
    rotate(manager!)

    await migrateAndSign(wallet)

    expect(await pendingSettlement()).toEqual([])
    expect(await manager!.wallets.prepareGuardSettlement(wallet)).toBeUndefined()
  }, 30_000)

  it('Should request no signatures while the chain is unsponsored', async () => {
    const wallet = await signUpWithOldGuards()
    await fund(wallet)
    rotate(manager!)
    sponsorSettlement = false

    await migrateAndSign(wallet)

    expect(await pendingSettlement()).toEqual([])
    expect(await manager!.wallets.prepareGuardSettlement(wallet)).toBeUndefined()
    expect(guardRequests).toEqual([oldGuards.wallet])
    expect(relayed).toEqual([])

    sponsorSettlement = true
    const settlementId = await manager!.wallets.prepareGuardSettlement(wallet)
    expect(settlementId).toBeDefined()
    await signAll(manager!, settlementId!)
    sponsorSettlement = false
    expect(await manager!.wallets.completeGuardSettlement(settlementId!)).toEqual([])
    expect(relayed).toEqual([])
  }, 30_000)

  it('Should retry a failed settlement the next time the wallet opens', async () => {
    const wallet = await signUpWithOldGuards()
    await fund(wallet)
    rotate(manager!)
    await migrateAndSign(wallet)

    const [firstId] = await pendingSettlement()
    await signAll(manager!, firstId!)
    failNextRelay = true
    expect(await manager!.wallets.completeGuardSettlement(firstId!)).toEqual([
      { chainId: 42161, error: 'relayer unavailable' },
    ])

    // Nothing is stored: the next open finds the chain still behind and settles it
    const retryId = await manager!.wallets.prepareGuardSettlement(wallet)
    expect(retryId).toBeDefined()
    await signAll(manager!, retryId!)
    const retryResults = await manager!.wallets.completeGuardSettlement(retryId!)
    expect(retryResults).toEqual([{ chainId: 42161, opHash: expect.any(String) }])
    const after = await onChainImageHash(manager!, wallet)
    expect(after.onChain).toBe(after.latest)
  }, 30_000)

  it('Should settle two successive rotations, each in its own nonce space', async () => {
    const wallet = await signUpWithOldGuards()
    await fund(wallet)
    rotate(manager!)
    await migrateAndSign(wallet)

    const [firstId] = await pendingSettlement()
    const firstSpace = ((await manager!.signatures.get(firstId!)).envelope.payload as Payload.Calls).space
    await signAll(manager!, firstId!)
    await manager!.wallets.completeGuardSettlement(firstId!)

    // A second rotation: the first new guard becomes legacy too
    const sequence = (manager as any).shared.sequence
    sequence.guardAddresses = { ...newerGuards }
    sequence.legacyGuardAddresses = { wallet: [oldGuards.wallet, newGuards.wallet], sessions: [oldGuards.sessions] }
    await migrateAndSign(wallet)

    const [secondId] = await pendingSettlement()
    const secondSpace = ((await manager!.signatures.get(secondId!)).envelope.payload as Payload.Calls).space
    expect(secondSpace).not.toBe(firstSpace)
    await signAll(manager!, secondId!)
    expect(await manager!.wallets.completeGuardSettlement(secondId!)).toEqual([
      { chainId: 42161, opHash: expect.any(String) },
    ])

    const after = await onChainImageHash(manager!, wallet)
    expect(after.onChain).toBe(after.latest)
    expect((await manager!.wallets.getConfiguration(wallet)).walletGuard?.address).toBe(newerGuards.wallet)
  }, 30_000)

  it('Should not queue a settlement when the update did not move the wallet off an old guard', async () => {
    const wallet = await signUpWithOldGuards()
    await fund(wallet)

    const requestId = await manager!.wallets.requestConfigurationUpdate(wallet, {}, Actions.SessionUpdate)
    await signAll(manager!, requestId)
    await manager!.wallets.completeConfigurationUpdate(requestId)

    expect(await pendingSettlement()).toEqual([])
  }, 30_000)

  it('Should rotate only the wallet-role guard when only it is rotated out (sessions stays on its guard)', async () => {
    const wallet = await signUpWithOldGuards()
    const sequence = (manager as any).shared.sequence
    sequence.guardAddresses = { wallet: newGuards.wallet, sessions: oldGuards.sessions }
    sequence.legacyGuardAddresses = { wallet: [oldGuards.wallet] }

    const requestId = await manager!.wallets.migrateGuard(wallet)
    await signAll(manager!, requestId!)
    await manager!.wallets.completeConfigurationUpdate(requestId!)

    const after = await manager!.wallets.getConfiguration(wallet)
    expect(after.walletGuard?.address).toBe(newGuards.wallet)
    expect(after.moduleGuards.get(sequence.extensions.sessions)?.address).toBe(oldGuards.sessions)
    expect(await manager!.wallets.needsGuardMigration(wallet)).toBe(false)
  })
})
