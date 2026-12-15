import { Envelope } from '@0xsequence/wallet-core'
import { Config, Payload } from '@0xsequence/wallet-primitives'
import { Address, Hex } from 'ox'
import { v7 as uuidv7 } from 'uuid'
import { Shared } from './manager.js'
import { Actions } from './types/signature-request.js'
import {
  Action,
  ActionToPayload,
  BaseSignatureRequest,
  SignatureRequest,
  SignerBase,
  SignerSigned,
  SignerUnavailable,
} from './types/signature-request.js'

export interface SignaturesInterface {
  /**
   * Retrieves the detailed state of a specific signature request.
   *
   * This method returns a "fully hydrated" `SignatureRequest` object. It contains not only the
   * static data about the request (like the wallet, action, and payload) but also a dynamic,
   * up-to-the-moment list of all required signers and their current statuses (`ready`, `actionable`,
   * `signed`, `unavailable`). This is the primary method to use when you need to display an
   * interactive signing prompt to the user.
   *
   * @param requestId The unique identifier of the signature request to retrieve.
   * @returns A promise that resolves to the detailed `SignatureRequest` object.
   * @throws An error if the request is not found or if it has expired and been pruned from the database.
   * @see {SignatureRequest} for the detailed structure of the returned object.
   */
  get(requestId: string): Promise<SignatureRequest>

  /**
   * Returns a list of all signature requests across all wallets managed by this instance.
   *
   * This method is useful for displaying an overview of all pending and historical actions.
   * The returned objects are the `SignatureRequest` type but may not be as "live" as the object from `get()`.
   * For displaying an interactive UI for a specific request, it's recommended to use `get(requestId)`
   * or subscribe via `onSignatureRequestUpdate` to get the most detailed and real-time state.
   *
   * @returns A promise that resolves to an array of `BaseSignatureRequest` objects.
   */
  list(): Promise<BaseSignatureRequest[]>

  /**
   * Cancel a specific signature request.
   *
   * @param requestId The ID of the request to cancel
   */
  cancel(requestId: string): Promise<void>

  /**
   * Subscribes to real-time updates for a single, specific signature request.
   *
   * The provided callback is invoked whenever the state of the request changes. This is a powerful
   * feature for building reactive UIs, as the callback fires not only when the request's database
   * entry is updated (e.g., a signature is added) but also when the availability of its required
   * signers changes (e.g., an auth session expires).
   *
   * @param requestId The ID of the signature request to monitor.
   * @param cb The callback function to execute with the updated `SignatureRequest` object.
   * @param onError (Optional) A callback to handle errors that may occur during the update,
   *   such as the request being deleted or expiring.
   * @param trigger (Optional) If `true`, the callback will be immediately invoked with the current
   *   state of the request upon registration.
   * @returns A function that, when called, will unsubscribe the listener and stop updates.
   */
  onSignatureRequestUpdate(
    requestId: string,
    cb: (request: SignatureRequest) => void,
    onError?: (error: Error) => void,
    trigger?: boolean,
  ): () => void

  /**
   * Subscribes to updates on the list of all signature requests.
   *
   * The callback is fired whenever a signature request is created, updated (e.g., its status
   * changes to 'completed' or 'cancelled'), or removed. This is ideal for keeping a list
   * view of all signature requests synchronized.
   *
   * The callback receives an array of `BaseSignatureRequest` objects, which contain the core,
   * static data for each request.
   *
   * @param cb The callback function to execute with the updated list of `BaseSignatureRequest` objects.
   * @param trigger (Optional) If `true`, the callback will be immediately invoked with the current
   *   list of requests upon registration.
   * @returns A function that, when called, will unsubscribe the listener.
   */
  onSignatureRequestsUpdate(cb: (requests: BaseSignatureRequest[]) => void, trigger?: boolean): () => void

