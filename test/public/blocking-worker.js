// A classic worker. Vite sends the files of the public directory without changes.
const policy = trustedTypes.createPolicy('blocking-worker', { createScriptURL: (url) => url })
importScripts(policy.createScriptURL('/blocking-library.js' + location.search))
const request = new XMLHttpRequest()
request.open('GET', '/blocking-library.js' + location.search + '&request', false)
request.send()
postMessage(self.imported + (request.responseText.includes('imported') ? ' and requested' : ''))
