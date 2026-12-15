import {
  Config,
  Constants,
  Context,
  Erc6492,
  Payload,
  Address as SequenceAddress,
  Signature as SequenceSignature,
} from '@0xsequence/wallet-primitives'
import { AbiFunction, Address, Bytes, Hex, Provider, TypedData } from 'ox'
import * as Envelope from './envelope.js'
import * as State from './state/index.js'
import { UserOperation } from 'ox/erc4337'

export type WalletOptions = {
  knownContexts: Context.KnownContext[]
  stateProvider: State.Provider
  guest: Address.Address
  unsafe?: boolean
}

export const DefaultWalletOptions: WalletOptions = {
  knownContexts: Context.KnownContexts,
  stateProvider: new State.Sequence.Provider(),
  guest: Constants.DefaultGuestAddress,
}

const FeeOptionsStubSignature: SequenceSignature.SignatureOfSignerLeaf = {
  type: 'eth_sign',
  r: 0x1fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn,
  s: 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,
  yParity: 0,
}

function stubFeeOptionsTopology(topology: Config.Topology): SequenceSignature.RawTopology {
  if (Array.isArray(topology)) {
    return [stubFeeOptionsTopology(topology[0]), stubFeeOptionsTopology(topology[1])]
  }

  if (Config.isSignerLeaf(topology)) {
    return {
      type: 'unrecovered-signer',
      weight: topology.weight,
      signature: FeeOptionsStubSignature,
    }
  }

  if (Config.isNestedLeaf(topology)) {
    return {
      type: 'nested',
      weight: topology.weight,
      threshold: topology.threshold,
      tree: stubFeeOptionsTopology(topology.tree),
    }
  }

  return topology
}

// Pending config updates are chained after the stubbed signature. On-chain, each one is
// verified against a config-update payload built from the imageHash recovered from the
// previous link, which the stub makes meaningless. Real signatures in the suffix would then
// be checked against the wrong digest: ECDSA just recovers a wrong address, but sapient
// signers (e.g. passkeys) and ERC-1271 signers revert and abort the whole simulation.
// So every signed leaf in the suffix is stubbed too, keeping its weight.
function stubFeeOptionsSignedTopology(topology: SequenceSignature.RawTopology): SequenceSignature.RawTopology {
  if (SequenceSignature.isRawNode(topology)) {
    return [stubFeeOptionsSignedTopology(topology[0]), stubFeeOptionsSignedTopology(topology[1])]
  }

  if (SequenceSignature.isRawSignerLeaf(topology)) {
    return {
      type: 'unrecovered-signer',
      weight: topology.weight,
      signature: FeeOptionsStubSignature,
    }
  }

  if (SequenceSignature.isRawNestedLeaf(topology)) {
    return {
      type: 'nested',
      weight: topology.weight,
      threshold: topology.threshold,
      tree: stubFeeOptionsSignedTopology(topology.tree),
    }
  }

  return topology
}

function buildFeeOptionsStubSignature(status: WalletStatusWithOnchain): Hex.Hex {
  return Bytes.toHex(
    SequenceSignature.encodeSignature({
      noChainId: status.chainId === 0,
      configuration: {
        ...status.configuration,
        topology: stubFeeOptionsTopology(status.configuration.topology),
      },
      suffix: status.pendingUpdates.map(({ signature }) => ({
        ...signature,
        configuration: {
          ...signature.configuration,
          topology: stubFeeOptionsSignedTopology(signature.configuration.topology),
        },
      })),
    }),
  )
}

export type WalletStatus = {
  address: Address.Address
  isDeployed: boolean
  implementation?: Address.Address
  configuration: Config.Config
  imageHash: Hex.Hex
  /** Pending updates in reverse chronological order (newest first) */
  pendingUpdates: Array<{ imageHash: Hex.Hex; signature: SequenceSignature.RawSignature }>
  chainId?: number
  counterFactual: {
    context: Context.KnownContext | Context.Context
    imageHash: Hex.Hex
  }
}

export type WalletStatusWithOnchain = WalletStatus & {
  onChainImageHash: Hex.Hex
  stage: 'stage1' | 'stage2'
  context: Context.KnownContext | Context.Context
}

