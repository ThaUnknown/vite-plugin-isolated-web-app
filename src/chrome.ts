import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Browser as BrowserName, detectBrowserPlatform, install, resolveBuildId } from '@puppeteer/browsers'
import puppeteer, { type Browser, type CDPSession, type Page, type Target } from 'puppeteer-core'
import { base32 } from 'rfc4648'
import { getBundleId } from 'wbn-sign'

export interface ChromeOptions {
  /** The default is `chrome`. Set `CHROME_PATH` to use a different binary. */
  browser?: 'chrome' | 'chrome-for-testing'
  headless?: boolean
  args?: string[]
  /** `chrome://flags` entries. Add `@<index>` to select an option. The default is `@1`. */
  flags?: string[]
}

type Warn = (message: string) => void

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

const PROFILE_PREFIX = 'iwa-chrome-profile-'
const PROFILE_PATTERN = new RegExp(`^${PROFILE_PREFIX}(\\d+)-`)
// Exists while the app is installed.
const APP_FILE = 'isolated-web-app.json'
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const

async function resolveExecutable (browser: ChromeOptions['browser']): Promise<{ executablePath: string } | { channel: 'chrome' }> {
  if (browser !== 'chrome-for-testing') {
    return process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
  }
  const platform = detectBrowserPlatform()
  if (!platform) throw new Error(`Chrome for Testing does not support this platform: ${process.platform} ${process.arch}`)
  const cacheDir = process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), '.cache', 'puppeteer')
  const buildId = await resolveBuildId(BrowserName.CHROME, platform, 'stable')
  const installed = await install({ browser: BrowserName.CHROME, buildId, cacheDir })
  return { executablePath: installed.executablePath }
}

async function startChrome (profileDir: string, options: ChromeOptions): Promise<{ browser: Browser, session: CDPSession }> {
  const browser = await puppeteer.launch({
    ...(await resolveExecutable(options.browser)),
    headless: options.headless ?? true,
    userDataDir: profileDir,
    // `--no-startup-window` keeps Chrome running after the app closes, so that `close()` can uninstall it.
    waitForInitialPage: false,
    // `closeOnSignal` uninstalls the app first.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      '--enable-features=IsolatedWebApps,IsolatedWebAppDevMode',
      // Enables the `PWA` CDP domain.
      '--enable-devtools-pwa-handler',
      '--no-startup-window',
      ...(options.args ?? [])
    ]
  })
  return { browser, session: await browser.target().createCDPSession() }
}

// Uninstall also removes the OS integration, such as the Start Menu shortcut.
async function uninstall (session: CDPSession, appOrigin: string, warn: Warn): Promise<boolean> {
  try {
    await session.send('PWA.uninstall', { manifestId: appOrigin })
    return true
  } catch (error) {
    warn(`cannot uninstall ${appOrigin}: ${errorMessage(error)}`)
    return false
  }
}

async function uninstallWithNewChrome (profileDir: string, appOrigin: string, options: ChromeOptions, warn: Warn): Promise<boolean> {
  let browser: Browser | undefined
  try {
    const chrome = await startChrome(profileDir, { ...options, headless: true })
    browser = chrome.browser
    return await uninstall(chrome.session, appOrigin, warn)
  } catch (error) {
    warn(`cannot start Chrome to uninstall ${appOrigin}: ${errorMessage(error)}`)
    return false
  } finally {
    await browser?.close()
  }
}

// 0x00 0x00 0x02 is the dev mode type. See https://github.com/WICG/isolated-web-apps/blob/main/Scheme.md.
function createDevModeProxyOrigin (): string {
  const id = base32.stringify(Buffer.concat([randomBytes(32), Buffer.from([0x00, 0x00, 0x02])]), { pad: false })
  return `isolated-app://${id.toLowerCase()}/`
}

