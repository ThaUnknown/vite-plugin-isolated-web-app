import { randomUUID } from 'node:crypto'

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { Browser, CDPSession } from 'puppeteer-core'

const ID_HEADER = 'x-iwa-response'
/** Chrome also loads files while it installs the app, before `watch()`. */
const UNWATCHED_DELAY = 40
/** Chrome reports each request, but a busy computer can need more than a second. */
const REPORT_TIMEOUT = 10_000
/** The report of a request can arrive after the request. */
const REQUEST_REPORT_DELAY = 100

interface TrackedResponse {
  /** The path and the query. */
  url: string
  hasParsedHeaders: boolean
  /** The time when the server sent the complete body. */
  heldSince: number
  end?: () => void
}

/** A request without an answer. */
interface AppRequest {
  url: string
  /** A module or the script of a worker. `importScripts()` has a different type. */
  isScript: boolean
  /** The window or the worker that sent it. */
  session: CDPSession
}

// The dev mode proxy of Chrome sends each request with these headers. Other browsers and programs do not.
const isFromApp = ({ headers }: IncomingMessage) =>
  headers['sec-fetch-site'] === 'none' && headers['sec-fetch-mode'] === 'no-cors' && headers['sec-fetch-dest'] === 'empty'

// Vite answers the request of a missing script with `index.html`.
const isScriptAnswer = (type: unknown) => /^(?:(?:text|application)\/javascript|text\/html)\b/i.test(String(type))

/**
 * HACK: In dev mode, Chrome (seen in 159 and 160) loses the script of a worker, or a module that a worker imports, if the
 * response is complete before Chrome has parsed its headers. The worker then never starts. So send each script without
 * `Content-Length`, and end it when the DevTools protocol reports its headers. The requests do not show which scripts are
 * for workers. The answer for a missing script needs this too, else the worker gets no `error` event.
 */
export class ScriptResponses {
  _responses = new Map<string, TrackedResponse>()
  /** By their DevTools IDs. The page reports the request of a worker script, but the worker reports the answer. */
  _requests = new Map<string, AppRequest>()
  /** The workers that a window or a worker started. */
  _workers = new Map<CDPSession, Set<CDPSession>>()
  _isWatching = false

  /** Call it for each response, before the code that writes the response. */
  track (request: IncomingMessage, response: ServerResponse): void {
    if (!isFromApp(request)) return
    // Apps in a shared Chrome have different dev servers, so the IDs must be different too.
    const id = randomUUID()
    const url = request.url ?? ''
    const tracked: TrackedResponse = { url, hasParsedHeaders: false, heldSince: 0 }
    let timer: ReturnType<typeof setTimeout> | undefined
    this._responses.set(id, tracked)
    response.once('close', () => {
      clearTimeout(timer)
      this._responses.delete(id)
    })
    response.setHeader(ID_HEADER, id)

    const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse
    const write = response.write.bind(response) as (...args: unknown[]) => boolean
    const end = response.end.bind(response) as (...args: unknown[]) => ServerResponse
    let isScript = false
    const check = (status: number, type: unknown) => {
      if (!isScriptAnswer(type) && status < 400) return
      isScript = true
      response.removeHeader('Content-Length')
    }

    // The files of the public directory have their headers in `writeHead()`.
    response.writeHead = (status: number, ...rest: unknown[]) => {
      const headers = rest.find((value): value is OutgoingHttpHeaders => typeof value === 'object' && value !== null && !Array.isArray(value)) ?? {}
      const nameOf = (wanted: string) => Object.keys(headers).find((name) => name.toLowerCase() === wanted) ?? wanted
      check(status, headers[nameOf('content-type')] ?? response.getHeader('Content-Type'))
      if (isScript) Reflect.deleteProperty(headers, nameOf('content-length'))
      return writeHead(status, ...rest)
    }

    response.end = ((...args: unknown[]) => {
      if (!response.headersSent) check(response.statusCode, response.getHeader('Content-Type'))
      if (!isScript || tracked.hasParsedHeaders) return end(...args)
      const callback = args.find((value) => typeof value === 'function')
      const [chunk, encoding = 'utf8'] = args.filter((value) => value !== callback)
      if (chunk !== undefined && chunk !== null) write(chunk, encoding)
      // Without a body, `end()` sends `Content-Length: 0`.
      if (!response.headersSent) response.flushHeaders()
      tracked.end = () => {
        clearTimeout(timer)
        tracked.end = undefined
        end(callback)
      }
      tracked.heldSince = performance.now()
      timer = setTimeout(tracked.end, this._isWatching ? REPORT_TIMEOUT : UNWATCHED_DELAY)
      this._endUnreported(url)
      setTimeout(() => this._endUnreported(url), REQUEST_REPORT_DELAY + 1)
      return response
    }) as ServerResponse['end']
  }

