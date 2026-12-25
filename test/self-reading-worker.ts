const request = new XMLHttpRequest()
request.open('GET', location.href, false)
request.send()
postMessage(request.responseText.includes('XMLHttpRequest') ? 'read' : 'empty')
