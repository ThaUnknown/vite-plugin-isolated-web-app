import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { styleText } from 'node:util'

import { signedWebBundle, type BundleOptions } from './bundle.ts'
import { errorMessage, IsolatedWebAppChrome, type ChromeOptions } from './chrome.ts'
import { createManifestRules, DEFAULT_ICON, MANIFEST_PATH, type WebAppManifest } from './manifest.ts'
import { ScriptResponses } from './script-responses.ts'
import {
  BOOTSTRAP_PATH,
  createBootstrapScript,
  INLINE_SCRIPT_PREFIX,
  moveInlineScripts,
  replaceOrThrow,
  rewriteHtmlResponse
} from './vitest-compat.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Plugin, ViteDevServer } from 'vite'
import type { ViteUserConfig } from 'vitest/config'

export const PLUGIN_NAME = 'isolated-web-app'

export interface IsolatedWebAppOptions {
  /** Merged over the default manifest. Without it, the plugin uses `.well-known/manifest.webmanifest` in the public directory. */
  manifest?: WebAppManifest
  /** Pack the `vite build` output into a signed web bundle. */
  bundle?: BundleOptions
  chrome?: ChromeOptions
}

export interface IsolatedWebAppPluginApi {
  chrome?: ChromeOptions
  scriptResponses: ScriptResponses
}

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin'
}
const IMAGE_PATH = /\.(png|svg|webp|ico|jpe?g|gif|avif)$/i

// Vite picks the next free port if the configured port is in use.
const serverPort = (server: ViteDevServer) => (server.httpServer?.address() as AddressInfo | null)?.port

function listFiles (directory: string): string[] {
  if (!directory || !existsSync(directory)) return []
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((file) => statSync(join(directory, file)).isFile())
    .map((file) => file.replaceAll('\\', '/'))
}

/** For Vitest, use it with `isolatedWebAppProvider()`. */
export function isolatedWebApp (options: IsolatedWebAppOptions = {}): Array<Plugin<IsolatedWebAppPluginApi>> {
  const isVitest = Boolean(process.env.VITEST)
  const scriptResponses = new ScriptResponses()
  const inlineScripts = new Map<string, string>()
  let publicDir = ''
  const manifestRules = createManifestRules(options.manifest, () => publicDir)
  let devServer: ViteDevServer | undefined
  let open: boolean | string = true
  const devServerPort = () => devServer && serverPort(devServer)

  function serveManifestFiles (path: string, response: ServerResponse): boolean {
    const manifest = path === MANIFEST_PATH ? manifestRules.generatedManifest() : undefined
    if (manifest !== undefined) {
      response.setHeader('Content-Type', 'application/manifest+json')
      response.end(manifest)
      return true
    }
    if (IMAGE_PATH.test(path) && manifestRules.missingIconPaths().includes(path)) {
      response.setHeader('Content-Type', 'image/png')
      response.end(DEFAULT_ICON)
      return true
    }
    return false
  }

  function handleRequest (request: IncomingMessage, response: ServerResponse, next: () => void) {
    scriptResponses.track(request, response)
    const path = (request.url ?? '').split('?')[0]
    if (serveManifestFiles(path, response)) return
    if (!isVitest) return next()
    if (path === BOOTSTRAP_PATH) {
      response.setHeader('Content-Type', 'text/javascript')
      return response.end(createBootstrapScript(`http://localhost:${devServerPort()}`))
    }
    if (path.startsWith(INLINE_SCRIPT_PREFIX)) {
      const script = inlineScripts.get(path.slice(INLINE_SCRIPT_PREFIX.length, -'.js'.length))
      if (script === undefined) {
        response.statusCode = 404
        return response.end()
      }
      response.setHeader('Content-Type', 'text/javascript')
      return response.end(script)
    }
    rewriteHtmlResponse(response, (html) => moveInlineScripts(html, inlineScripts))
    next()
  }

  const mainPlugin: Plugin<IsolatedWebAppPluginApi> = {
    name: PLUGIN_NAME,
    enforce: 'pre',
    api: { chrome: options.chrome, scriptResponses },

    async config (config, { command }) {
      open = config.server?.open ?? true
      const browser = isVitest ? config.test?.browser : undefined
      return {
        ...(browser?.enabled ? { test: { browser: await browserDefaults(browser) } } : {}),
        server: {
          headers: ISOLATION_HEADERS,
          // The error overlay sets `innerHTML`, which Trusted Types block. Vitest turns HMR off.
          // `openBrowser` opens the app instead of a normal tab, also after a restart.
          ...(isVitest ? {} : { hmr: { overlay: false }, open: false })
        },
        ...(command === 'build' ? { build: { copyPublicDir: false } } : {})
      }
    },

    configResolved (config) {
      publicDir = config.publicDir
    },

    // Vite copies the public directory too late for the signed web bundle.
    generateBundle () {
      const manifest = manifestRules.generatedManifest()
      for (const file of listFiles(publicDir)) {
        if (`/${file}` === MANIFEST_PATH && manifest !== undefined) continue
        this.emitFile({ type: 'asset', fileName: file, source: readFileSync(join(publicDir, file)) })
      }
      if (manifest !== undefined) this.emitFile({ type: 'asset', fileName: MANIFEST_PATH.slice(1), source: manifest })
      for (const path of manifestRules.missingIconPaths()) {
        this.emitFile({ type: 'asset', fileName: path.slice(1), source: DEFAULT_ICON })
      }
    },

    configureServer (server) {
      devServer = server
      // Run before the Vitest page middlewares.
      server.middlewares.stack.unshift({ route: '', handle: handleRequest })
      if (!isVitest) openAppWithServer(server, options.chrome, open, scriptResponses)
    },

    // In an IWA, `location.host` is the app ID, so point the WebSocket clients at localhost.
    transform (code, id) {
      const path = id.replaceAll('\\', '/')
      const port = devServerPort()
      if (isVitest && path.includes('/@vitest/browser/dist/client.js')) {
        return replaceOrThrow(
          code,
          'const HOST = [location.hostname, PORT].filter(Boolean).join(":");',
          `const HOST = ${JSON.stringify(`localhost:${port}`)};`,
          '@vitest/browser'
        )
      }
      if (path.includes('/vite/dist/client/client.mjs')) {
        // Runs before `vite:client-inject` replaces the placeholders.
        const withHost = replaceOrThrow(code, '__HMR_HOSTNAME__', '"localhost"', 'vite')
        return replaceOrThrow(withHost, '__HMR_PORT__', JSON.stringify(String(port)), 'vite')
      }
    }
  }
  return options.bundle ? [mainPlugin, signedWebBundle(options.bundle)] : [mainPlugin]
}

