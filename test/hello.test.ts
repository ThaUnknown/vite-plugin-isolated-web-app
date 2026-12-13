import { expect, test } from 'vitest'

import { greet, helloWorld, isIsolatedWebApp } from '../demo/hello.ts'

test('greet() greets the world by default', () => {
  expect(greet()).toBe('Hello, World!')
})

test('greet(name) greets the given name', () => {
  expect(greet('IWA')).toBe('Hello, IWA!')
})

test('isIsolatedWebApp() is true inside an Isolated Web App', () => {
  expect(isIsolatedWebApp()).toBe(true)
})

test('helloWorld() tells that the code runs in an Isolated Web App', () => {
  expect(helloWorld()).toBe('Hello, World! This code runs in an Isolated Web App.')
})
