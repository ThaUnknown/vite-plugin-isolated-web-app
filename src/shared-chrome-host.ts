// The process that owns a shared Chrome. Each client keeps its socket open while it uses its app. When the socket closes,
// also because the client was killed, the host uninstalls the app.
// Usage: node shared-chrome-host.js <address> <profile directory> <Chrome options as JSON> [detach]
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

import { ChromeProcess, errorMessage, type InstallOptions } from './chrome.ts'

import type { HostMessage } from './shared-chrome.ts'

/** The next test run starts faster if it finds Chrome. */
const IDLE_TIMEOUT = 10_000
const CHECK_INTERVAL = 5000
/** Chrome answers in some milliseconds, also on a busy computer. */
const ANSWER_TIMEOUT = 15_000

const [address, profileDir, options, detach] = process.argv.slice(2)
if (detach) {
  // Start again from a process that exits. Then the host is not in the process tree of the first client, and
  // `taskkill /T` for that client does not stop the Chrome of the other clients.
  spawn(process.execPath, [import.meta.filename, address, profileDir, options], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
} else {
  runHost()
}

function runHost (): void {
  const clients = new Set<Socket>()
  let starting: Promise<ChromeProcess> | undefined
  let isStopping = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const send = (socket: Socket, message: HostMessage) => {
    if (socket.writable) socket.write(`${JSON.stringify(message)}\n`)
  }
  const warn = (warning: string) => {
    for (const socket of clients) send(socket, { warning })
  }

  async function startChrome (): Promise<ChromeProcess> {
    const chrome = await ChromeProcess.start(JSON.parse(options), warn, profileDir)
    chrome.browser.once('disconnected', stop)
    killWhenHung(chrome).catch(stop)
    return chrome
  }

  /** A Chrome that hangs also stops its clients. Kill it: they fail at once, and new clients get a new Chrome. */
  async function killWhenHung ({ browser, session }: ChromeProcess): Promise<void> {
    while (browser.connected) {
      await delay(CHECK_INTERVAL)
      try {
        await session.send('Browser.getVersion', undefined, { timeout: ANSWER_TIMEOUT })
      } catch {
        browser.process()?.kill('SIGKILL')
      }
    }
  }

  async function serve (socket: Socket): Promise<void> {
    if (isStopping) {
      // The client tries again until this process has exited.
      socket.on('error', () => socket.destroy())
      socket.end()
      return
    }
    clients.add(socket)
    clearTimeout(idleTimer)
    const input = createInterface({ input: socket })
    // A client that was killed can end with an error. The app is then uninstalled too.
    socket.on('error', () => input.close())
    socket.on('close', () => input.close())
    const lines = input[Symbol.asyncIterator]()
    let idleTimeout = IDLE_TIMEOUT
    try {
      const { value, done } = await lines.next()
      if (done) return
      const app = JSON.parse(value) as InstallOptions
      starting ??= startChrome()
      // The next client must not get the error of this start.
      starting.catch(() => { idleTimeout = 0 })
      const chrome = await starting
      await chrome.install(app)
      send(socket, { browserWSEndpoint: chrome.browser.wsEndpoint() })
      await lines.next()
      await chrome.uninstall(app.appOrigin)
    } catch (error) {
      send(socket, { error: errorMessage(error) })
    } finally {
      socket.end()
      clients.delete(socket)
      if (clients.size === 0) idleTimer = setTimeout(stop, idleTimeout)
    }
  }

  async function stop (): Promise<void> {
    if (isStopping) return
    isStopping = true
    clearTimeout(idleTimer)
    for (const socket of clients) socket.end()
    // The clients already have the error of a Chrome that did not start.
    const chrome = await starting?.catch(() => undefined)
    await chrome?.close()
    // Keep the address until here: the next host uses the same profile.
    server.close()
    process.exit()
  }

  // The client ends its side first and waits until its app is uninstalled.
  const server = createServer({ allowHalfOpen: true }, serve)
  server.on('error', (error: Error & { code?: string }) => {
    // Another host has the address.
    if (error.code !== 'EADDRINUSE' || process.platform === 'win32') process.exit()
    // On Linux and macOS, the socket file of a killed host stays.
    connect(address)
      .once('connect', () => process.exit())
      .once('error', () => {
        rmSync(address, { force: true })
        server.listen(address)
      })
  })
  // The client can exit before it connects.
  server.once('listening', () => { idleTimer = setTimeout(stop, IDLE_TIMEOUT) })
  server.listen(address)
}