type BrowserConfig = NonNullable<NonNullable<ViteUserConfig['test']>['browser']>

/** Vitest browser mode needs a provider and an instance. A project can still set its own. */
async function browserDefaults ({ provider, instances }: BrowserConfig): Promise<BrowserConfig> {
  // Projects without Vitest do not have `@vitest/browser`.
  const { isolatedWebAppProvider } = await import('./provider.ts')
  return {
    ...(provider ? {} : { provider: isolatedWebAppProvider() }),
    ...(instances?.length ? {} : { instances: [{ browser: 'chrome' }] })
  }
}

function openAppWithServer (server: ViteDevServer, chromeOptions: ChromeOptions | undefined, open: boolean | string,
  scriptResponses: ScriptResponses): void {
  const httpServer = server.httpServer
  if (!httpServer) return
  const logger = server.config.logger
  const logOptions = { timestamp: true, environment: styleText(['gray', 'dim'], '(iwa)') }
  const warn = (message: string) => logger.warn(styleText('yellow', message), logOptions)
  const logError = (message: string) => logger.error(styleText('red', message), logOptions)
  const path = typeof open === 'string' ? open : undefined
  let chrome: Promise<IsolatedWebAppChrome> | undefined
  let serverClosed = false

  async function launchChrome (): Promise<IsolatedWebAppChrome> {
    const instance = await IsolatedWebAppChrome.launch(
      { headless: false, ...chromeOptions, devServerUrl: `http://localhost:${serverPort(server)}/` },
      warn
    )
    try {
      await scriptResponses.watch(instance._browser, instance.appOrigin)
      await instance.openWindow(path)
    } catch (error) {
      await instance.close()
      throw error
    }
    instance.onAppClosed(() => {
      if (serverClosed) return
      logger.info('app closed, stopping the server', logOptions)
      server.close()
    })
    logger.info(`  ${styleText('green', '➜')}  ${styleText('bold', 'IWA')}:     ${styleText('cyan', instance.appOrigin)}`)
    return instance
  }

  async function openApp (): Promise<void> {
    if (chrome) {
      await (await chrome).openWindow(path)
      return
    }
    chrome = launchChrome()
    try {
      await chrome
    } catch (error) {
      chrome = undefined
      throw error
    }
  }

  server.openBrowser = () => {
    openApp().catch((error: unknown) => logError(`cannot open the app: ${errorMessage(error)}`))
  }
  httpServer.once('listening', () => {
    if (open) server.openBrowser()
  })
  httpServer.once('close', () => {
    serverClosed = true
    chrome
      ?.then(
        (instance) => instance.close(),
        () => undefined
      )
      .catch((error: unknown) => logError(`cannot close Chrome: ${errorMessage(error)}`))
  })
}