  /** Get the reports of the windows and workers of an app. Call it before the first window opens. */
  async watch (browser: Browser, appOrigin: string): Promise<void> {
    await this._watchChildren(await browser.target().createCDPSession(), appOrigin)
    this._isWatching = true
  }

  /** Chrome stops each new window and worker until `_watchTarget()` lets it run, so it reports the first request too. */
  async _watchChildren (session: CDPSession, appOrigin: string): Promise<void> {
    // A window or a worker that ends also ends its workers.
    const endOf = (ended: CDPSession): void => {
      for (const [requestId, request] of this._requests) if (request.session === ended) this._finishRequest(requestId)
      const workers = this._workers.get(ended)
      this._workers.delete(ended)
      workers?.forEach(endOf)
    }
    session.on('sessiondetached', endOf)
    session.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
      const child = session.connection()?.session(sessionId)
      if (child) this._workers.get(session)?.add(child)
      // A shared Chrome also has the windows of other apps.
      const isOtherApp = targetInfo.url.startsWith('isolated-app://') && !targetInfo.url.startsWith(appOrigin)
      // The target can close before it answers.
      if (child) (isOtherApp ? release(child) : this._watchTarget(child, appOrigin)).catch(() => undefined)
    })
    await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  }

  /**
   * End the responses that must not wait for a report:
   * - `importScripts()` and a synchronous `XMLHttpRequest` stop their thread until the response ends, so Chrome cannot
   *   report the headers before that. Chrome does not lose these responses.
   * - Chrome keeps the connection of a request open for some seconds after its worker or frame is gone. It has only 6
   *   connections to the server, so the next load would wait.
   */
  _endUnreported (url: string): void {
    if (!this._isWatching) return
    const requests = [...this._requests.values()].filter((request) => request.url === url)
    if (requests.some((request) => request.isScript)) return
    const held = [...this._responses.values()].filter((response) => response.url === url && response.end)
    const now = performance.now()
    for (const response of held) {
      if (held.length <= requests.length || now - response.heldSince >= REQUEST_REPORT_DELAY) response.end?.()
    }
  }

  _finishRequest (requestId: string): void {
    const request = this._requests.get(requestId)
    if (!request) return
    this._requests.delete(requestId)
    this._endUnreported(request.url)
  }

  async _watchTarget (session: CDPSession, appOrigin: string): Promise<void> {
    this._workers.set(session, new Set())
    session.on('Network.requestWillBeSent', ({ requestId, request, type }) => {
      if (!request.url.startsWith(appOrigin)) return
      // A redirect keeps the ID.
      this._finishRequest(requestId)
      const url = request.url.slice(appOrigin.length - 1)
      this._requests.set(requestId, { url, session, isScript: type === 'Script' })
      this._endUnreported(url)
    })
    session.on('Network.loadingFailed', ({ requestId }) => this._finishRequest(requestId))
    session.on('Network.responseReceived', ({ requestId, response }) => {
      const id = Object.entries(response.headers).find(([name]) => name.toLowerCase() === ID_HEADER)?.[1]
      const tracked = id === undefined ? undefined : this._responses.get(id)
      if (tracked) {
        tracked.hasParsedHeaders = true
        tracked.end?.()
      }
      this._finishRequest(requestId)
    })
    await Promise.all([
      // Only the headers are needed, so Chrome does not keep the bodies.
      session.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }),
      this._watchChildren(session, appOrigin),
      session.send('Runtime.runIfWaitingForDebugger')
    ])
  }
}

async function release (session: CDPSession): Promise<void> {
  await session.send('Runtime.runIfWaitingForDebugger')
  await session.detach()
}
