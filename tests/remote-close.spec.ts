/**
 * Regression tests for the remotely-closed-tab incident class (fixed in
 * v0.1.2):
 *
 *  1. CRASH — TargetController's fire-and-forget detach on the registry's
 *     'closed' event used to surface puppeteer's "Session already detached"
 *     rejection as an unhandled promise rejection, which is process-fatal
 *     under Node ≥15 defaults (and DSH's fail-loud boot exits 1 on it).
 *  2. RACE — the same rejection escaped when the tab died while the CDP
 *     session attach was still in flight.
 *  3. LEAK — live-session's onTargetClosed cleared `selected` without
 *     stopping the screencast, stranding the frame queue and the parked
 *     pump forever (once per remote-closed streamed tab).
 *
 * The fakes mirror puppeteer-core 24.x semantics for a remotely closed
 * target: Chromium first tears the flattened session down
 * (Target.detachedFromTarget → Connection calls session.onClosed()), so any
 * later detach() throws "Session already detached..." and any send()
 * rejects with "Session closed".
 */
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { BrowserAdapter, BrowserTargetAdapter, CdpEventHandler, CdpSessionAdapter } from '../src/cdp/browser-adapter.ts'
import { BrowserConnectionManager } from '../src/cdp/browser-connection-manager.ts'
import { resolveCdpLiveConfig } from '../src/config.ts'
import { CdpLiveSession } from '../src/cdp/live-session.ts'
import type { EndpointManager } from '../src/cdp/endpoint-manager.ts'
import type { TicketClaims } from '../src/routes/http.ts'
import type { TargetKey } from '../src/cdp/types.ts'

/** Mirrors CdpCDPSession once the remote browser has torn the target down. */
class RemoteClosableSession implements CdpSessionAdapter {
  readonly sent: Array<{ method: string; params?: Record<string, unknown> }> = []
  readonly handlers = new Map<string, Set<CdpEventHandler>>()
  remotelyClosed = false
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.remotelyClosed) return Promise.reject(new Error(`Protocol error (${method}): Session closed. Most likely the page has been closed.`))
    this.sent.push({ method, params })
    return Promise.resolve({} as T)
  }
  on(event: string, handler: CdpEventHandler): void { (this.handlers.get(event) ?? this.handlers.set(event, new Set()).get(event)!).add(handler) }
  off(event: string, handler: CdpEventHandler): void { this.handlers.get(event)?.delete(handler) }
  emit(event: string, payload: unknown): void { for (const handler of this.handlers.get(event) ?? []) handler(payload) }
  handlerCount(event: string): number { return this.handlers.get(event)?.size ?? 0 }
  async detach(): Promise<void> {
    if (this.remotelyClosed) throw new Error('Session already detached. Most likely the page has been closed.')
  }
}

class RemoteClosableTarget implements BrowserTargetAdapter {
  readonly type = 'page'
  title: string
  url: string
  readonly session = new RemoteClosableSession()
  #gated = false
  #release: ((session: CdpSessionAdapter) => void) | undefined
  #started: (() => void) | undefined
  /** Resolves once a gated createSession() has been called (attach in flight). */
  createSessionStarted: Promise<void> = Promise.resolve()

  constructor(private readonly browser: RemoteCloseBrowser, title: string) {
    this.title = title
    this.url = 'https://example.com/'
  }