export class Wallet {
  public readonly guest: Address.Address
  public readonly stateProvider: State.Provider
  public readonly knownContexts: Context.KnownContext[]

  constructor(
    readonly address: Address.Address,
    options?: Partial<WalletOptions>,
  ) {
    const combinedContexts = [...DefaultWalletOptions.knownContexts, ...(options?.knownContexts ?? [])]
    const combinedOptions = { ...DefaultWalletOptions, ...options, knownContexts: combinedContexts }
    this.guest = combinedOptions.guest
    this.stateProvider = combinedOptions.stateProvider
    this.knownContexts = combinedOptions.knownContexts
  }

  /**
   * Creates a new counter-factual wallet using the provided configuration.
   * Saves the wallet in the state provider, so you can get its imageHash from its address,
   * and its configuration from its imageHash.
   *
   * @param configuration - The wallet configuration to use.
   * @param options - Optional wallet options.
   * @returns A Promise that resolves to the new Wallet instance.
   */
  static async fromConfiguration(
    configuration: Config.Config,
    options?: Partial<WalletOptions> & { context?: Context.Context },
  ): Promise<Wallet> {
    const context = options?.context ?? Context.Dev2
    const merged = { ...DefaultWalletOptions, ...options }

    if (!merged.unsafe) {
      Config.evaluateConfigurationSafety(configuration)
    }

    await merged.stateProvider.saveWallet(configuration, context)
    return new Wallet(SequenceAddress.from(configuration, context), merged)
  }

  async isDeployed(provider: Provider.Provider): Promise<boolean> {
    return (await provider.request({ method: 'eth_getCode', params: [this.address, 'pending'] })) !== '0x'
  }

  async buildDeployTransaction(): Promise<{ to: Address.Address; data: Hex.Hex }> {
    const deployInformation = await this.stateProvider.getDeploy(this.address)
    if (!deployInformation) {
      throw new Error(`cannot find deploy information for ${this.address}`)
    }
    return Erc6492.deploy(deployInformation.imageHash, deployInformation.context)
  }

  /**
   * Prepares an envelope for updating the wallet's configuration.
   *
   * This function creates the necessary envelope that must be signed in order to update
   * the configuration of a wallet. If the `unsafe` option is set to true, no sanity checks
   * will be performed on the provided configuration. Otherwise, the configuration will be
   * validated for safety (e.g., weights, thresholds).
   *
   * Note: This function does not directly update the wallet's configuration. The returned
   * envelope must be signed and then submitted using the `submitUpdate` method to apply
   * the configuration change.
   *
   * @param configuration - The new wallet configuration to be proposed.
   * @param options - Options for preparing the update. If `unsafe` is true, skips safety checks.
   * @returns A promise that resolves to an unsigned envelope for the configuration update.
   */
  async prepareUpdate(
    configuration: Config.Config,
    options?: { unsafe?: boolean },
  ): Promise<Envelope.Envelope<Payload.ConfigUpdate>> {
    if (!options?.unsafe) {
      Config.evaluateConfigurationSafety(configuration)
    }

    const imageHash = Config.hashConfiguration(configuration)
    const blankEnvelope = (
      await Promise.all([this.prepareBlankEnvelope(0), this.stateProvider.saveConfiguration(configuration)])
    )[0]

    return {
      ...blankEnvelope,
      payload: Payload.fromConfigUpdate(Bytes.toHex(imageHash)),
    }
  }

