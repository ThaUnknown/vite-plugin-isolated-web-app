import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { Browser as BrowserName, detectBrowserPlatform, install, resolveBuildId } from '@puppeteer/browsers'
import puppeteer, { type Browser, type CDPSession, type Page, type Protocol, type Target } from 'puppeteer-core'
import { base32 } from 'rfc4648'
import { getBundleId } from 'wbn-sign'

import { connectToSharedChrome } from './shared-chrome.ts'

/** Switches that turn off parts of Chrome that most tests do not need. */
const PRESETS = {
  /** Without the GPU and its software replacement. WebGL and WebGPU do not work. */
  'no-gpu': ['--disable-gpu', '--disable-software-rasterizer'],
  /** Without the spare renderer process, the downloads of components, and the requests to Google Search and AI Mode at the start. */
  'no-background': [
    '--disable-component-update', '--disable-domain-reliability', '--no-pings',
    '--disable-features=SpareRendererForSitePerProcess,PreconnectToSearch,AimEnabled'
  ],
  /** Without the zygote processes of Linux. Chrome accepts this only without its sandbox. */
  'no-zygote': process.platform === 'linux' ? ['--no-zygote', '--no-sandbox'] : []
}

export type ChromePreset = keyof typeof PRESETS

export interface ChromeOptions {
  /** The default is `chrome`. Set `CHROME_PATH` to use a different binary. */
  browser?: 'chrome' | 'chrome-for-testing'
  headless?: boolean
  args?: string[]
  /** `chrome://flags` entries. Add `@<index>` to select an option. The default is `@1`. */
  flags?: string[]
  /** Parts of Chrome to turn off. */
  presets?: ChromePreset[]
  /** Permissions that the app gets without a prompt, for example `localNetwork`. */
  permissions?: Protocol.Browser.PermissionType[]
  /** Use one headless Chrome for all processes that have the same Chrome options. */
  shared?: boolean
}

export interface InstallOptions {
  appOrigin: string
  installUrl: string
  permissions?: Protocol.Browser.PermissionType[]
}

export type Warn = (message: string) => void

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

const PROFILE_PREFIX = 'iwa-chrome-profile-'
const PROFILE_PATTERN = new RegExp(`^${PROFILE_PREFIX}(\\d+)-`)
// Lists the installed apps.
const APPS_FILE = 'isolated-web-apps.json'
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
  const unknownPreset = options.presets?.find((preset) => !Object.hasOwn(PRESETS, preset))
  if (unknownPreset) throw new Error(`Unknown Chrome preset: ${unknownPreset}. Presets: ${Object.keys(PRESETS).join(', ')}`)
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
      // Without the warnings about unsupported switches.
      '--test-type',
      // "Search in Chrome" adds a system tray icon and a global keyboard shortcut, also in headless mode.
      '--disable-features=OmniboxEverywhere',
      ...(options.presets ?? []).flatMap((preset) => PRESETS[preset]),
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

