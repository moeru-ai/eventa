import type { WSEvents } from 'hono/ws'

import type { HonoWsInvocableEventContext } from '.'

import { WSContext } from 'hono/ws'
import { describe, expect, it, vi } from 'vitest'

import { createGlobalHooks, createPeerHooks, wsConnectedEvent, wsDisconnectedEvent } from '.'
import { defineEventa, defineInvoke, defineInvokeEventa, defineInvokeHandler, defineStreamInvokeHandler } from '../../..'

function createMockWSContext(): WSContext & { sentMessages: string[] } {
  const sentMessages: string[] = []

  return {
    send: vi.fn((data: string | ArrayBuffer | Uint8Array) => {
      sentMessages.push(typeof data === 'string' ? data : new TextDecoder().decode(data))
    }),
    close: vi.fn(),
    readyState: 1,
    raw: {},
    url: null,
    protocol: null,
    sentMessages,
  } as unknown as WSContext & { sentMessages: string[] }
}

function createMessageEvent(data: string): Parameters<NonNullable<WSEvents['onMessage']>>[0] {
  return { data } as Parameters<NonNullable<WSEvents['onMessage']>>[0]
}

/**
 * Simulates one `@hono/bun` connection: `raw` is stable for the connection,
 * while every event receives a newly allocated `WSContext` around it.
 */
function createMockBunConnection() {
  const sentMessages: string[] = []
  const raw = { send: (data: string) => void sentMessages.push(data) }

  return {
    sentMessages,
    nextWSContext: () => new WSContext({
      send: data => raw.send(data as string),
      close: () => {},
      raw,
      readyState: 1,
    }),
  }
}