  async submitUpdate(
    envelope: Envelope.Signed<Payload.ConfigUpdate>,
    options?: { noValidateSave?: boolean; expectedConfigurationHash?: Hex.Hex },
  ): Promise<void> {
    const [status, newConfig] = await Promise.all([
      this.getStatus(),
      this.stateProvider.getConfiguration(envelope.payload.imageHash),
    ])

    if (options?.expectedConfigurationHash) {
      const currentConfigurationHash = Hex.from(Config.hashConfiguration(status.configuration))
      if (currentConfigurationHash !== options.expectedConfigurationHash) {
        if (Hex.from(status.imageHash) === Hex.from(envelope.payload.imageHash)) {
          return
        }
        throw new Error('configuration-update-stale')
      }
    }

    if (!newConfig) {
      throw new Error(`cannot find configuration details for ${envelope.payload.imageHash}`)
    }

    // Verify the new configuration is valid
    const updatedEnvelope = { ...envelope, configuration: status.configuration }
    const { weight, threshold } = Envelope.weightOf(updatedEnvelope)
    if (weight < threshold) {
      throw new Error('insufficient weight in envelope')
    }

    const signature = Envelope.encodeSignature(updatedEnvelope)
    await this.stateProvider.saveUpdate(this.address, newConfig, signature)

    if (!options?.noValidateSave) {
      const status = await this.getStatus()
      if (Hex.from(Config.hashConfiguration(status.configuration)) !== envelope.payload.imageHash) {
        throw new Error('configuration not saved')
      }
    }
  }

  async getStatus<T extends Provider.Provider | undefined = undefined>(
    provider?: T,
  ): Promise<T extends Provider.Provider ? WalletStatusWithOnchain : WalletStatus> {
    let isDeployed = false
    let implementation: Address.Address | undefined
    let chainId: number | undefined
    let imageHash: Hex.Hex
    let updates: Array<{ imageHash: Hex.Hex; signature: SequenceSignature.RawSignature }> = []
    let onChainImageHash: Hex.Hex | undefined
    let stage: 'stage1' | 'stage2' | undefined

    const deployInformation = await this.stateProvider.getDeploy(this.address)
    if (!deployInformation) {
      throw new Error(`cannot find deploy information for ${this.address}`)
    }

    // Try to use a context from the known contexts, so we populate
    // the capabilities of the context
    const counterFactualContext =
      this.knownContexts.find(
        (kc) =>
          Address.isEqual(deployInformation.context.factory, kc.factory) &&
          Address.isEqual(deployInformation.context.stage1, kc.stage1),
      ) ?? deployInformation.context

    let context: Context.KnownContext | Context.Context | undefined

    if (provider) {
      // Get chain ID, deployment status, and implementation
      const requests = await Promise.all([
        provider.request({ method: 'eth_chainId' }),
        this.isDeployed(provider),
        provider
          .request({
            method: 'eth_call',
            params: [{ to: this.address, data: AbiFunction.encodeData(Constants.GET_IMPLEMENTATION) }, 'latest'],
          })
          .then((res) => {
            const address = `0x${res.slice(-40)}`
            Address.assert(address, { strict: false })
            return address
          })
          .catch(() => undefined),
      ])

      chainId = Number(requests[0])
      isDeployed = requests[1]
      implementation = requests[2]

      // Try to find the context from the known contexts (or use the counterfactual context)
      context = implementation
        ? [...this.knownContexts, counterFactualContext].find(
            (kc) => Address.isEqual(implementation!, kc.stage1) || Address.isEqual(implementation!, kc.stage2),
          )
        : counterFactualContext

      if (!context) {
        throw new Error(`cannot find context for ${this.address}`)
      }

      // Determine stage based on implementation address
      stage = implementation && Address.isEqual(implementation, context.stage2) ? 'stage2' : 'stage1'

      // Get image hash and updates
      if (isDeployed && stage === 'stage2') {
        // For deployed stage2 wallets, get the image hash from the contract
        onChainImageHash = await provider.request({
          method: 'eth_call',
          params: [{ to: this.address, data: AbiFunction.encodeData(Constants.IMAGE_HASH) }, 'latest'],
        })
      } else {
        // For non-deployed or stage1 wallets, get the deploy hash
        const deployInformation = await this.stateProvider.getDeploy(this.address)
        if (!deployInformation) {
          throw new Error(`cannot find deploy information for ${this.address}`)
        }
        onChainImageHash = deployInformation.imageHash
      }

      // Get configuration updates
      updates = await this.stateProvider.getConfigurationUpdates(this.address, onChainImageHash)
      imageHash = updates[updates.length - 1]?.imageHash ?? onChainImageHash
    } else {
      // Without a provider, we can only get information from the state provider
      updates = await this.stateProvider.getConfigurationUpdates(this.address, deployInformation.imageHash)
      imageHash = updates[updates.length - 1]?.imageHash ?? deployInformation.imageHash
    }

    // Get the current configuration
    const configuration = await this.stateProvider.getConfiguration(imageHash)
    if (!configuration) {
      throw new Error(`cannot find configuration details for ${this.address}`)
    }

    if (provider) {
      return {
        address: this.address,
        isDeployed,
        implementation,
        stage,
        configuration,
        imageHash,
        pendingUpdates: [...updates].reverse(),
        chainId,
        onChainImageHash: onChainImageHash!,
        context,
      } as T extends Provider.Provider ? WalletStatusWithOnchain : WalletStatus
    } else {
      return {
        address: this.address,
        isDeployed,
        implementation,
        configuration,
        imageHash,
        pendingUpdates: [...updates].reverse(),
        chainId,
        counterFactual: {
          context: counterFactualContext,
          imageHash: deployInformation.imageHash,
        },
      } as T extends Provider.Provider ? WalletStatusWithOnchain : WalletStatus
    }
  }

