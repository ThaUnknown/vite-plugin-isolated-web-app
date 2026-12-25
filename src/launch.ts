// Separate entry for tests and scripts that open an app without a dev server, for example a signed web bundle.
import { IsolatedWebAppChrome, type ChromeOptions } from './chrome.ts'

import type { Page } from 'puppeteer-core'

export interface LaunchOptions extends ChromeOptions {
  /** The path of a signed web bundle (`.swbn`). */
  bundleFile: string
  /** The default is `console.warn`. */
  onWarning?: (message: string) => void
}

export interface IsolatedWebApp {
  /** For example `isolated-app://aerugqz.../`. */
  appOrigin: string
  /** Open an app window. The default path is the `start_url` of the manifest. */
  openWindow: (path?: string) => Promise<Page>
  /** Uninstall the app and close Chrome. */
  close: () => Promise<void>
}

/** Install a signed web bundle in Chrome. */
export async function launchIsolatedWebApp ({ onWarning = console.warn, ...options }: LaunchOptions): Promise<IsolatedWebApp> {
  return await IsolatedWebAppChrome.launch(options, onWarning)
}
