# vite-plugin-isolated-web-app

Run, test, and bundle Chrome [Isolated Web Apps](https://developer.chrome.com/docs/iwa/introduction) with Vite.

* `vite` opens your app in dev mode as an IWA in Chrome.
* `vitest` runs your browser tests inside an IWA.
* `vite build` packs your app into a signed web bundle (`.swbn`).

Each run uses a temporary Chrome profile and uninstalls the app when it stops. Test runs can also [share one Chrome](#share-one-chrome) with a profile that stays.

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
        presets: ['no-gpu', 'no-background'],         // parts of Chrome to turn off
        permissions: ['localNetwork'],                // granted without a prompt
        shared: true,                                 // one Chrome for all test processes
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

export default defineConfig({
  plugins: [isolatedWebApp()],
  test: {
    browser: { enabled: true },
  },
})
```

The plugin sets `provider` and `instances` if the project does not set them.

```ts
// test/app.test.ts
import { expect, test } from 'vitest'

test('runs in an IWA', () => {
  expect(location.protocol).toBe('isolated-app:')
  expect(crossOriginIsolated).toBe(true)
})
```

### Share one Chrome

```ts
isolatedWebApp({ chrome: { shared: true, presets: ['no-gpu', 'no-background'] } }),
```

Without `shared`, each Vitest process starts its own Chrome with its own profile. With `shared`, all processes with the same `browser`, `args`, `flags`, `presets` and `CHROME_PATH` use one headless Chrome. Each process installs its own app, so the origin and the storage of each app stay separate.

A small background process owns Chrome. It uninstalls the app of a process that ends, also after a crash. It closes Chrome 10 seconds after the last process ends.

The profile stays for the next run, in `~/.cache/vite-plugin-isolated-web-app`. The test apps and their storage do not stay. You can delete this directory when no test runs.

* If Chrome crashes or hangs, all test runs that use it fail. The next run gets a new Chrome.
* Use the `permissions` option. Do not call `Browser.grantPermissions` in a command: when that process ends, Chrome removes the permissions of all apps.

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

To test the installed bundle, open it from a Vitest test in Node.js or from a script:

```ts
import { launchIsolatedWebApp } from 'vite-plugin-isolated-web-app/launch'

const app = await launchIsolatedWebApp({ bundleFile: 'dist/app.swbn' })
const page = await app.openWindow()                   // a Puppeteer page
console.log(await page.title())
await app.close()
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

Returns the Vitest browser provider. You need it only for tests with other Chrome options than the dev server. Import it from `vite-plugin-isolated-web-app/vitest`. `options` are Chrome options. They override the `chrome` options of the plugin.

### launchIsolatedWebApp(options)

Installs a signed web bundle in Chrome. Import it from `vite-plugin-isolated-web-app/launch`. It returns a promise of the app: `appOrigin`, `openWindow([path])` and `close()`.

* `bundleFile` — The path of the `.swbn` file. Required.
* `onWarning` — Gets the warnings. The default is `console.warn`.
* All Chrome options. See below.

### Chrome options

* `browser` — `'chrome'` (the default) or `'chrome-for-testing'`. Set `CHROME_PATH` to use a different binary.
* `flags` — `chrome://flags` entries, for example `'enable-unframed-iwa'`. Add `@<index>` to select an option, for example `'enable-isolated-sandboxed-iframes@2'`.
* `args` — Extra Chrome switches.
* `presets` — Parts of Chrome to turn off:
  * `'no-gpu'` — No GPU and no software replacement. WebGL and WebGPU do not work.
  * `'no-background'` — No spare renderer process, no downloads of Chrome components, and no requests to Google Search and AI Mode at the start.
  * `'no-zygote'` — No zygote processes. Only for Linux. It also turns off the Chrome sandbox, so use it only with code that you trust.
* `permissions` — Permissions that the app gets without a prompt, for example `'localNetwork'` and `'loopbackNetwork'`. The names are the `PermissionType` values of the Chrome DevTools Protocol.
* `shared` — Use one Chrome for all headless processes with the same options. The default is `false`. A Chrome with a window is never shared.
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
* Chrome loses the scripts of workers in dev mode if a response ends too fast. The dev server ends each script only when Chrome has its headers.
* The dev server runs a dev mode proxy IWA. Install the `.swbn` file in Chrome to test the real bundle.
* The plugin patches `vite` and `@vitest/browser`. A new version of them can stop the plugin with "this version of … is not supported".
* If the process is killed, the next run removes the old profile and uninstalls the app.

## Development

```sh
pnpm dev             # open the demo app as an IWA
pnpm test            # run test/ inside an IWA
pnpm verify:bundle   # build the demo bundle and check it in Chrome
pnpm verify:shared   # check that processes can share one Chrome
pnpm typecheck
pnpm lint
pnpm build
```
