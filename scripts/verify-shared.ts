// Check that processes with `shared: true` use one Chrome and do not disturb each other.
import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

import puppeteer from 'puppeteer-core'
import { createServer, type Plugin } from 'vite'

import { IsolatedWebAppChrome, type ChromeOptions } from '../src/chrome.ts'
import { isolatedWebApp } from '../src/index.ts'

declare const TCPServerSocket: new (address: string) => { opened: Promise<{ localPort: number }>, close: () => Promise<void> }
declare const trustedTypes: { createPolicy: (name: string, rules: { createScriptURL: (url: string) => string }) => { createScriptURL: (url: string) => string } }

const CLIENTS = 3
const BLOCK_TIME = 6000
const WORKER_PATH = '/verify-shared-worker.js'
const chromeOptions: ChromeOptions = {
  shared: true,
  presets: ['no-gpu', 'no-background', 'no-zygote'],
  permissions: ['localNetwork', 'loopbackNetwork'],
  // The check has its own Chrome and its own profile.
  args: ['--verify-shared']
}

const workerScript: Plugin = {
  name: 'verify-shared-worker',
  configureServer (server) {
    server.middlewares.use(WORKER_PATH, (_request, response) => {
      response.setHeader('Content-Type', 'text/javascript')
      response.end('postMessage("started")')
    })
  }
}

if (process.send) await runClient(process.send.bind(process))
else await runChecks()

async function runClient (send: (message: unknown) => void): Promise<void> {
  const features = ['direct-sockets', 'local-network', 'loopback-network']
  const server = await createServer({
    configFile: false,
    logLevel: 'error',
    server: { open: false },
    plugins: [workerScript, isolatedWebApp({ manifest: { permissions_policy: Object.fromEntries(features.map((name) => [name, ['self']])) } })]
  })
  await server.listen()
  const devServerUrl = server.resolvedUrls?.local[0]
  if (!devServerUrl) throw new Error('The dev server has no URL.')
  const chrome = await IsolatedWebAppChrome.launch({ ...chromeOptions, devServerUrl }, console.warn)
  const page = await chrome.openWindow()
  const commands = {
    openSocket: () => page.evaluate(async () => {
      const socket = new TCPServerSocket('127.0.0.1')
      const { localPort } = await socket.opened
      await socket.close()
      return localPort > 0
    }),
    permission: () => page.evaluate(async () => (await navigator.permissions.query({ name: 'loopback-network' as PermissionName })).state),
    startWorker: () => page.evaluate(async (path) => {
      const policy = trustedTypes.createPolicy('verify-shared', { createScriptURL: (url) => url })
      const start = performance.now()
      // Chrome sometimes loses the script of a worker in dev mode. Try again.
      for (let started = false; !started;) {
        const worker = new Worker(policy.createScriptURL(path))
        started = await new Promise((resolve) => {
          worker.onmessage = () => resolve(true)
          setTimeout(resolve, 200, false)
        })
        worker.terminate()
      }
      return performance.now() - start
    }, WORKER_PATH),
    block: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BLOCK_TIME) },
    close: async () => { await chrome.close(); await server.close() }
  }
  process.on('message', async (name: keyof typeof commands) => {
    send({ result: await commands[name]() })
    if (name === 'close') process.disconnect?.()
  })
  send({ endpoint: chrome._browser.wsEndpoint(), appOrigin: chrome.appOrigin })
}

async function ask (client: ChildProcess, command: string): Promise<unknown> {
  client.send(command)
  const [{ result }] = await once(client, 'message')
  return result
}

function check (pass: boolean, name: string): void {
  console.log(`${pass ? 'ok    ' : 'FAILED'} ${name}`)
  if (!pass) process.exitCode = 1
}

async function runChecks (): Promise<void> {
  const clients = Array.from({ length: CLIENTS }, () => fork(import.meta.filename))
  const started = await Promise.all(clients.map(async (client) => (await once(client, 'message'))[0] as { endpoint: string, appOrigin: string }))
  const endpoint = started[0].endpoint
  check(new Set(started.map((client) => client.endpoint)).size === 1, `${CLIENTS} processes that start together use one Chrome`)

  const sockets = await Promise.all(clients.map((client) => ask(client, 'openSocket')))
  check(sockets.every((opened) => opened === true), 'each app has its permissions')

  const browser = await puppeteer.connect({ browserWSEndpoint: endpoint })
  const hasApp = (index: number) => browser.targets().some((target) => target.url().startsWith(started[index].appOrigin))
  // Chrome closes the window a moment after the uninstall.
  const waitUntilGone = async (index: number) => {
    for (let tries = 0; tries < 50 && hasApp(index); tries++) await delay(100)
    return !hasApp(index)
  }
  const blocked = ask(clients[1], 'block')
  await delay(300)
  const time = await ask(clients[0], 'startWorker') as number
  check(time < BLOCK_TIME / 2, `a busy process does not stop the workers of another app (${Math.round(time)} ms)`)
  await blocked

  await ask(clients[1], 'close')
  check(await waitUntilGone(1), 'close() uninstalls the app')
  check(await ask(clients[0], 'permission') === 'granted', 'the other apps keep their permissions')

  clients[2].kill('SIGKILL')
  await once(clients[2], 'exit')
  check(await waitUntilGone(2), 'the app of a killed process is uninstalled')
  check(await ask(clients[0], 'openSocket') === true, 'the last app still works')

  await ask(clients[0], 'close')
  for (let tries = 0; tries < 200 && browser.connected; tries++) await delay(100)
  check(!browser.connected, 'Chrome closes after the last process')
}