  async getNonce(provider: Provider.Provider, space: bigint): Promise<bigint> {
    const result = await provider.request({
      method: 'eth_call',
      params: [{ to: this.address, data: AbiFunction.encodeData(Constants.READ_NONCE, [space]) }, 'latest'],
    })

    if (result === '0x' || result.length === 0) {
      return 0n
    }

    return BigInt(result)
  }

  async get4337Nonce(provider: Provider.Provider, entrypoint: Address.Address, space: bigint): Promise<bigint> {
    const result = await provider.request({
      method: 'eth_call',
      params: [
        { to: entrypoint, data: AbiFunction.encodeData(Constants.READ_NONCE_4337, [this.address, space]) },
        'latest',
      ],
    })

    if (result === '0x' || result.length === 0) {
      return 0n
    }

    // Mask lower 64 bits
    return BigInt(result) & 0xffffffffffffffffn
  }

  async get4337Entrypoint(provider: Provider.Provider): Promise<Address.Address | undefined> {
    const status = await this.getStatus(provider)
    return status.context.capabilities?.erc4337?.entrypoint
  }

  async prepare4337Transaction(
    provider: Provider.Provider,
    calls: Payload.Call[],
    options: {
      space?: bigint
      noConfigUpdate?: boolean
      unsafe?: boolean
    },
  ): Promise<Envelope.Envelope<Payload.Calls4337_07>> {
    const space = options.space ?? 0n

    // If safe mode is set, then we check that the transaction
    // is not "dangerous", aka it does not have any delegate calls
    // or calls to the wallet contract itself
    if (!options?.unsafe) {
      for (const call of calls) {
        if (call.delegateCall) {
          throw new Error('delegate calls are not allowed in safe mode')
        }
        if (Address.isEqual(call.to, this.address) && call.data !== '0x') {
          throw new Error('calls to the wallet contract itself are not allowed in safe mode')
        }
      }
    }

    const [chainId, status] = await Promise.all([provider.request({ method: 'eth_chainId' }), this.getStatus(provider)])

    // If entrypoint is address(0) then 4337 is not enabled in this wallet
    if (!status.context.capabilities?.erc4337?.entrypoint) {
      throw new Error('4337 is not enabled in this wallet')
    }

    const noncePromise = this.get4337Nonce(provider, status.context.capabilities.erc4337.entrypoint, space)

    // If the wallet is not deployed, then we need to include the initCode on
    // the 4337 transaction
    let factory: Address.Address | undefined
    let factoryData: Hex.Hex | undefined

    if (!status.isDeployed) {
      const deploy = await this.buildDeployTransaction()
      factory = deploy.to
      factoryData = deploy.data
    }

    // If the latest configuration does not match the onchain configuration
    // then we bundle the update into the transaction envelope
    if (!options?.noConfigUpdate) {
      const status = await this.getStatus(provider)
      if (status.imageHash !== status.onChainImageHash) {
        calls.push({
          to: this.address,
          value: 0n,
          data: AbiFunction.encodeData(Constants.UPDATE_IMAGE_HASH, [status.imageHash]),
          gasLimit: 0n,
          delegateCall: false,
          onlyFallback: false,
          behaviorOnError: 'revert',
        })
      }
    }

    return {
      payload: {
        type: 'call_4337_07',
        nonce: await noncePromise,
        space,
        calls,
        entrypoint: status.context.capabilities?.erc4337?.entrypoint,
        callGasLimit: 0n,
        maxFeePerGas: 0n,
        maxPriorityFeePerGas: 0n,
        paymaster: undefined,
        paymasterData: '0x',
        preVerificationGas: 0n,
        verificationGasLimit: 0n,
        factory,
        factoryData,
      },
      ...(await this.prepareBlankEnvelope(Number(chainId), provider)),
    }
  }

