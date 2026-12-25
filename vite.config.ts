import { generateKeyPairSync } from 'node:crypto'

import { defineConfig } from 'vitest/config'

import { isolatedWebApp } from './src/index.ts'

export default defineConfig({
  plugins: [
    isolatedWebApp({
      manifest: {
        name: 'IWA plugin demo',
        permissions_policy: { 'direct-sockets': ['self'], 'controlled-frame': ['self'] }
      },
      // Demo only. A real app must sign every version with the same key.
      bundle: { signingKey: generateKeyPairSync('ed25519').privateKey },
      chrome: { browser: 'chrome' }
    })
  ],
  // Only the tests have public files.
  publicDir: process.env.VITEST ? 'test/public' : undefined,
  // `dist/` is the build output of the plugin itself.
  build: { outDir: 'dist-demo' },
  test: {
    browser: {
      enabled: true,
      headless: true
    }
  }
})