  /** Park createSession() until releaseSession() (the mid-attach race harness). */
  gateCreateSession(): void {
    this.#gated = true
    this.createSessionStarted = new Promise(resolve => { this.#started = resolve })
  }
  releaseSession(): void { this.#release?.(this.session) }

  createSession(): Promise<CdpSessionAdapter> {
    if (!this.#gated) return Promise.resolve(this.session)
    this.#started?.()
    return new Promise(resolve => { this.#release = resolve })
  }
  async close(): Promise<void> { this.browser.remoteClose(this) }
}

class RemoteCloseBrowser implements BrowserAdapter {
  readonly targets: RemoteClosableTarget[] = []
  readonly created = new Set<(target: BrowserTargetAdapter) => void>()
  readonly destroyed = new Set<(target: BrowserTargetAdapter) => void>()

  constructor(titles: string[] = ['Example']) {
    for (const title of titles) this.targets.push(new RemoteClosableTarget(this, title))
  }

  async listTargets(): Promise<readonly BrowserTargetAdapter[]> { return [...this.targets] }
  async refreshTargetInfo(): Promise<void> {}
  async createTarget(): Promise<BrowserTargetAdapter> {
    const target = new RemoteClosableTarget(this, 'New Tab')
    this.targets.push(target)
    for (const handler of this.created) handler(target)
    return target
  }

  /** Another operator closes the tab: the session dies first, then targetdestroyed fires. */
  remoteClose(target: RemoteClosableTarget): void {
    target.session.remotelyClosed = true
    for (const handler of this.destroyed) handler(target)
  }

  onTargetCreated(handler: (target: BrowserTargetAdapter) => void): void { this.created.add(handler) }
  offTargetCreated(handler: (target: BrowserTargetAdapter) => void): void { this.created.delete(handler) }
  onTargetChanged(): void {}
  offTargetChanged(): void {}
  onTargetDestroyed(handler: (target: BrowserTargetAdapter) => void): void { this.destroyed.add(handler) }
  offTargetDestroyed(handler: (target: BrowserTargetAdapter) => void): void { this.destroyed.delete(handler) }
  isConnected(): boolean { return true }
  async disconnect(): Promise<void> {}
}

/** Catch process-level unhandled rejections for the duration of a scenario. */
function captureRejections(): { rejections: unknown[]; stop(): void } {
  const rejections: unknown[] = []
  const capture = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', capture)
  return { rejections, stop: () => process.off('unhandledRejection', capture) }
}

const settle = async (ms = 50): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

async function connectManager(browser: RemoteCloseBrowser): Promise<BrowserConnectionManager> {
  const manager = new BrowserConnectionManager({ connect: async () => browser, targetInfoPollMs: 0 })
  await manager.connect()
  return manager
}

describe('remote close: controller level', () => {
  it('while attached — tears down cleanly with no unhandled rejection', async () => {
    const browser = new RemoteCloseBrowser()
    const manager = await connectManager(browser)
    const key = manager.registry.list()[0]!.key
    await manager.targets.attach(key)
    const closedKeys: TargetKey[] = []
    manager.registry.on('closed', target => closedKeys.push(target.key))

    const capture = captureRejections()
    try {
      browser.remoteClose(browser.targets[0]!)
      await settle()
      expect(capture.rejections).toEqual([])
      expect(closedKeys).toEqual([key])
      expect(manager.registry.list()).toHaveLength(0)
      expect(manager.targets.has(key)).toBe(false)
    } finally {
      capture.stop()
    }
    await manager.close()
  })

  it('while the session attach is still in flight — the caller learns, nothing escapes', async () => {
    const browser = new RemoteCloseBrowser()
    const manager = await connectManager(browser)
    const key = manager.registry.list()[0]!.key
    const target = browser.targets[0]!
    target.gateCreateSession()

    const capture = captureRejections()
    try {
      const attaching = manager.targets.attach(key)
      browser.remoteClose(target) // the close lands while createSession() is pending
      target.releaseSession() // ... then the session materializes into a dead target
      await expect(attaching).rejects.toThrow(/closed/i)
      await settle()
      expect(capture.rejections).toEqual([])
      expect(manager.targets.has(key)).toBe(false)
    } finally {
      capture.stop()
    }
    await manager.close()
  })

  it('screencast.stop on a dead target still unhooks the handler and closes the queue', async () => {
    const browser = new RemoteCloseBrowser()
    const manager = await connectManager(browser)
    const key = manager.registry.list()[0]!.key
    const session = browser.targets[0]!.session
    const queue = await manager.screencast.start(key)
    expect(session.handlerCount('Page.screencastFrame')).toBe(1)

    browser.remoteClose(browser.targets[0]!)
    await expect(manager.screencast.stop(key)).resolves.toBeUndefined()
    expect(queue.closed).toBe(true)
    expect(session.handlerCount('Page.screencastFrame')).toBe(0)
    await manager.close()
  })
})

describe('remote close: live-session end to end', () => {
  let http: Server
  let wss: WebSocketServer
  let endpointBase: string
  /** Per-test live wiring; each test gets a fresh browser + connection generation. */
  const live: Array<{ session: CdpLiveSession; manager: BrowserConnectionManager }> = []

  beforeAll(async () => {
    wss = new WebSocketServer({ noServer: true })
    http = createServer()
    http.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, ws => {
        const current = live[live.length - 1]
        if (current === undefined) { ws.close(1011, 'no live wiring'); return }
        const claims: TicketClaims = { sessionId: 's1', mode: 'observe', issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }
        void current.session.attach(claims, ws).catch(() => ws.close(1011, 'attach failed'))
      })
    })
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', () => resolve()))
    endpointBase = `ws://127.0.0.1:${(http.address() as { port: number }).port}`
  })

  afterAll(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise<void>(resolve => wss.close(() => resolve()))
    await new Promise<void>(resolve => http.close(() => resolve()))
  })

  interface ClientHarness {
    send(command: unknown): void
    text: Array<Record<string, unknown>>
    frames: Array<Record<string, unknown>>
    close(): Promise<void>
    wait_for(predicate: () => boolean, timeout?: number): Promise<void>
  }

  async function connectClient(): Promise<ClientHarness> {
    const ws = new WebSocket(endpointBase)
    const text: Array<Record<string, unknown>> = []
    const frames: Array<Record<string, unknown>> = []
    let pendingMeta: Record<string, unknown> | null = null
    // Attach before awaiting 'open': when the server's first message rides in
    // the same TCP segment as the 101 handshake, a listener attached after
    // the open microtask would miss it (EventEmitter drops unheard events).
    ws.on('message', (data, binary) => {
      if (binary) {
        frames.push({ ...(pendingMeta ?? {}), bytes: (data as Buffer).byteLength })
        pendingMeta = null
        return
      }
      const message = JSON.parse(data.toString()) as Record<string, unknown>
      if (message.type === 'screencast.frameMeta') pendingMeta = message
      text.push(message)
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    return {
      send: command => ws.send(JSON.stringify(command)),
      text,
      frames,
      close: () => new Promise<void>(resolve => {
        if (ws.readyState === WebSocket.CLOSED) return resolve()
        ws.once('close', () => resolve())
        ws.close(1000, 'done')
      }),
      // Hand-rolled poll: vitest 4's vi.waitFor resolves immediately for a
      // sync callback that returns false, which would vacuously "pass".
      wait_for: async (predicate, timeout = 5_000) => {
        const deadline = Date.now() + timeout
        for (;;) {
          if (predicate()) return
          if (Date.now() >= deadline) throw new Error(`condition not met within ${timeout} ms`)
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      },
    }
  }

  const frameEvent = (data: string): unknown => ({
    data: Buffer.from(data).toString('base64'),
    sessionId: 1,
    metadata: { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 0, timestamp: 1 },
  })

  it('streams, then a remote close tears the whole selection down (no leak, no crash)', async () => {
    const browser = new RemoteCloseBrowser(['First'])
    const manager = await connectManager(browser)
    const endpoints = {
      get: async () => ({ endpoint: 'fake://cdp', manager, generation: 'g1' }),
      close: async () => {},
    } as unknown as EndpointManager
    const session = new CdpLiveSession(resolveCdpLiveConfig({}), endpoints, () => ({}))
    live.push({ session, manager })

    // Pre-grab the exact frame queue the socket is about to stream from, so
    // the leak (queue stranded open, pump parked forever) is observable.
    const key = manager.registry.list()[0]!.key
    const queue = await manager.screencast.start(key)
    const deadSession = browser.targets[0]!.session

    const capture = captureRejections()
    const client = await connectClient()
    try {
      await client.wait_for(() => client.text.some(m => m.type === 'ready'))
      client.send({ v: 1, type: 'target.select', requestId: 'r1', targetKey: key })
      await client.wait_for(() => client.text.some(m => m.type === 'response' && m.requestId === 'r1' && m.ok === true))

      deadSession.emit('Page.screencastFrame', frameEvent('jpeg-bytes'))
      await client.wait_for(() => client.frames.length > 0)
      expect(client.frames[0]!.targetKey).toBe(key)

      browser.remoteClose(browser.targets[0]!) // ← another operator closes the tab
      await client.wait_for(() => client.text.some(m => m.type === 'target.closed' && m.targetKey === key))
      // The full teardown ran through stopSelected(): queue closed (the parked
      // pump ends with it), handler off the dead session, lease released.
      await client.wait_for(() => queue.closed === true)
      expect(deadSession.handlerCount('Page.screencastFrame')).toBe(0)
      expect(manager.targets.has(key)).toBe(false)
      await settle()
      expect(capture.rejections).toEqual([])
    } finally {
      capture.stop()
      await client.close()
    }
  })

  it('a select racing a remote close fails visibly; the next select still works', async () => {
    const browser = new RemoteCloseBrowser(['First', 'Second'])
    const manager = await connectManager(browser)
    const endpoints = {
      get: async () => ({ endpoint: 'fake://cdp', manager, generation: 'g1' }),
      close: async () => {},
    } as unknown as EndpointManager
    const session = new CdpLiveSession(resolveCdpLiveConfig({}), endpoints, () => ({}))
    live.push({ session, manager })

    const first = manager.registry.list().find(t => t.title === 'First')!
    const second = manager.registry.list().find(t => t.title === 'Second')!
    const gated = browser.targets[0]!
    gated.gateCreateSession()

    const capture = captureRejections()
    const client = await connectClient()
    try {
      await client.wait_for(() => client.text.some(m => m.type === 'ready'))
      client.send({ v: 1, type: 'target.select', requestId: 'r2', targetKey: first.key })
      // Let the server actually enter the gated attach before closing...
      await gated.createSessionStarted
      browser.remoteClose(gated)
      gated.releaseSession()
      // ...so the select must fail visibly instead of hanging or crashing.
      await client.wait_for(() => client.text.some(m => m.type === 'response' && m.requestId === 'r2' && m.ok === false))
      await client.wait_for(() => client.text.some(m => m.type === 'target.closed' && m.targetKey === first.key))

      // The socket's state machine stayed coherent: selecting another tab
      // streams frames again.
      client.send({ v: 1, type: 'target.select', requestId: 'r3', targetKey: second.key })
      await client.wait_for(() => client.text.some(m => m.type === 'response' && m.requestId === 'r3' && m.ok === true))
      browser.targets[1]!.session.emit('Page.screencastFrame', frameEvent('second-tab'))
      await client.wait_for(() => client.frames.some(f => f.targetKey === second.key))
      await settle()
      expect(capture.rejections).toEqual([])
    } finally {
      capture.stop()
      await client.close()
    }
  })

  it('manager disposed before the socket closes (endpoint-change order): cleanup stays quiet', async () => {
    const browser = new RemoteCloseBrowser(['Only'])
    const manager = await connectManager(browser)
    const endpoints = {
      get: async () => ({ endpoint: 'fake://cdp', manager, generation: 'g1' }),
      close: async () => {},
    } as unknown as EndpointManager
    const session = new CdpLiveSession(resolveCdpLiveConfig({}), endpoints, () => ({}))
    live.push({ session, manager })

    const key = manager.registry.list()[0]!.key
    const queue = await manager.screencast.start(key)

    const capture = captureRejections()
    const client = await connectClient()
    try {
      await client.wait_for(() => client.text.some(m => m.type === 'ready'))
      client.send({ v: 1, type: 'target.select', requestId: 'r4', targetKey: key })
      await client.wait_for(() => client.text.some(m => m.type === 'response' && m.requestId === 'r4' && m.ok === true))
      // The production endpoint-change order: the generation is disposed
      // first, then the attached clients are bounced.
      await manager.close()
      await client.wait_for(() => queue.closed === true) // the disposed generation stopped the cast
      session.restart('cdp endpoint changed')
      await settle()
      expect(capture.rejections).toEqual([])
      // The socket-level cleanup (fired by the close below) still must not
      // throw on the disposed generation.
      await client.close()
      await settle()
      expect(capture.rejections).toEqual([])
    } finally {
      capture.stop()
      await client.close()
    }
  })
})