  async build4337Transaction(
    provider: Provider.Provider,
    envelope: Envelope.Signed<Payload.Calls4337_07>,
  ): Promise<{ operation: UserOperation.RpcV07; entrypoint: Address.Address }> {
    const status = await this.getStatus(provider)

    const updatedEnvelope = { ...envelope, configuration: status.configuration }
    const { weight, threshold } = Envelope.weightOf(updatedEnvelope)
    if (weight < threshold) {
      throw new Error('insufficient weight in envelope')
    }

    const signature = Envelope.encodeSignature(updatedEnvelope)
    const operation = Payload.to4337UserOperation(
      envelope.payload,
      this.address,
      Bytes.toHex(
        SequenceSignature.encodeSignature({
          ...signature,
          suffix: status.pendingUpdates.map(({ signature }) => signature),
        }),
      ),
    )

    return {
      operation: UserOperation.toRpc(operation),
      entrypoint: envelope.payload.entrypoint,
    }
  }

  async prepareTransaction(
    provider: Provider.Provider,
    calls: Payload.Call[],
    options?: {
      space?: bigint
      noConfigUpdate?: boolean
      unsafe?: boolean
    },
  ): Promise<Envelope.Envelope<Payload.Calls>> {
    const space = options?.space ?? 0n

    // If safe mode is set, then we check that the transaction
    // is not "dangerous", aka it does not have any delegate calls
    // or calls to the wallet contract itself
    if (!options?.unsafe) {
      for (const call of calls) {
        if (call.delegateCall) {
          throw new Error('delegate calls are not allowed in safe mode')
        }
        if (Address.isEqual(call.to, this.address) && call.data !== '0x') {
          throw new Error('calls to the wallet contract itself are not allowed in safe mode')
        }
      }
    }

    const [chainId, nonce] = await Promise.all([
      provider.request({ method: 'eth_chainId' }),
      this.getNonce(provider, space),
    ])

    // If the latest configuration does not match the onchain configuration
    // then we bundle the update into the transaction envelope
    if (!options?.noConfigUpdate) {
      const status = await this.getStatus(provider)
      if (status.imageHash !== status.onChainImageHash) {
        calls.push({
          to: this.address,
          value: 0n,
          data: AbiFunction.encodeData(Constants.UPDATE_IMAGE_HASH, [status.imageHash]),
          gasLimit: 0n,
          delegateCall: false,
          onlyFallback: false,
          behaviorOnError: 'revert',
        })
      }
    }

    return {
      payload: {
        type: 'call',
        space,
        nonce,
        calls,
      },
      ...(await this.prepareBlankEnvelope(Number(chainId), provider)),
    }
  }

  async buildFeeOptionsTransaction(
    provider: Provider.Provider,
    payload: Payload.Calls,
  ): Promise<{ to: Address.Address; data: Hex.Hex }> {
    const status = await this.getStatus(provider)
    const signature = buildFeeOptionsStubSignature(status)

    const executeData = AbiFunction.encodeData(Constants.EXECUTE, [Bytes.toHex(Payload.encode(payload)), signature])

    if (status.isDeployed) {
      return {
        to: this.address,
        data: executeData,
      }
    }

    const deploy = await this.buildDeployTransaction()

    return {
      to: this.guest,
      data: Bytes.toHex(
        Payload.encode({
          type: 'call',
          space: 0n,
          nonce: 0n,
          calls: [
            {
              to: deploy.to,
              value: 0n,
              data: deploy.data,
              gasLimit: 0n,
              delegateCall: false,
              onlyFallback: false,
              behaviorOnError: 'revert',
            },
            {
              to: this.address,
              value: 0n,
              data: executeData,
              gasLimit: 0n,
              delegateCall: false,
              onlyFallback: false,
              behaviorOnError: 'revert',
            },
          ],
        }),
      ),
    }
  }