// Windows keeps the files of an exited Chrome locked for a moment. `rmSync` does not retry on `EPERM`.
async function removeProfile (profileDir: string, warn: Warn): Promise<void> {
  try {
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch (error) {
    warn(`cannot remove the Chrome profile ${profileDir}: ${errorMessage(error)}`)
  }
}

function isProcessRunning (pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists, but it belongs to a different user.
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

async function cleanUpOrphanedProfiles (options: ChromeOptions, warn: Warn): Promise<void> {
  for (const name of readdirSync(tmpdir())) {
    const owner = PROFILE_PATTERN.exec(name)?.[1]
    if (!owner || isProcessRunning(Number(owner))) continue
    const profileDir = join(tmpdir(), name)
    const appFile = join(profileDir, APP_FILE)
    if (existsSync(appFile)) {
      const { appOrigin } = JSON.parse(readFileSync(appFile, 'utf8')) as { appOrigin: string }
      if (!(await uninstallWithNewChrome(profileDir, appOrigin, options, warn))) continue
    }
    await removeProfile(profileDir, warn)
  }
}

function writeFlags (profileDir: string, flags: string[]): void {
  const experiments = flags.map((flag) => (flag.includes('@') ? flag : `${flag}@1`))
  writeFileSync(join(profileDir, 'Local State'), JSON.stringify({ browser: { enabled_labs_experiments: experiments } }))
}

// Headless Chrome reports app windows as `page`, headed Chrome as `other`.
const isWindowOf = (appOrigin: string, target: Target) =>
  ['page', 'other'].includes(target.type()) && target.url().startsWith(appOrigin)

type AppSource = { devServerUrl: string } | { bundleFile: string }

export class IsolatedWebAppChrome {
  appOrigin: string
  _browser: Browser
  _session: CDPSession
  _profileDir: string
  _options: ChromeOptions
  _warn: Warn
  _closing?: Promise<void>

  constructor (
    appOrigin: string,
    browser: Browser,
    session: CDPSession,
    profileDir: string,
    options: ChromeOptions,
    warn: Warn
  ) {
    this.appOrigin = appOrigin
    this._browser = browser
    this._session = session
    this._profileDir = profileDir
    this._options = options
    this._warn = warn
    for (const signal of Object.keys(SIGNAL_EXIT_CODES)) process.once(signal, this._closeOnSignal)
  }

  static async launch (options: ChromeOptions & AppSource, warn: Warn): Promise<IsolatedWebAppChrome> {
    const [appOrigin, installUrl] =
      'bundleFile' in options
        ? [`isolated-app://${getBundleId(readFileSync(options.bundleFile))}/`, pathToFileURL(options.bundleFile).href]
        : [createDevModeProxyOrigin(), options.devServerUrl]
    await cleanUpOrphanedProfiles(options, warn)
    const profileDir = mkdtempSync(join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`))
    let started: Awaited<ReturnType<typeof startChrome>>
    try {
      if (options.flags?.length) writeFlags(profileDir, options.flags)
      started = await startChrome(profileDir, options)
    } catch (error) {
      await removeProfile(profileDir, warn)
      throw error
    }
    const chrome = new IsolatedWebAppChrome(appOrigin, started.browser, started.session, profileDir, options, warn)
    try {
      await chrome._session.send('PWA.install', { manifestId: appOrigin, installUrlOrBundleUrl: installUrl })
      writeFileSync(join(profileDir, APP_FILE), JSON.stringify({ appOrigin: chrome.appOrigin }))
    } catch (error) {
      await chrome.close()
      throw error
    }
    return chrome
  }

  async openWindow (path?: string): Promise<Page> {
    const url = path === undefined ? undefined : new URL(path, this.appOrigin).href
    const target = this._browser.waitForTarget((candidate) => isWindowOf(url ?? this.appOrigin, candidate), {
      timeout: 30_000
    })
    await this._session.send('PWA.launch', { manifestId: this.appOrigin, ...(url ? { url } : {}) })
    return await (await target).asPage()
  }

  /** A reload keeps the same target, so it does not count as a close. */
  onAppClosed (onClosed: () => void): void {
    const notify = () => {
      this._browser.off('targetdestroyed', checkWindows)
      this._browser.off('disconnected', notify)
      onClosed()
    }
    const checkWindows = () => {
      if (!this._browser.targets().some((target) => isWindowOf(this.appOrigin, target))) notify()
    }
    this._browser.on('targetdestroyed', checkWindows)
    this._browser.once('disconnected', notify)
  }

  close (): Promise<void> {
    this._closing ??= this._uninstallAndClose()
    return this._closing
  }

  async _uninstallAndClose (): Promise<void> {
    for (const signal of Object.keys(SIGNAL_EXIT_CODES)) process.off(signal, this._closeOnSignal)
    const installed = existsSync(join(this._profileDir, APP_FILE))
    let uninstalled = !installed
    if (this._browser.connected) {
      if (installed) uninstalled = await uninstall(this._session, this.appOrigin, this._warn)
      await this._browser.close()
    }
    // Chrome exited before the uninstall, for example after a crash.
    if (!uninstalled) uninstalled = await uninstallWithNewChrome(this._profileDir, this.appOrigin, this._options, this._warn)
    if (uninstalled) await removeProfile(this._profileDir, this._warn)
  }

  // If another listener handles the signal, for example Vitest, that listener ends the process.
  _closeOnSignal = (signal: keyof typeof SIGNAL_EXIT_CODES): void => {
    this.close().finally(() => {
      if (process.listenerCount(signal) === 0) process.exit(SIGNAL_EXIT_CODES[signal])
    })
  }
}
