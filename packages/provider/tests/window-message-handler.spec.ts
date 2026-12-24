import { expect } from 'chai'

import { EventType, ProviderMessageRequest, WalletRequestHandler, WindowMessageHandler } from '../src'

const dappOrigin = 'https://dapp.example'

describe('WindowMessageHandler', () => {
  const globals = global as any
  const original = { window: globals.window, parent: globals.parent }

  let handler: WindowMessageHandler
  let requests: ProviderMessageRequest[]
  let receive: (message: any, origin?: string) => Promise<void>

  beforeEach(async () => {
    requests = []

    let nonce: string | undefined
    let onMessage: (event: any) => Promise<void>
    let opened: () => void
    const isOpen = new Promise<void>(resolve => (opened = resolve))

    const opener = {
      postMessage: (payload: string) => {
        const message = JSON.parse(payload)
        if (message.type === EventType.INIT) nonce = message.data.nonce
        if (message.type === EventType.OPEN) opened()
      }
    }

    globals.parent = { window: { opener } }
    globals.window = {
      addEventListener: (_type: string, listener: any) => (onMessage = listener),
      removeEventListener: () => {},
      close: () => {}
    }

    const walletRequestHandler = {
      on: () => {},
      setOpenIntent: () => {},
      setConnectOptions: () => {},
      defaultChainId: () => 1,
      getAccount: async () => undefined,
      isSignedIn: async () => false,
      sendMessageRequest: async (request: ProviderMessageRequest) => {
        requests.push(request)
        return { ...request, data: {} }
      }
    } as unknown as WalletRequestHandler

    receive = (message, origin = dappOrigin) => onMessage({ origin, data: JSON.stringify(message) })

    handler = new WindowMessageHandler(walletRequestHandler)
    await handler.register('https://wallet.example/?sid=123&net=1')

    // the init message is sent asynchronously once the handler opens
    while (!nonce) await new Promise(resolve => setTimeout(resolve, 1))
    await receive({ idx: -1, type: EventType.INIT, data: { sessionId: '123', nonce } })
    await isOpen
  })

  afterEach(() => {
    handler.unregister()
    globals.window = original.window
    globals.parent = original.parent
  })

  const methods = [
    'personal_sign',
    'eth_sign',
    'sequence_sign',
    'eth_signTypedData_v4',
    'sequence_signTypedData_v4',
    'eth_signTransaction',
    'eth_sendTransaction'
  ]

  for (const method of methods) {
    it(`uses the window event origin for ${method}`, async () => {
      const message = { idx: 1, type: EventType.MESSAGE, chainId: 1, data: { id: 1, method, params: [] } }

      await receive(message)
      await receive({ ...message, idx: 2, origin: 'https://other.example' })

      expect(requests.map(request => request.origin)).to.deep.equal([dappOrigin, dappOrigin])
    })
  }

  it('ignores messages from other windows', async () => {
    await receive(
      { idx: 1, type: EventType.MESSAGE, origin: dappOrigin, data: { id: 1, method: 'personal_sign', params: [] } },
      'https://other.example'
    )

    expect(requests).to.have.length(0)
  })
})