  async buildTransaction(provider: Provider.Provider, envelope: Envelope.Signed<Payload.Calls>) {
    const status = await this.getStatus(provider)

    const updatedEnvelope = { ...envelope, configuration: status.configuration }
    const { weight, threshold } = Envelope.weightOf(updatedEnvelope)
    if (weight < threshold) {
      throw new Error('insufficient weight in envelope')
    }

    const signature = Envelope.encodeSignature(updatedEnvelope)

    if (status.isDeployed) {
      return {
        to: this.address,
        data: AbiFunction.encodeData(Constants.EXECUTE, [
          Bytes.toHex(Payload.encode(envelope.payload)),
          Bytes.toHex(
            SequenceSignature.encodeSignature({
              ...signature,
              suffix: status.pendingUpdates.map(({ signature }) => signature),
            }),
          ),
        ]),
      }
    } else {
      const deploy = await this.buildDeployTransaction()

      return {
        to: this.guest,
        data: Bytes.toHex(
          Payload.encode({
            type: 'call',
            space: 0n,
            nonce: 0n,
            calls: [
              {
                to: deploy.to,
                value: 0n,
                data: deploy.data,
                gasLimit: 0n,
                delegateCall: false,
                onlyFallback: false,
                behaviorOnError: 'revert',
              },
              {
                to: this.address,
                value: 0n,
                data: AbiFunction.encodeData(Constants.EXECUTE, [
                  Bytes.toHex(Payload.encode(envelope.payload)),
                  Bytes.toHex(
                    SequenceSignature.encodeSignature({
                      ...signature,
                      suffix: status.pendingUpdates.map(({ signature }) => signature),
                    }),
                  ),
                ]),
                gasLimit: 0n,
                delegateCall: false,
                onlyFallback: false,
                behaviorOnError: 'revert',
              },
            ],
          }),
        ),
      }
    }
  }

  async prepareMessageSignature(
    message: string | Hex.Hex | Payload.TypedDataToSign,
    chainId: number,
  ): Promise<Envelope.Envelope<Payload.Message>> {
    let encodedMessage: Hex.Hex
    if (typeof message !== 'string') {
      encodedMessage = TypedData.encode(message)
    } else {
      const hexMessage = Hex.validate(message) ? message : Hex.fromString(message)
      const messageSize = Hex.size(hexMessage)
      encodedMessage = Hex.concat(Hex.fromString(`${`\x19Ethereum Signed Message:\n${messageSize}`}`), hexMessage)
    }
    return {
      ...(await this.prepareBlankEnvelope(chainId)),
      payload: Payload.fromMessage(encodedMessage),
    }
  }

  async buildMessageSignature(
    envelope: Envelope.Signed<Payload.Message>,
    provider?: Provider.Provider,
  ): Promise<Bytes.Bytes> {
    const status = await this.getStatus(provider)
    const signature = Envelope.encodeSignature(envelope)
    if (!status.isDeployed) {
      const deployTransaction = await this.buildDeployTransaction()
      signature.erc6492 = { to: deployTransaction.to, data: Bytes.fromHex(deployTransaction.data) }
    }
    const encoded = SequenceSignature.encodeSignature({
      ...signature,
      suffix: status.pendingUpdates.map(({ signature }) => signature),
    })
    return encoded
  }

  private async prepareBlankEnvelope(chainId: number, provider?: Provider.Provider) {
    const status = await this.getStatus(provider)

    return {
      wallet: this.address,
      chainId: chainId,
      configuration: status.configuration,
    }
  }
}
