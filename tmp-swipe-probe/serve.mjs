// node tmp-swipe-probe/serve.mjs  ->  http://127.0.0.1:8137/?v=orig&ch=3&at=end   (v: orig | guard | fix)
// Every try is appended to swipe-log.ndjson next to this file.
import { createServer } from 'node:http'
import { readFileSync, appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const dir = import.meta.dirname
createServer((q, r) => {
  const u = q.url.split('?')[0]
  if (u === '/log') { let b = ''; q.on('data', d => b += d); q.on('end', () => { appendFileSync(join(dir, 'swipe-log.ndjson'), b + '\n'); r.end() }); return }
  const name = u === '/' ? 'index.html' : u.slice(1)
  if (!/^[a-z-]+\.(html|js)$/.test(name) || !existsSync(join(dir, name))) { r.writeHead(404); return r.end() }
  r.writeHead(200, { 'Content-Type': name.endsWith('.js') ? 'application/javascript' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  r.end(readFileSync(join(dir, name)))
}).listen(8137, '127.0.0.1')
