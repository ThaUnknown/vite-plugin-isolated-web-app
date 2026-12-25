import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { styleText } from 'node:util'

import { defineBrowserProvider, resolveScreenshotPath } from '@vitest/browser'

import { IsolatedWebAppChrome, type ChromeOptions } from './chrome.ts'
import { PLUGIN_NAME, type IsolatedWebAppPluginApi } from './plugin.ts'
import { IMPORT_MAP_PROBE_HASH } from './vitest-compat.ts'

import type { Page } from 'puppeteer-core'
import type { BrowserCommandContext, BrowserProvider, BrowserProviderOption, TestProject } from 'vitest/node'

interface ProviderContext extends Record<string, unknown> { page: Page }

// Match the `withLabel()` format of Vitest, which Vitest does not export.
const withLabel = (color: 'red' | 'yellow', message: string) =>
  `${styleText(['bold', 'black', color === 'red' ? 'bgRed' : 'bgYellow'], ' IWA ')} ${styleText(color, message)}`

// The internal `__vitest_*` commands are not in `BrowserCommands`.
type RegisterInternalCommand = (
  name: string,
  command: (context: BrowserCommandContext & ProviderContext, ...args: any[]) => Promise<unknown>,
) => void

class IsolatedWebAppProvider implements BrowserProvider {
  name = 'isolated-web-app'
  supportsParallelism = false
  _project: TestProject
  _chromeOptions: ChromeOptions
  _plugin?: IsolatedWebAppPluginApi
  _chrome?: Promise<IsolatedWebAppChrome>
  _pages = new Map<string, Page>()

  constructor (project: TestProject, options: ChromeOptions) {
    this._project = project
    const browser = project.browser
    if (!browser) throw new Error('The isolated-web-app provider needs Vitest browser mode.')
    this._plugin = browser.vite.config.plugins.find((candidate) => candidate.name === PLUGIN_NAME)?.api as IsolatedWebAppPluginApi | undefined
    this._chromeOptions = { ...this._plugin?.chrome, ...options }

    const registerCommand = browser.registerCommand.bind(browser) as unknown as RegisterInternalCommand

    registerCommand('__vitest_viewport', async ({ page }, size: { width: number, height: number }) => {
      await page.setViewport(size)
    })

    // Other built-in commands, such as `userEvent`, are not supported.
    registerCommand(
      '__vitest_takeScreenshot',
      async (context, name: string, options: { path?: string, save?: boolean, element?: unknown }) => {
        if (options.element) throw new Error('The isolated-web-app provider cannot take screenshots of an element.')
        if (!context.testPath) throw new Error('The isolated-web-app provider cannot take a screenshot without a test path.')
        const path = resolveScreenshotPath(context.testPath, name, context.project.config, options.path)
        if (options.save) await mkdir(dirname(path), { recursive: true })
        // Tests run in the Vitest iframe.
        const frame = (await context.page.$('iframe[data-vitest]')) ?? context.page
        const buffer = await frame.screenshot({ ...(options.save ? { path } : {}) })
        return { buffer: Buffer.from(buffer), path }
      }
    )
  }

  getCommandsContext (sessionId: string): ProviderContext {
    const page = this._pages.get(sessionId)
    if (!page) throw new Error(`The isolated-web-app provider has no page for session ${sessionId}.`)
    return { page }
  }

  async openPage (sessionId: string, url: string): Promise<void> {
    const devServerUrl = new URL(url)
    this._chrome ??= this._launchChrome(`${devServerUrl.origin}/`)
    const chrome = await this._chrome
    await this._pages.get(sessionId)?.close()
    const page = await chrome.openWindow(devServerUrl.pathname + devServerUrl.search)
    await this._reportErrorsUntilConnected(page)
    this._pages.set(sessionId, page)
  }

  async _launchChrome (devServerUrl: string): Promise<IsolatedWebAppChrome> {
    const chrome = await IsolatedWebAppChrome.launch(
      { ...this._chromeOptions, headless: this._project.config.browser.headless, devServerUrl },
      (message) => this._project.vitest.logger.warn(withLabel('yellow', message))
    )
    await this._plugin?.scriptResponses.watch(chrome._browser, chrome.appOrigin)
    return chrome
  }

  /** Vitest reports browser errors only after its client connects. */
  async _reportErrorsUntilConnected (page: Page): Promise<void> {
    const logger = this._project.vitest.logger
    let connected = false
    const session = await page.createCDPSession()
    session.on('Network.webSocketCreated', (event) => {
      if (event.url.includes('/__vitest_browser_api__')) connected = true
    })
    await session.send('Network.enable')
    page.on('console', (message) => {
      // Expected: the CSP blocks the import map probe of Vitest.
      const isImportMapProbe = message.text().includes(IMPORT_MAP_PROBE_HASH)
      if (!connected && message.type() === 'error' && !isImportMapProbe) {
        logger.error(withLabel('red', message.text()))
      }
    })
    page.on('pageerror', (error) => {
      if (!connected) logger.error(withLabel('red', String(error)))
    })
  }

  async close (): Promise<void> {
    const chrome = this._chrome
    this._chrome = undefined
    await (await chrome)?.close()
  }
}

/** Use with the `isolatedWebApp()` plugin. `options` override its `chrome` options. */
export function isolatedWebAppProvider (options: ChromeOptions = {}): BrowserProviderOption {
  return defineBrowserProvider({
    name: 'isolated-web-app',
    options,
    providerFactory: (project) => new IsolatedWebAppProvider(project, options)
  })
}
