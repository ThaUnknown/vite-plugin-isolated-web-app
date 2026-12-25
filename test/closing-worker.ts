// Chrome has 6 connections to the dev server. Use all of them, and close before all scripts arrive.
for (let index = 0; index < 30; index++) import(/* @vite-ignore */ `./worker-module.ts${location.search}&index=${index}`).catch(() => undefined)
setTimeout(() => close(), Math.random() * 15)
