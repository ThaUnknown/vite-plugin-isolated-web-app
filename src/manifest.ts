import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface WebAppManifest {
  name?: string
  short_name?: string
  /** Required. Integers separated by dots. */
  version?: string
  start_url?: string
  display?: string
  /** Chrome needs an icon of at least 144x144. */
  icons?: Array<{ src: string, sizes?: string, type?: string, purpose?: string }>
  /** Chrome blocks undeclared features. */
  permissions_policy?: Record<string, string[]>
  [field: string]: unknown
}

export const MANIFEST_PATH = '/.well-known/manifest.webmanifest'
export const DEFAULT_ICON = readFileSync(new URL('./assets/icon.png', import.meta.url))
const DEFAULT_MANIFEST: WebAppManifest = {
  name: 'Isolated Web App',
  version: '0.0.1',
  start_url: '/',
  display: 'standalone',
  icons: [{ src: '/icon.png', sizes: '256x256', type: 'image/png' }],
  permissions_policy: { 'cross-origin-isolated': ['self'] }
}

export function createManifestRules (manifestOption: WebAppManifest | undefined, publicDir: () => string) {
  const optionManifest = manifestOption && {
    ...DEFAULT_MANIFEST,
    ...manifestOption,
    permissions_policy: { ...DEFAULT_MANIFEST.permissions_policy, ...manifestOption.permissions_policy }
  }
  const publicFile = (path: string) => join(publicDir(), decodeURIComponent(path))
  // Vite sets `publicDir` to `''` when it is turned off.
  const hasPublicFile = (path: string) => publicDir() !== '' && existsSync(publicFile(path))
  const usesPublicManifest = () => !optionManifest && hasPublicFile(MANIFEST_PATH)

  function activeManifest (): WebAppManifest {
    if (!usesPublicManifest()) return optionManifest ?? DEFAULT_MANIFEST
    const file = publicFile(MANIFEST_PATH)
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      throw new Error(`isolated-web-app: the app manifest ${file} is not valid JSON: ${String(error)}`)
    }
  }

  return {
    generatedManifest: (): string | undefined =>
      usesPublicManifest() ? undefined : JSON.stringify(optionManifest ?? DEFAULT_MANIFEST),
    missingIconPaths (): string[] {
      // Icon URLs in a manifest are relative to the manifest URL.
      const paths = (activeManifest().icons ?? []).map((icon) => new URL(icon.src, `http://localhost${MANIFEST_PATH}`).pathname)
      return paths.filter((path) => !hasPublicFile(path))
    }
  }
}