  /**
   * Listen for a specific terminal status on a signature request.
   *
   * This provides a targeted way to handle request completion or cancellation and automatically
   * disposes the listener when any terminal state is reached.
   *
   * @param status The terminal status to listen for ('completed' or 'cancelled').
   * @param requestId The ID of the signature request to monitor.
   * @param callback Function to execute when the status is reached.
   * @returns A function that, when called, will unsubscribe the listener.
   *
   * The listener automatically disposes after any terminal state is reached,
   * ensuring no memory leaks from one-time status listeners.
   *
   * @example
   * ```typescript
   * // Listen for completion (auto-disposes when resolved)
   * signatures.onSignatureRequestStatus('completed', requestId, (request) => {
   *   console.log('Request completed!', request)
   * })
   *
   * // Listen for cancellation (auto-disposes when resolved)
   * signatures.onSignatureRequestStatus('cancelled', requestId, (request) => {
   *   console.log('Request cancelled')
   * })
   * ```
   */
  onSignatureRequestStatus(
    status: 'completed' | 'cancelled',
    requestId: string,
    callback: (request: SignatureRequest) => void,
  ): () => void

  /**
   * Convenience: listen for completion of a specific request.
   * Disposes automatically when the request resolves (completed or cancelled).
   */
  onComplete(requestId: string, callback: (request: SignatureRequest) => void): () => void

  /**
   * Convenience: listen for cancellation of a specific request.
   * Disposes automatically when the request resolves (completed or cancelled).
   */
  onCancel(requestId: string, callback: (request: SignatureRequest) => void): () => void
}

export class Signatures implements SignaturesInterface {
  private readonly configUpdateLocks = new Map<string, Promise<void>>()

  constructor(private readonly shared: Shared) {}

