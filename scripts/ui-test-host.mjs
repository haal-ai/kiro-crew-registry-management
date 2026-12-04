import * as esbuild from 'esbuild'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export async function startHost() {
  const build = await esbuild.build({
    stdin: {
      contents:
        "import React from 'react'; import {createRoot} from 'react-dom/client'; import App from './ui/index.mjs'; createRoot(document.getElementById('root')).render(React.createElement(App));",
      resolveDir: root,
    },
    bundle: true,
    write: false,
    format: 'esm',
    plugins: [
      {
        name: 'fixture-sdk',
        setup(builder) {
          builder.onResolve({ filter: /^@kirocrew\/app-sdk$/ }, () => ({
            path: 'sdk',
            namespace: 'fixture',
          }))
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: 'export function useChatLauncher(){return {openChat:()=>{}}}',
          }))
        },
      },
    ],
  })
  const html =
    '<!doctype html><html lang="en"><meta charset="utf-8"><style>:root{--accent:#2663eb;--accent-fg:white;--bg:#fff;--card:#fafafa;--border:#ddd;--text:#333;--text-strong:#111;--muted:#666}body{margin:0}</style><div id="root"></div><script type="module" src="/bundle.mjs"></script></html>'
  const server = http.createServer((request, response) => {
    response.setHeader(
      'Content-Type',
      request.url === '/bundle.mjs' ? 'text/javascript' : 'text/html',
    )
    response.end(request.url === '/bundle.mjs' ? build.outputFiles[0].text : html)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