describe('hono websocket adapter', () => {
  // ROOT CAUSE:
  //
  // Hono lifecycle hooks cannot return the Context emit promise to a caller.
  // Ignoring a listener or Channel rejection therefore leaked an unhandled
  // promise from open and close callbacks. The adapter now observes and reports
  // those lifecycle emit failures.
  it('reports a rejected global lifecycle emit', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => void 0)
    const failure = new Error('open listener failed')
    const { context, hooks } = createGlobalHooks()
    context.on(wsConnectedEvent, () => {
      throw failure
    })

    hooks.onOpen?.(new Event('open'), createMockWSContext())
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(consoleError).toHaveBeenCalledWith('Failed to emit Hono WebSocket open event:', failure)
    consoleError.mockRestore()
  })

  it('creates a peer context on open and emits disconnect on close', () => {
    const onContext = vi.fn()
    const onDisconnect = vi.fn()
    const { hooks } = createPeerHooks({
      onContext(ctx) {
        onContext(ctx)
        ctx.on(wsDisconnectedEvent, onDisconnect)
      },
    })

    const ws = createMockWSContext()
    hooks.onOpen?.(new Event('open'), ws)

    expect(onContext).toHaveBeenCalledOnce()

    hooks.onClose?.(new CloseEvent('close'), ws)

    expect(onDisconnect).toHaveBeenCalledOnce()
  })

  it('routes inbound invoke messages to the peer context and sends responses', async () => {
    const echo = defineInvokeEventa<{ out: string }, { in: string }>('test:hono:echo')
    const invokeId = 'invoke-1'

    const { hooks } = createPeerHooks({
      onContext(ctx) {
        defineInvokeHandler(ctx, echo, req => ({ out: req.in.toUpperCase() }))
      },
    })

    const ws = createMockWSContext()
    hooks.onOpen?.(new Event('open'), ws)
    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-invoke-delivery',
      hopsRemaining: 32,
      eventa: {
        id: echo.sendEvent.id,
        type: echo.sendEvent.type,
        body: {
          invokeId,
          content: { in: 'hello' },
        },
      },
    })), ws)

    await new Promise(resolve => setTimeout(resolve, 20))

    const responses = ws.sentMessages
      .map(message => JSON.parse(message))
      .filter(message => message.eventa.id === `${echo.receiveEvent.id}-${invokeId}`)

    expect(responses).toHaveLength(1)
    expect(responses[0].eventa.body.invokeId).toBe(invokeId)
    expect(responses[0].eventa.body.content).toEqual({ out: 'HELLO' })
  })

  it('forwards outbound peer context events over the wire', () => {
    const ping = defineEventa<{ msg: string }>('test:hono:ping')
    let capturedContext: HonoWsInvocableEventContext | undefined

    const { hooks } = createPeerHooks({
      onContext(ctx) {
        capturedContext = ctx
      },
    })

    const ws = createMockWSContext()
    hooks.onOpen?.(new Event('open'), ws)
    ws.sentMessages.length = 0

    capturedContext!.emit(ping, { msg: 'pong' })

    expect(ws.sentMessages).toHaveLength(1)

    const sent = JSON.parse(ws.sentMessages[0])
    expect(sent.eventa.id).toBe(ping.id)
    expect(sent.eventa.body).toEqual({ msg: 'pong' })
  })

  // ROOT CAUSE:
  //
  // The AIRI-local Hono adapter emitted a disconnect event but did not abort
  // the per-peer EventContext lifetime. A server-side defineInvoke() back to
  // the Hono peer would then wait forever if the socket closed before a
  // response arrived. The H3 and native websocket adapters already cascade
  // close/error into ctx.abort(...); Hono must keep the same contract.
  it('rejects pending peer invokes when the socket closes', async () => {
    let capturedContext: HonoWsInvocableEventContext | undefined
    const { hooks } = createPeerHooks({
      onContext(ctx) {
        capturedContext = ctx
      },
    })

    const ws = createMockWSContext()
    hooks.onOpen?.(new Event('open'), ws)

    const event = defineInvokeEventa<string, string>('test:hono:abort')
    const invoke = defineInvoke(capturedContext!, event)
    const pending = invoke('hello')

    hooks.onClose?.(new CloseEvent('close'), ws)

    await expect(pending).rejects.toThrowError(/hono websocket disconnected/i)
  })

  it('broadcasts outbound global context events to connected peers', () => {
    const ping = defineEventa<{ msg: string }>('test:hono:global')
    const { context, hooks } = createGlobalHooks()
    const peerA = createMockWSContext()
    const peerB = createMockWSContext()

    hooks.onOpen?.(new Event('open'), peerA)
    hooks.onOpen?.(new Event('open'), peerB)
    peerA.sentMessages.length = 0
    peerB.sentMessages.length = 0
    context.emit(ping, { msg: 'hello' })

    expect(peerA.sentMessages).toHaveLength(1)
    expect(peerB.sentMessages).toHaveLength(1)
    expect(JSON.parse(peerA.sentMessages[0]).eventa.body).toEqual({ msg: 'hello' })
    expect(JSON.parse(peerB.sentMessages[0]).eventa.body).toEqual({ msg: 'hello' })
  })

  it('routes inbound messages through the global context', async () => {
    const ping = defineEventa<{ msg: string }>('test:hono:global-inbound')
    const { context, hooks } = createGlobalHooks()
    const handler = vi.fn()
    const ws = createMockWSContext()

    context.on(ping, handler)
    hooks.onOpen?.(new Event('open'), ws)
    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-global-inbound-delivery',
      hopsRemaining: 32,
      eventa: {
        id: ping.id,
        type: ping.type,
        body: { msg: 'hello' },
      },
    })), ws)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(handler).toHaveBeenCalledOnce()
    expect(handler.mock.calls[0][0].body).toEqual({ msg: 'hello' })
  })

  it('routes global RPC responses, errors, and streams only to the requesting socket', async () => {
    const { context, hooks } = createGlobalHooks()
    const peerA = createMockWSContext()
    const peerB = createMockWSContext()

    hooks.onOpen?.(new Event('open'), peerA)
    hooks.onOpen?.(new Event('open'), peerB)
    peerA.sentMessages.length = 0
    peerB.sentMessages.length = 0

    // 1. Unary RPC response targets only peerA and exposes raw.ws
    const echo = defineInvokeEventa<{ secret: string }, { in: string }>('test:hono:global:echo')
    const seenSockets: unknown[] = []
    defineInvokeHandler(context, echo, (req, options) => {
      seenSockets.push(options?.raw?.ws)
      return { secret: `for-${req.in}` }
    })

    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-global-invoke-1',
      hopsRemaining: 32,
      eventa: {
        id: echo.sendEvent.id,
        type: echo.sendEvent.type,
        body: { invokeId: 'inv-1', content: { in: 'alpha' } },
      },
    })), peerA)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(seenSockets).toEqual([peerA])
    expect(peerA.sentMessages).toHaveLength(1)
    expect(JSON.parse(peerA.sentMessages[0]).eventa.body).toEqual({ invokeId: 'inv-1', content: { secret: 'for-alpha' } })
    expect(peerB.sentMessages).toHaveLength(0)

    // 2. RPC error targets only peerA
    peerA.sentMessages.length = 0
    const failRpc = defineInvokeEventa<string, string>('test:hono:global:fail')
    defineInvokeHandler(context, failRpc, () => {
      throw new Error('private-failure')
    })

    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-global-invoke-err',
      hopsRemaining: 32,
      eventa: {
        id: failRpc.sendEvent.id,
        type: failRpc.sendEvent.type,
        body: { invokeId: 'inv-err', content: 'x' },
      },
    })), peerA)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(peerA.sentMessages).toHaveLength(1)
    expect(JSON.parse(peerA.sentMessages[0]).eventa.id).toBe(`${failRpc.receiveEventError.id}-inv-err`)
    expect(peerB.sentMessages).toHaveLength(0)

    // 3. Stream RPC chunks and stream-end target only peerA
    peerA.sentMessages.length = 0
    const streamRpc = defineInvokeEventa<string, string>('test:hono:global:stream')
    defineStreamInvokeHandler(context, streamRpc, async function* (req) {
      yield `${req}-1`
      yield `${req}-2`
    })

    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-global-stream-1',
      hopsRemaining: 32,
      eventa: {
        id: streamRpc.sendEvent.id,
        type: streamRpc.sendEvent.type,
        body: { invokeId: 'inv-stream', content: 'chunk' },
      },
    })), peerA)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(peerA.sentMessages).toHaveLength(3)
    expect(peerB.sentMessages).toHaveLength(0)

    // 4. Reply for a disconnected caller is dropped rather than broadcast
    peerA.sentMessages.length = 0
    const delayed = defineInvokeEventa<string, string>('test:hono:global:delayed')
    let releaseHandler!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseHandler = resolve
    })
    defineInvokeHandler(context, delayed, async () => {
      await gate
      return 'late-secret'
    })

    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-global-delayed',
      hopsRemaining: 32,
      eventa: {
        id: delayed.sendEvent.id,
        type: delayed.sendEvent.type,
        body: { invokeId: 'inv-late', content: 'go' },
      },
    })), peerA)
    await new Promise(resolve => setTimeout(resolve, 10))
    hooks.onClose?.(new CloseEvent('close'), peerA)
    releaseHandler()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(peerA.sentMessages).toHaveLength(0)
    expect(peerB.sentMessages).toHaveLength(0)

    // 5. Unscoped ReceiveEvent without raw.ws is dropped rather than broadcast
    await context.emit(
      { ...echo.receiveEvent, id: `${echo.receiveEvent.id}-unscoped` },
      { invokeId: 'unscoped', content: { secret: 'no-leak' } },
    )
    expect(peerB.sentMessages).toHaveLength(0)
  })

  it('keeps concurrent peers isolated when peer hooks handle multiple sockets', async () => {
    const echo = defineInvokeEventa<{ out: string }, { in: string }>('test:hono:multi-peer:echo')
    const serverPing = defineInvokeEventa<string, string>('test:hono:multi-peer:ping')
    const contexts: HonoWsInvocableEventContext[] = []

    const { hooks } = createPeerHooks({
      onContext(ctx) {
        const index = contexts.length
        contexts.push(ctx)
        defineInvokeHandler(ctx, echo, req => ({ out: `peer-${index}:${req.in}` }))
      },
    })

    const peerA = createMockWSContext()
    const peerB = createMockWSContext()
    hooks.onOpen?.(new Event('open'), peerA)
    hooks.onOpen?.(new Event('open'), peerB)
    peerA.sentMessages.length = 0
    peerB.sentMessages.length = 0

    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-multi-peer-a',
      hopsRemaining: 32,
      eventa: {
        id: echo.sendEvent.id,
        type: echo.sendEvent.type,
        body: { invokeId: 'a1', content: { in: 'hello-a' } },
      },
    })), peerA)
    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-multi-peer-b',
      hopsRemaining: 32,
      eventa: {
        id: echo.sendEvent.id,
        type: echo.sendEvent.type,
        body: { invokeId: 'b1', content: { in: 'hello-b' } },
      },
    })), peerB)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(peerA.sentMessages).toHaveLength(1)
    expect(JSON.parse(peerA.sentMessages[0]).eventa.body.content).toEqual({ out: 'peer-0:hello-a' })
    expect(peerB.sentMessages).toHaveLength(1)
    expect(JSON.parse(peerB.sentMessages[0]).eventa.body.content).toEqual({ out: 'peer-1:hello-b' })

    const pendingA = defineInvoke(contexts[0], serverPing)('a')
    const pendingB = defineInvoke(contexts[1], serverPing)('b')

    hooks.onClose?.(new CloseEvent('close'), peerA)
    await expect(pendingA).rejects.toThrowError(/hono websocket disconnected/i)

    // peerB remains active and can still receive and reply.
    peerB.sentMessages.length = 0
    hooks.onMessage?.(createMessageEvent(JSON.stringify({
      deliveryId: 'hono-multi-peer-b-after',
      hopsRemaining: 32,
      eventa: {
        id: echo.sendEvent.id,
        type: echo.sendEvent.type,
        body: { invokeId: 'b2', content: { in: 'after-a-closed' } },
      },
    })), peerB)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(peerB.sentMessages).toHaveLength(1)
    expect(JSON.parse(peerB.sentMessages[0]).eventa.body.content).toEqual({ out: 'peer-1:after-a-closed' })

    // Clean up pendingB so it doesn't linger.
    hooks.onClose?.(new CloseEvent('close'), peerB)
    await expect(pendingB).rejects.toThrowError(/hono websocket disconnected/i)
  })

  // ROOT CAUSE:
  //
  // `@hono/bun` allocates a new `WSContext` for every event of a connection.
  // Keying connections by `WSContext` made every lookup after `onOpen` miss, so
  // RPC replies were dropped and closed peers were never cleaned up. Only
  // `ws.raw` is stable for the lifetime of a connection.
  describe('when the runtime allocates a new WSContext per event', () => {
    const echo = defineInvokeEventa<string, string>('test:hono:per-event-ws-context:echo')

    function createEchoMessage(invokeId: string) {
      return createMessageEvent(JSON.stringify({
        deliveryId: `hono-per-event-${invokeId}`,
        hopsRemaining: 32,
        eventa: {
          id: echo.sendEvent.id,
          type: echo.sendEvent.type,
          body: { invokeId, content: invokeId },
        },
      }))
    }

    function readReplies(connection: { sentMessages: string[] }) {
      return connection.sentMessages
        .map(message => JSON.parse(message).eventa)
        .filter(eventa => eventa.id.startsWith(echo.receiveEvent.id))
        .map(eventa => eventa.body.content)
    }

    // Holds every request until released, so calls overlap and settle in any order.
    function createHeldEchoHandler() {
      const releases = new Map<string, () => void>()
      const handler = async (req: string) => {
        await new Promise<void>(resolve => releases.set(req, resolve))
        return `reply-${req}`
      }
      return { handler, releases }
    }

    it('routes overlapping global RPC replies to the caller and forgets closed sockets', async () => {
      const { context, hooks } = createGlobalHooks()
      const { handler, releases } = createHeldEchoHandler()
      defineInvokeHandler(context, echo, handler)

      const a = createMockBunConnection()
      const b = createMockBunConnection()
      hooks.onOpen?.(new Event('open'), a.nextWSContext())
      hooks.onOpen?.(new Event('open'), b.nextWSContext())
      hooks.onMessage?.(createEchoMessage('a'), a.nextWSContext())
      hooks.onMessage?.(createEchoMessage('b'), b.nextWSContext())
      hooks.onMessage?.(createEchoMessage('a-late'), a.nextWSContext())
      await vi.waitFor(() => expect(releases.size).toBe(3))

      releases.get('b')!()
      await vi.waitFor(() => expect(readReplies(b)).toEqual(['reply-b']))
      releases.get('a')!()
      await vi.waitFor(() => expect(readReplies(a)).toEqual(['reply-a']))
      expect(readReplies(b)).toEqual(['reply-b'])

      hooks.onClose?.(new CloseEvent('close'), a.nextWSContext())
      a.sentMessages.length = 0
      b.sentMessages.length = 0
      releases.get('a-late')!()
      await new Promise(resolve => setTimeout(resolve, 20))
      await context.emit(defineEventa('test:hono:per-event-ws-context:broadcast'), undefined)

      expect(a.sentMessages).toHaveLength(0)
      expect(readReplies(b)).toEqual([])
      expect(b.sentMessages).toHaveLength(1)
    })

    it('keeps peer contexts isolated and aborts only the closed one', async () => {
      const contexts: HonoWsInvocableEventContext[] = []
      const { handler, releases } = createHeldEchoHandler()
      const { hooks } = createPeerHooks({
        onContext(ctx) {
          contexts.push(ctx)
          defineInvokeHandler(ctx, echo, handler)
        },
      })

      const a = createMockBunConnection()
      const b = createMockBunConnection()
      hooks.onOpen?.(new Event('open'), a.nextWSContext())
      hooks.onOpen?.(new Event('open'), b.nextWSContext())
      hooks.onMessage?.(createEchoMessage('a'), a.nextWSContext())
      hooks.onMessage?.(createEchoMessage('b'), b.nextWSContext())
      await vi.waitFor(() => expect(releases.size).toBe(2))

      releases.get('b')!()
      await vi.waitFor(() => expect(readReplies(b)).toEqual(['reply-b']))
      releases.get('a')!()
      await vi.waitFor(() => expect(readReplies(a)).toEqual(['reply-a']))
      expect(readReplies(b)).toEqual(['reply-b'])

      const disconnected = vi.fn()
      contexts[0].on(wsDisconnectedEvent, disconnected)
      hooks.onClose?.(new CloseEvent('close'), a.nextWSContext())
      expect(disconnected).toHaveBeenCalledOnce()
      expect(contexts.map(ctx => ctx.signal.aborted)).toEqual([true, false])

      hooks.onError?.(new Event('error'), b.nextWSContext())
      expect(contexts[1].signal.aborted).toBe(true)
    })
  })

  it('identifies a connection by its WSContext when the runtime exposes no raw socket', async () => {
    const { context, hooks } = createGlobalHooks()
    const peerA = Object.assign(createMockWSContext(), { raw: undefined })
    const peerB = Object.assign(createMockWSContext(), { raw: undefined })
    hooks.onOpen?.(new Event('open'), peerA)
    hooks.onOpen?.(new Event('open'), peerB)
    hooks.onClose?.(new CloseEvent('close'), peerA)
    peerA.sentMessages.length = 0
    peerB.sentMessages.length = 0

    await context.emit(defineEventa('test:hono:no-raw'), undefined)

    expect(peerA.sentMessages).toHaveLength(0)
    expect(peerB.sentMessages).toHaveLength(1)
  })
})