  private async withConfigUpdateLock<T>(wallet: Address.Address, operation: () => Promise<T>): Promise<T> {
    const key = wallet.toLowerCase()
    const previous = this.configUpdateLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.configUpdateLocks.set(key, current)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.configUpdateLocks.get(key) === current) {
        this.configUpdateLocks.delete(key)
      }
    }
  }

  initialize() {
    this.shared.modules.cron.registerJob('prune-signatures', 10 * 60 * 1000, async () => {
      const prunedSignatures = await this.prune()
      if (prunedSignatures > 0) {
        this.shared.modules.logger.log(`Pruned ${prunedSignatures} signatures`)
      }
    })
    this.shared.modules.logger.log('Signatures module initialized and job registered.')
  }

  private async getBase(requestId: string): Promise<BaseSignatureRequest> {
    const request = await this.shared.databases.signatures.get(requestId)
    if (!request) {
      throw new Error(`Request not found for ${requestId}`)
    }
    return request
  }

  async list(): Promise<BaseSignatureRequest[]> {
    return this.shared.databases.signatures.list()
  }

  async get(requestId: string): Promise<SignatureRequest> {
    const request = await this.getBase(requestId)

    if (request.status !== 'pending' && request.scheduledPruning < Date.now()) {
      await this.shared.databases.signatures.del(requestId)
      throw new Error(`Request not found for ${requestId}`)
    }

    const signers = Config.getSigners(request.envelope.configuration.topology)
    const signersAndKinds = await Promise.all([
      ...signers.signers.map(async (signer) => {
        const kind = await this.shared.modules.signers.kindOf(request.wallet, signer)
        return {
          address: signer,
          imageHash: undefined,
          kind,
        }
      }),
      ...signers.sapientSigners.map(async (signer) => {
        const kind = await this.shared.modules.signers.kindOf(
          request.wallet,
          signer.address,
          Hex.from(signer.imageHash),
        )
        return {
          address: signer.address,
          imageHash: signer.imageHash,
          kind,
        }
      }),
    ])

    const statuses = await Promise.all(
      signersAndKinds.map(async (sak) => {
        const base: SignerBase = {
          address: sak.address,
          imageHash: sak.imageHash,
        }

        // We may have a signature for this signer already
        const signed = request.envelope.signatures.some((sig) => {
          if (Envelope.isSapientSignature(sig)) {
            return Address.isEqual(sig.signature.address, sak.address) && sig.imageHash === sak.imageHash
          }
          return Address.isEqual(sig.address, sak.address)
        })

        if (!sak.kind) {
          const status: SignerUnavailable = {
            ...base,
            handler: undefined,
            reason: 'unknown-signer-kind',
            status: 'unavailable',
          }
          return status
        }

        const handler = this.shared.handlers.get(sak.kind)
        if (signed) {
          const status: SignerSigned = {
            ...base,
            handler,
            status: 'signed',
          }
          return status
        }

        if (!handler) {
          const status: SignerUnavailable = {
            ...base,
            handler: undefined,
            reason: 'no-handler',
            status: 'unavailable',
          }
          return status
        }

        return handler.status(sak.address, sak.imageHash, request)
      }),
    )

    const signatureRequest: SignatureRequest = {
      ...request,
      ...Envelope.weightOf(request.envelope),
      signers: statuses,
    }
    return signatureRequest
  }

  onSignatureRequestUpdate(
    requestId: string,
    cb: (requests: SignatureRequest) => void,
    onError?: (error: Error) => void,
    trigger?: boolean,
  ) {
    const undoDbListener = this.shared.databases.signatures.addListener(() => {
      this.get(requestId)
        .then((request) => cb(request))
        .catch((error) => onError?.(error))
    })

    const undoHandlerListeners = Array.from(this.shared.handlers.values()).map((handler) =>
      handler.onStatusChange(() => {
        this.get(requestId)
          .then((request) => cb(request))
          .catch((error) => onError?.(error))
      }),
    )

    if (trigger) {
      this.get(requestId)
        .then((request) => cb(request))
        .catch((error) => onError?.(error))
    }

    return () => {
      undoDbListener()
      undoHandlerListeners.forEach((undoFn) => undoFn())
    }
  }

  onSignatureRequestsUpdate(cb: (requests: BaseSignatureRequest[]) => void, trigger?: boolean) {
    const undo = this.shared.databases.signatures.addListener(() => {
      this.list().then((l) => cb(l))
    })

    if (trigger) {
      this.list().then((l) => cb(l))
    }

    return undo
  }

  onSignatureRequestStatus(
    status: 'completed' | 'cancelled',
    requestId: string,
    callback: (request: SignatureRequest) => void,
  ): () => void {
    let disposed = false

    const unsubscribe = this.onSignatureRequestUpdate(
      requestId,
      (request) => {
        if (disposed) return

        const currentStatus = request.status

        // Check if we've reached a terminal state
        if (currentStatus === 'completed' || currentStatus === 'cancelled') {
          // Fire callback if this is the status we're listening for
          if (currentStatus === status) {
            callback(request)
          }

          // Always dispose after any terminal state is reached
          disposed = true
          setTimeout(() => unsubscribe(), 0) // Dispose after callback completes
        }
      },
      undefined, // No error callback needed
      false, // Don't trigger immediately
    )

    return () => {
      disposed = true
      unsubscribe()
    }
  }

  onComplete(requestId: string, callback: (request: SignatureRequest) => void): () => void {
    return this.onSignatureRequestStatus('completed', requestId, callback)
  }

  onCancel(requestId: string, callback: (request: SignatureRequest) => void): () => void {
    return this.onSignatureRequestStatus('cancelled', requestId, callback)
  }

  async complete(requestId: string) {
    const request = await this.getBase(requestId)

    if (request?.envelope.payload.type === 'config-update') {
      // Clear pending config updates for the same wallet with a checkpoint equal or lower than the completed update
      // An ordinary update can arrive while a Guard migration is being submitted by another manager. Keep that
      // request pending; Wallets rejects its stale base so the caller can refresh and request signatures again.
      const pendingRequests = await this.shared.databases.signatures.list()
      const pendingConfigUpdatesToClear = pendingRequests.filter(
        (sig) =>
          Address.isEqual(sig.wallet, request.wallet) &&
          sig.envelope.payload.type === 'config-update' &&
          sig.status === 'pending' &&
          (request.action !== Actions.MigrateGuard || sig.action === Actions.MigrateGuard) &&
          sig.envelope.configuration.checkpoint <= request.envelope.configuration.checkpoint &&
          sig.id !== requestId,
      )
      await Promise.all(pendingConfigUpdatesToClear.map((sig) => this.shared.modules.signatures.cancel(sig.id)))
    }

    await this.shared.databases.signatures.set({
      ...request,
      status: 'completed',
      scheduledPruning: Date.now() + this.shared.databases.pruningInterval,
    })
  }

  async request<A extends Action>(
    envelope: Envelope.Envelope<ActionToPayload[A]>,
    action: A,
    options: {
      origin?: string
    } = {},
  ): Promise<string> {
    const createRequest = async () => {
      // If the action is a config update, we need to remove all signature requests
      // for the same wallet that also involve configuration updates
      // as it may cause race conditions
      // TODO: Eventually we should define a "delta configuration" signature request
      if (Payload.isConfigUpdate(envelope.payload)) {
        const pendingRequests = await this.shared.databases.signatures.list()
        const pendingConfigUpdatesToClear = pendingRequests.filter(
          (sig) =>
            sig.status === 'pending' &&
            Address.isEqual(sig.wallet, envelope.wallet) &&
            Payload.isConfigUpdate(sig.envelope.payload),
        )

        if (action === Actions.MigrateGuard) {
          if (pendingConfigUpdatesToClear.some((sig) => sig.action !== Actions.MigrateGuard)) {
            throw new Error('guard-migration-deferred')
          }

          const existingMigration = pendingConfigUpdatesToClear.find(
            (sig) =>
              sig.action === Actions.MigrateGuard &&
              Payload.isConfigUpdate(sig.envelope.payload) &&
              Payload.isConfigUpdate(envelope.payload) &&
              sig.envelope.payload.imageHash === envelope.payload.imageHash,
          )
          if (existingMigration) {
            return existingMigration.id
          }
        }

        const conflictingRequests =
          action === Actions.MigrateGuard
            ? pendingConfigUpdatesToClear.filter((sig) => sig.action === Actions.MigrateGuard)
            : pendingConfigUpdatesToClear
        const cancellationResults = await Promise.allSettled(
          conflictingRequests.map((sig) => this.shared.modules.signatures.cancel(sig.id)),
        )
        cancellationResults.forEach((result, index) => {
          if (result.status === 'rejected') {
            const failedSigId = conflictingRequests[index]?.id
            console.error(
              `Failed to cancel conflicting signature request ${failedSigId || 'unknown ID'} during logout preparation:`,
              result.reason,
            )
          }
        })
      }

      const id = uuidv7()

      await this.shared.databases.signatures.set({
        id,
        wallet: envelope.wallet,
        envelope: Envelope.toSigned(envelope),
        origin: options.origin ?? 'unknown',
        action,
        createdAt: new Date().toISOString(),
        status: 'pending',
      })

      return id
    }

    if (Payload.isConfigUpdate(envelope.payload)) {
      return this.withConfigUpdateLock(envelope.wallet, createRequest)
    }
    return createRequest()
  }

  async addSignature(requestId: string, signature: Envelope.SapientSignature | Envelope.Signature) {
    const request = await this.getBase(requestId)

    Envelope.addSignature(request.envelope, signature)

    await this.shared.databases.signatures.set(request)
  }

  async cancel(requestId: string) {
    const request = await this.getBase(requestId)

    await this.shared.databases.signatures.set({
      ...request,
      status: 'cancelled',
      scheduledPruning: Date.now() + this.shared.databases.pruningInterval,
    })
  }

  async prune() {
    const now = Date.now()
    const requests = await this.shared.databases.signatures.list()
    const toPrune = requests.filter((req) => req.status !== 'pending' && req.scheduledPruning < now)
    await Promise.all(toPrune.map((req) => this.shared.databases.signatures.del(req.id)))
    return toPrune.length
  }
}
