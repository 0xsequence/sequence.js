import { v2 } from '@0xsequence/core'
import { expect } from 'chai'
import { ethers } from 'ethers'

import { trackers } from '../src'

describe('Arweave reader with an offline fetch double', () => {
  const namespace = 'offline-test'
  const graphqlUrl = 'https://graphql.invalid'
  const arweaveUrl = 'https://archive.invalid'

  const graphResponse = (edges: unknown[]) =>
    new Response(JSON.stringify({ data: { transactions: { pageInfo: { hasNextPage: false }, edges } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })

  it('skips unreadable newest signature records and reconstructs from the older candidate without a provider', async () => {
    const signer = ethers.Wallet.createRandom()
    const fromConfig = { version: 2, threshold: 1, checkpoint: 0, tree: { address: signer.address, weight: 1 } }
    const toConfig = { version: 2, threshold: 1, checkpoint: 1, tree: { address: signer.address, weight: 1 } }
    const fromImageHash = v2.config.imageHash(fromConfig)
    const toImageHash = v2.config.imageHash(toConfig)
    const wallet = ethers.Wallet.createRandom().address
    const subdigest = v2.chained.hashSetImageHash(toImageHash)
    const olderSignature = `${signer.signingKey.sign(subdigest).serialized}01`
    const fetches: string[] = []
    const warnings: unknown[][] = []
    let onlyCandidate = false
    let olderSignatureReadable = true
    const originalFetch = globalThis.fetch
    const originalWarn = console.warn

    const configEdges = [
      { id: 'from-config', config: fromConfig, imageHash: fromImageHash },
      { id: 'to-config', config: toConfig, imageHash: toImageHash }
    ].map(({ id, imageHash }) => ({
      cursor: id,
      node: {
        id,
        tags: [
          { name: `${namespace}-Type`, value: 'config' },
          { name: `${namespace}-Config`, value: imageHash },
          { name: `${namespace}-Version`, value: '2' }
        ]
      }
    }))

    const updateEdges = ['new-signature', 'rate-limited-signature', 'old-signature'].map(id => ({
      cursor: id,
      node: {
        id,
        tags: [
          { name: `${namespace}-Type`, value: 'config update' },
          { name: `${namespace}-Wallet`, value: ethers.getAddress(wallet) },
          { name: `${namespace}-Signer`, value: signer.address },
          { name: `${namespace}-Subdigest`, value: subdigest },
          { name: `${namespace}-Digest`, value: subdigest },
          { name: `${namespace}-To-Config`, value: toImageHash },
          { name: `${namespace}-To-Checkpoint`, value: '1' },
          { name: `${namespace}-Chain-ID`, value: '0' },
          { name: `${namespace}-Signature-Type`, value: 'eip-712' }
        ]
      }
    }))

    globalThis.fetch = (async (input, init) => {
      const url = String(input)
      fetches.push(url)
      if (url === graphqlUrl) {
        const query = JSON.parse(String(init?.body)).query as string
        if (query.includes('values: ["config update"]')) {
          return graphResponse(onlyCandidate ? updateEdges.slice(0, 1) : updateEdges)
        }
        const requestedHash = [fromImageHash, toImageHash].find(hash => query.includes(hash))
        return graphResponse(configEdges.filter(({ node }) => node.tags.some(tag => tag.value === requestedHash)))
      }
      if (url.endsWith('/new-signature')) {
        return new Response('private response body', { status: 503, statusText: 'private status text' })
      }
      if (url.endsWith('/rate-limited-signature')) {
        return new Response('private rate-limit body', { status: 429, statusText: 'private rate-limit status text' })
      }
      if (url.endsWith('/old-signature')) {
        return olderSignatureReadable
          ? new Response(signer.signingKey.sign(subdigest).serialized, { status: 200 })
          : new Response('private old signature response', { status: 502, statusText: 'private old status text' })
      }
      if (url.endsWith('/from-config')) {
        return new Response(JSON.stringify(fromConfig), { status: 200 })
      }
      if (url.endsWith('/to-config')) {
        return new Response(JSON.stringify(toConfig), { status: 200 })
      }
      throw new Error('unexpected offline fetch')
    }) as typeof fetch
    console.warn = (...args: unknown[]) => warnings.push(args)

    try {
      const reader = new trackers.arweave.ArweaveReader({ namespace, graphqlUrl, arweaveUrl })
      const result = await reader.loadPresignedConfiguration({ wallet, fromImageHash })

      expect(result).to.have.length(1)
      expect(result[0].wallet).to.equal(ethers.getAddress(wallet))
      expect(result[0].nextImageHash).to.equal(toImageHash)
      expect(result[0].signature.toLowerCase()).to.include(olderSignature.slice(2).toLowerCase())
      expect(fetches).to.include(`${arweaveUrl}/old-signature`)
      expect(fetches.indexOf(`${arweaveUrl}/new-signature`)).to.be.lessThan(fetches.indexOf(`${arweaveUrl}/old-signature`))
      expect(fetches.indexOf(`${arweaveUrl}/rate-limited-signature`)).to.be.lessThan(fetches.indexOf(`${arweaveUrl}/old-signature`))
      const warningText = warnings.flat().map(String).join(' ')
      expect(warningText).to.include('HTTP 503')
      expect(warningText).to.include('HTTP 429')
      expect(warningText).not.to.include('private response body')
      expect(warningText).not.to.include('private status text')
      expect(warningText).not.to.include('private rate-limit body')
      expect(warningText).not.to.include('private rate-limit status text')
      expect(warningText).not.to.include('new-signature')
      expect(warningText).not.to.include('rate-limited-signature')
      expect(warningText).not.to.include(arweaveUrl)

      onlyCandidate = true
      olderSignatureReadable = false
      const noUpdates = await new trackers.arweave.ArweaveReader({ namespace, graphqlUrl, arweaveUrl }).loadPresignedConfiguration({
        wallet,
        fromImageHash
      })
      expect(noUpdates).to.deep.equal([])
      const unavailableWarning = warnings.flat().map(String).join(' ')
      expect(unavailableWarning).to.include('HTTP 503')
      expect(unavailableWarning).to.include('unable to reconstruct wallet')
      expect(unavailableWarning).not.to.include('private old signature response')
      expect(unavailableWarning).not.to.include('private old status text')
    } finally {
      globalThis.fetch = originalFetch
      console.warn = originalWarn
    }
  })

  it('retains the configured retry for ordinary config reads', async () => {
    const config = {
      version: 2,
      threshold: 1,
      checkpoint: 0,
      tree: { address: ethers.Wallet.createRandom().address, weight: 1 }
    }
    const imageHash = v2.config.imageHash(config)
    const originalFetch = globalThis.fetch
    let itemFetches = 0

    globalThis.fetch = (async (input, init) => {
      const url = String(input)
      if (url === graphqlUrl) {
        return graphResponse([
          {
            cursor: 'config',
            node: {
              id: 'config',
              tags: [
                { name: `${namespace}-Type`, value: 'config' },
                { name: `${namespace}-Config`, value: imageHash },
                { name: `${namespace}-Version`, value: '2' }
              ]
            }
          }
        ])
      }
      if (url.endsWith('/config')) {
        itemFetches += 1
        if (itemFetches === 1) return new Response('', { status: 429 })
        return new Response(JSON.stringify(config), { status: 200 })
      }
      throw new Error('unexpected offline fetch')
    }) as typeof fetch

    try {
      const reader = new trackers.arweave.ArweaveReader({ namespace, graphqlUrl, arweaveUrl, rateLimitRetryDelayMs: 0 })
      const result = await reader.configOfImageHash({ imageHash })
      expect(result).to.deep.equal(config)
      expect(itemFetches).to.equal(2)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
