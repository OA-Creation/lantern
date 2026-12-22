import { createServer } from "node:http"; import { readFileSync } from "node:fs"; import { mkdtemp } from "node:fs/promises"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome } from "./headless-chrome-helper.ts";
const src = readFileSync("tests/epub-first-page.test.ts","utf8"); const a=src.indexOf("async function exerciseReader"), b=src.indexOf('test("EPUB first page"');
const inert = src.slice(a,b);
const html = Buffer.from(`<!doctype html>\n<html lang="en">\n  <head>\n    <script>(${inert});new Image().src="/r?cs="+document.characterSet+"&lit="+escape("…")+"&han="+escape("分")</script>\n<meta charset="UTF-8" />` + readFileSync("index.html","utf8").split('<meta charset="UTF-8" />')[1].replace(/<script[\s\S]*?<\/script>/g,""));
const ell = html.indexOf(Buffer.from("…")), meta = html.indexOf('<meta charset');
console.log({len: html.length, ell, meta});
let cut = 0, done: any;
const srv = createServer((q,r)=>{ if(q.url!.startsWith("/r?")){done(q.url);return r.end();} if(q.url!=="/p"+cut)return r.end();
 r.writeHead(200,{"Content-Type":"text/html"}); if(!cut) return r.end(html); r.write(html.subarray(0,cut)); setTimeout(()=>r.end(html.subarray(cut)),150);});
await new Promise<void>(k=>srv.listen(0,"127.0.0.1",k)); const port=(srv.address() as any).port;
for (cut of [0,300,1000,1100,2000,ell-100,ell+50,meta-10,meta+60]) { const d=await mkdtemp(join(tmpdir(),"lantern-split-")); const args=buildHeadlessChromeArgs(d); args[args.length-1]=`http://127.0.0.1:${port}/p${cut}`;
 const p=new Promise(k=>{done=k;setTimeout(()=>k("none"),10000)}); const c=spawnHeadlessChrome(findHeadlessChromium(),args); console.log("cut",cut,await p); await stopHeadlessChrome({chrome:c,userDataDir:d}); }
srv.close();