/** Return the apps that are still installed. */
async function uninstallWithNewChrome (profileDir: string, appOrigins: string[], options: ChromeOptions, warn: Warn): Promise<string[]> {
  let browser: Browser | undefined
  const installed: string[] = []
  try {
    const chrome = await startChrome(profileDir, { ...options, headless: true })
    browser = chrome.browser
    for (const appOrigin of appOrigins) {
      if (!(await uninstall(chrome.session, appOrigin, warn))) installed.push(appOrigin)
    }
    return installed
  } catch (error) {
    warn(`cannot start Chrome to uninstall ${appOrigins.join(', ')}: ${errorMessage(error)}`)
    return appOrigins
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

const readApps = (profileDir: string): string[] => {
  const file = join(profileDir, APPS_FILE)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as string[] : []
}

/** A killed process leaves its Chrome, which locks the profile. */
async function closeOrphanedChrome (profileDir: string): Promise<void> {
  const portFile = join(profileDir, 'DevToolsActivePort')
  if (!existsSync(portFile)) return
  const [port, path] = readFileSync(portFile, 'utf8').split('\n')
  let browser: Browser
  try {
    browser = await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${port}${path}` })
  } catch {
    // Chrome does not run.
    return
  }
  await browser.close()
  const isLocked = () => readdirSync(profileDir).some((name) => name === 'lockfile' || name === 'SingletonLock')
  for (let tries = 0; tries < 100 && isLocked(); tries++) await delay(100)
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
    const appOrigins = readApps(profileDir)
    if (appOrigins.length > 0 && (await uninstallWithNewChrome(profileDir, appOrigins, options, warn)).length > 0) continue
    await removeProfile(profileDir, warn)
  }
}

function writeFlags (profileDir: string, flags: string[]): void {
  const experiments = flags.map((flag) => (flag.includes('@') ? flag : `${flag}@1`))
  const file = join(profileDir, 'Local State')
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as { browser?: object } : {}
  writeFileSync(file, JSON.stringify({ ...state, browser: { ...state.browser, enabled_labs_experiments: experiments } }))
}

// Headless Chrome reports app windows as `page`, headed Chrome as `other`.
const isWindowOf = (appOrigin: string, target: Target) =>
  ['page', 'other'].includes(target.type()) && target.url().startsWith(appOrigin)

type AppSource = { devServerUrl: string } | { bundleFile: string }

/** A Chrome process. It has its own temporary profile, or a profile that stays for the next start. */
export class ChromeProcess {
  browser: Browser
  session: CDPSession
  _profileDir: string
  _keepProfile: boolean
  _options: ChromeOptions
  _warn: Warn
  _appOrigins: Set<string>

  constructor (browser: Browser, session: CDPSession, profileDir: string, keepProfile: boolean, options: ChromeOptions, warn: Warn) {
    this.browser = browser
    this.session = session
    this._profileDir = profileDir
    this._keepProfile = keepProfile
    this._options = options
    this._warn = warn
    this._appOrigins = new Set(readApps(profileDir))
  }

  /** Only one process at a time can use a `lastingProfileDir`. */
  static async start (options: ChromeOptions, warn: Warn, lastingProfileDir?: string): Promise<ChromeProcess> {
    await cleanUpOrphanedProfiles(options, warn)
    const profileDir = lastingProfileDir ?? mkdtempSync(join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`))
    if (lastingProfileDir) {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 })
      await closeOrphanedChrome(profileDir)
      // Chrome does not delete all storage of an uninstalled app.
      await rm(join(profileDir, 'Default', 'Storage', 'ext'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    try {
      if (options.flags?.length) writeFlags(profileDir, options.flags)
      const { browser, session } = await startChrome(profileDir, options)
      const chrome = new ChromeProcess(browser, session, profileDir, lastingProfileDir !== undefined, options, warn)
      // The apps of a process that was killed.
      await chrome.uninstallAll()
      return chrome
    } catch (error) {
      // The next start gets a new profile, also if this one is damaged.
      await removeProfile(profileDir, warn)
      throw error
    }
  }

  async install ({ appOrigin, installUrl, permissions }: InstallOptions): Promise<void> {
    if (this._appOrigins.has(appOrigin)) throw new Error(`${appOrigin} is already installed in this Chrome`)
    await this.session.send('PWA.install', { manifestId: appOrigin, installUrlOrBundleUrl: installUrl })
    this._appOrigins.add(appOrigin)
    this._saveApps()
    // Chrome removes the permissions of all apps when the session that granted one of them ends.
    if (permissions?.length) {
      await this.session.send('Browser.grantPermissions', { origin: appOrigin.replace(/\/$/, ''), permissions })
    }
  }

  async uninstall (appOrigin: string): Promise<void> {
    if (!this.browser.connected || !(await uninstall(this.session, appOrigin, this._warn))) return
    this._appOrigins.delete(appOrigin)
    this._saveApps()
  }

  async uninstallAll (): Promise<void> {
    for (const appOrigin of this._appOrigins) await this.uninstall(appOrigin)
  }

  async close (): Promise<void> {
    await this.uninstallAll()
    if (this.browser.connected) await this.browser.close()
    // The next start uninstalls the apps that are left.
    if (this._keepProfile) return
    let installed = [...this._appOrigins]
    // Chrome exited before the uninstall, for example after a crash.
    if (installed.length > 0) installed = await uninstallWithNewChrome(this._profileDir, installed, this._options, this._warn)
    if (installed.length === 0) await removeProfile(this._profileDir, this._warn)
  }

  _saveApps (): void {
    writeFileSync(join(this._profileDir, APPS_FILE), JSON.stringify([...this._appOrigins]))
  }
}

/** An installed app and its Chrome. */
export class IsolatedWebAppChrome {
  appOrigin: string
  _browser: Browser
  _session: CDPSession
  _release: () => Promise<void>
  _closing?: Promise<void>

  constructor (appOrigin: string, browser: Browser, session: CDPSession, release: () => Promise<void>) {
    this.appOrigin = appOrigin
    this._browser = browser
    this._session = session
    this._release = release
    for (const signal of Object.keys(SIGNAL_EXIT_CODES)) process.once(signal, this._closeOnSignal)
  }

  static async launch (options: ChromeOptions & AppSource, warn: Warn): Promise<IsolatedWebAppChrome> {
    const [appOrigin, installUrl] =
      'bundleFile' in options
        ? [`isolated-app://${getBundleId(readFileSync(options.bundleFile))}/`, pathToFileURL(options.bundleFile).href]
        : [createDevModeProxyOrigin(), options.devServerUrl]
    const app = { appOrigin, installUrl, permissions: options.permissions }
    // Only one window of a Chrome with a user interface has the focus.
    if (options.shared && (options.headless ?? true)) {
      const { browser, session, release } = await connectToSharedChrome(app, options, warn)
      return new IsolatedWebAppChrome(appOrigin, browser, session, async () => {
        // The uninstall closes the windows later. Until then, a page could connect to the next server on the same port.
        const windows = browser.targets().filter((target) => isWindowOf(appOrigin, target))
        await Promise.allSettled(windows.map(async (target) => await (await target.asPage()).close()))
        await release()
      })
    }
    const chrome = await ChromeProcess.start(options, warn)
    try {
      await chrome.install(app)
    } catch (error) {
      await chrome.close()
      throw error
    }
    return new IsolatedWebAppChrome(appOrigin, chrome.browser, chrome.session, () => chrome.close())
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
    for (const signal of Object.keys(SIGNAL_EXIT_CODES)) process.off(signal, this._closeOnSignal)
    this._closing ??= this._release()
    return this._closing
  }

  // If another listener handles the signal, for example Vitest, that listener ends the process.
  _closeOnSignal = (signal: keyof typeof SIGNAL_EXIT_CODES): void => {
    this.close().finally(() => {
      if (process.listenerCount(signal) === 0) process.exit(SIGNAL_EXIT_CODES[signal])
    })
  }
}
