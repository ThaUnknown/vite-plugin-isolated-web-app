import { spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { homedir, tmpdir, userInfo } from 'node:os'
import { extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import puppeteer, { type Browser, type CDPSession } from 'puppeteer-core'

import type { ChromeOptions, InstallOptions, Warn } from './chrome.ts'

// Change it when the messages change: processes with different versions of this package can run at the same time.
const PROTOCOL_VERSION = 1
const START_TIMEOUT = 60_000
const HOST_RETRY_INTERVAL = 5000

/** A message of the host is one line of JSON. The first line of a client is its `InstallOptions`. */
export type HostMessage = { browserWSEndpoint: string } | { warning: string } | { error: string }

interface SharedChrome {
  browser: Browser
  session: CDPSession
  /** Uninstall the app. The host closes Chrome when no app is left. */
  release: () => Promise<void>
}

/** The options that select a Chrome. Processes with equal options share it. */
function chromeOptionsOf ({ browser = 'chrome', args = [], flags = [], presets = [] }: ChromeOptions): ChromeOptions {
  return { browser, args, flags, presets }
}

/** The address of the host and the profile of its Chrome. Equal options give the same profile in each run. */
function sharedPaths (options: ChromeOptions): { address: string, profileDir: string } {
  const id = hash('sha256', JSON.stringify([PROTOCOL_VERSION, userInfo().username, process.env.CHROME_PATH, options]), 'hex').slice(0, 16)
  // Other users cannot write to this directory, so the address always belongs to a host of this user.
  const directory = join(homedir(), '.cache', 'vite-plugin-isolated-web-app')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\iwa-chrome-${id}` : join(directory, `${id}.sock`)
  return { address, profileDir: join(directory, `profile-${id}`) }
}

function startHost (address: string, profileDir: string, options: ChromeOptions): void {
  const file = fileURLToPath(new URL(`./shared-chrome-host${extname(new URL(import.meta.url).pathname)}`, import.meta.url))
  spawn(process.execPath, [file, address, profileDir, JSON.stringify(options), 'detach'], {
    cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true
  }).unref()
}

/** Return `undefined` if no host listens. */
async function connectToHost (address: string): Promise<Socket | undefined> {
  const socket = connect(address)
  try {
    await once(socket, 'connect')
    return socket
  } catch {
    return undefined
  }
}

/** Install the app. Return `undefined` if the host stops at this moment. */
async function requestInstall (socket: Socket, app: InstallOptions, warn: Warn): Promise<string | undefined> {
  const lines = createInterface({ input: socket })
  const closed = once(lines, 'close').then(() => undefined)
  // The 'close' event of the socket follows.
  socket.on('error', () => lines.close())
  const reply = new Promise<string>((resolve, reject) => {
    lines.on('line', (line) => {
      const message = JSON.parse(line) as HostMessage
      if ('warning' in message) warn(message.warning)
      else if ('error' in message) reject(new Error(message.error))
      else resolve(message.browserWSEndpoint)
    })
  })
  socket.write(`${JSON.stringify(app)}\n`)
  return await Promise.race([reply, closed])
}

export async function connectToSharedChrome (app: InstallOptions, options: ChromeOptions, warn: Warn): Promise<SharedChrome> {
  const chromeOptions = chromeOptionsOf(options)
  const { address, profileDir } = sharedPaths(chromeOptions)
  const deadline = Date.now() + START_TIMEOUT
  let nextStart = 0
  while (Date.now() < deadline) {
    const socket = await connectToHost(address)
    const browserWSEndpoint = socket && await requestInstall(socket, app, warn)
    if (socket && browserWSEndpoint) return await connectToApp(socket, browserWSEndpoint, app.appOrigin)
    // If two processes start a host, the second host exits.
    if (!socket && Date.now() >= nextStart) {
      startHost(address, profileDir, chromeOptions)
      nextStart = Date.now() + HOST_RETRY_INTERVAL
    }
    await delay(50)
  }
  throw new Error(`The shared Chrome did not start in ${START_TIMEOUT / 1000} s.`)
}

async function connectToApp (socket: Socket, browserWSEndpoint: string, appOrigin: string): Promise<SharedChrome> {
  const release = async (browser?: Browser) => {
    await browser?.disconnect()
    if (socket.closed) return
    socket.end()
    await once(socket, 'close')
  }
  try {
    const browser = await puppeteer.connect({
      browserWSEndpoint,
      // A connection stops each new worker of the pages that it knows until it answers. A busy process must not stop the
      // workers of the other apps.
      targetFilter: (target) => !target.url().startsWith('isolated-app://') || target.url().startsWith(appOrigin)
    })
    return { browser, session: await browser.target().createCDPSession(), release: () => release(browser) }
  } catch (error) {
    await release()
    throw error
  }
}
