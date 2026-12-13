# vite-plugin-isolated-web-app

Run, test, and bundle Chrome [Isolated Web Apps](https://developer.chrome.com/docs/iwa/introduction) with Vite.

* `vite` opens your app in dev mode as an IWA in Chrome.
* `vitest` runs your browser tests inside an IWA.
* `vite build` packs your app into a signed web bundle (`.swbn`).

Each run uses a temporary Chrome profile and uninstalls the app when it stops.

## Install

```sh
pnpm add -D vite-plugin-isolated-web-app
```

Needs `vite` 8. Tests also need `vitest` 5 and `@vitest/browser` 5.

## Usage

```ts
// vite.config.ts
import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'
import { isolatedWebApp } from 'vite-plugin-isolated-web-app'
import { isolatedWebAppProvider } from 'vite-plugin-isolated-web-app/vitest'

export default defineConfig({
  plugins: [
    isolatedWebApp({
      manifest: {                                     // merged over the default manifest
        name: 'My app',
        version: '1.0.0',                             // integers separated by dots
        permissions_policy: {                         // Chrome blocks undeclared features
          'direct-sockets': ['self'],
          'controlled-frame': ['self'],
        },
      },
      bundle: {                                       // only for `vite build`
        // KeyObject (Ed25519 | ECDSA P-256) | wbn-sign signing strategy
        signingKey: createPrivateKey(readFileSync('private-key.pem')),
        fileName: 'app.swbn',                         // file name in the output directory
      },
      chrome: {
        browser: 'chrome',                            // 'chrome' (installed) | 'chrome-for-testing' (downloaded)
        headless: false,                              // true | false, dev server only
        flags: ['enable-unframed-iwa'],               // chrome://flags entries, 'name@index' selects an option
        args: ['--enable-features=WebAppBorderless'], // extra Chrome switches
      },
    }),
  ],
  server: {
    open: true,                                       // true | false | '/path', open the app when `vite` starts
  },
  test: {                                             // only for tests
    browser: {
      enabled: true,
      provider: isolatedWebAppProvider(),             // takes Chrome options, which override `chrome`
      headless: true,                                 // true | false
      instances: [{ browser: 'chrome' }],
    },
  },
})
```

All options are optional. Without tests, you do not need `vitest` or `@vitest/browser`.

### Dev server

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import { isolatedWebApp } from 'vite-plugin-isolated-web-app'

export default defineConfig({
  plugins: [isolatedWebApp({ manifest: { name: 'My app', version: '1.0.0' } })],
})
```

```sh
vite
```

Vite's `server.open` and `--open [path]` open the app window, and `o` opens one more. The default is `true`. Close the last app window to stop the dev server.

### Tests

```ts
// vite.config.ts
import { defineConfig } from 'vitest/config'
import { isolatedWebApp } from 'vite-plugin-isolated-web-app'
import { isolatedWebAppProvider } from 'vite-plugin-isolated-web-app/vitest'

export default defineConfig({
  plugins: [isolatedWebApp()],
  test: {
    browser: {
      enabled: true,
      provider: isolatedWebAppProvider(),
      instances: [{ browser: 'chrome' }],
    },
  },
})
```

```ts
// test/app.test.ts
import { expect, test } from 'vitest'

test('runs in an IWA', () => {
  expect(location.protocol).toBe('isolated-app:')
  expect(crossOriginIsolated).toBe(true)
})
```

### Signed web bundle

```ts
// vite.config.ts
import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import { isolatedWebApp } from 'vite-plugin-isolated-web-app'

export default defineConfig({
  plugins: [
    isolatedWebApp({
      bundle: { signingKey: createPrivateKey(readFileSync('private-key.pem')) },
    }),
  ],
})
```

```sh
vite build   # dist/app.swbn
```

### IWA features

Declare each feature in `manifest.permissions_policy`. Chrome blocks the features that the manifest does not declare.

Some features also need a Chrome flag in `chrome.flags`. Find the flag in `chrome://flags`.

Chrome defines `TCPSocket` and similar APIs also when the policy blocks them. Use this test instead:

```ts
document.featurePolicy.allowsFeature('direct-sockets')
```

## API

### isolatedWebApp(\[options])

Returns the Vite plugins.

* `manifest` — Fields of the app manifest. The plugin merges them over its default manifest.
* `bundle` — Makes `vite build` write a signed web bundle.
  * `signingKey` — An Ed25519 or ECDSA P-256 private key (`KeyObject`), or a `wbn-sign` signing strategy. Required.
  * `fileName` — The default is `'app.swbn'`.
* `chrome` — The Chrome options for the dev server and the tests. See below.

### isolatedWebAppProvider(\[options])

Returns the Vitest browser provider. Import it from `vite-plugin-isolated-web-app/vitest`. `options` are Chrome options. They override the `chrome` options of the plugin.

### Chrome options

* `browser` — `'chrome'` (the default) or `'chrome-for-testing'`. Set `CHROME_PATH` to use a different binary.
* `flags` — `chrome://flags` entries, for example `'enable-unframed-iwa'`. Add `@<index>` to select an option, for example `'enable-isolated-sandboxed-iframes@2'`.
* `args` — Extra Chrome switches.
* `headless` — The dev server shows a window. Tests use `test.browser.headless`.

## Manifest

The plugin uses the first manifest that it finds:

1. The `manifest` option, merged over the default manifest.
2. `public/.well-known/manifest.webmanifest`, without changes. Declare `cross-origin-isolated` in its `permissions_policy`.
3. The default manifest. It declares `cross-origin-isolated` and uses `/icon.png`.

If the public directory does not have an icon of the manifest, the plugin serves its default icon at that path.

## Signing keys

The public key sets the app ID. Sign each version of the app with the same key. Do not commit the private key.

To make a key, see [Generate signing keys](https://developer.chrome.com/docs/iwa/introduction#generate_signing_keys). For an encrypted key, use `createPrivateKey({ key, passphrase })`.

## Limits

* The app runs under the real IWA CSP and Trusted Types. Inline scripts do not work, for example the React refresh preamble.
* The plugin turns off the Vite error overlay, because Trusted Types block it.
* Tests support the viewport and full-page screenshots. Tests do not support `userEvent` or locators such as `page.getByRole`.
* The dev server runs a dev mode proxy IWA. Install the `.swbn` file in Chrome to test the real bundle.
* The plugin patches `vite` and `@vitest/browser`. A new version of them can stop the plugin with "this version of … is not supported".
* If the process is killed, the next run removes the old profile and uninstalls the app.

## Development

```sh
pnpm dev             # open the demo app as an IWA
pnpm test            # run test/ inside an IWA
pnpm verify:bundle   # build the demo bundle and check it in Chrome
pnpm typecheck
pnpm lint
pnpm build
```
