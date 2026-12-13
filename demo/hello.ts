export function greet (name = 'World'): string {
  return `Hello, ${name}!`
}

export function isIsolatedWebApp (): boolean {
  return globalThis.location.protocol === 'isolated-app:'
}

export function helloWorld (): string {
  const context = isIsolatedWebApp() ? 'an Isolated Web App' : 'a normal web page'
  return `${greet()} This code runs in ${context}.`
}
