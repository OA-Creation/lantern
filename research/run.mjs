// Sends each request of the given files once, streaming, and writes one JSON line per answer.
// node run.mjs <anthropic|openai> <out.jsonl> <requests.json...>
// The key is read from RESEARCH_KEY and is never printed. Optional: RESEARCH_MODEL, RESEARCH_BASE_URL.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const [kind, out, ...files] = process.argv.slice(2);
const key = process.env.RESEARCH_KEY;
if (!key) { console.log("no key set"); process.exit(1); }
const model = process.env.RESEARCH_MODEL || (kind === "openai" ? "gpt-6-luna" : "claude-haiku-5-5");
const base = (process.env.RESEARCH_BASE_URL || (kind === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1")).replace(/\/+$/, "");
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.text).map((r) => r.id) : []);
const todo = files.flatMap((f) => JSON.parse(readFileSync(f, "utf8"))).filter((r) => !done.has(r.id));
const MAX_CALLS = 200;
if (todo.length > MAX_CALLS) throw new Error(`${todo.length} requests, more than ${MAX_CALLS}`);
async function call(r) {
  const t0 = performance.now();
  let body, headers, url;
  if (kind === "openai") {
    url = `${base}/chat/completions`;
    headers = { authorization: `Bearer ${key}` };
    body = { model, messages: r.messages, stream: true, stream_options: { include_usage: true }, reasoning_effort: r.effort || "low" };
    if (r.max_tokens) body.max_completion_tokens = r.max_tokens + 4000;
  } else {
    url = `${base}/messages`;
    headers = { "x-api-key": key, "anthropic-version": "2023-06-01" };
    body = { model, stream: true, max_tokens: r.max_tokens || 8000, system: r.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n"), messages: r.messages.filter((m) => m.role !== "system") };
    if (!r.defaults) body.thinking = { type: "disabled" };
  }
  const res = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(280000) });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`), { status: res.status });
  let text = "", first = null, finish = null, usage = {}, buf = "";
  const dec = new TextDecoder();
  for await (const part of res.body) {
    buf += dec.decode(part, { stream: true });
    const lines = buf.split("\n"); buf = lines.pop();
    for (const l of lines) {
      if (!l.startsWith("data:")) continue;
      const d = l.slice(5).trim(); if (d === "[DONE]") continue;
      const e = JSON.parse(d); let piece = "";
      if (kind === "openai") { piece = e.choices?.[0]?.delta?.content || ""; finish = e.choices?.[0]?.finish_reason || finish; if (e.usage) usage = e.usage; }
      else { if (e.type === "content_block_delta" && e.delta.type === "text_delta") piece = e.delta.text; if (e.type === "message_start") usage = { ...e.message.usage }; if (e.type === "message_delta") { finish = e.delta.stop_reason; usage = { ...usage, ...e.usage }; } }
      if (piece) { first ??= Math.round(performance.now() - t0); text += piece; }
    }
  }
  return { id: r.id, model, text, usage, finish_reason: finish, first_token_ms: first, total_ms: Math.round(performance.now() - t0) };
}
let n = 0;
async function worker() {
  for (let r; (r = todo.shift()); ) {
    for (let a = 0; ; a++) {
      try { appendFileSync(out, JSON.stringify(await call(r)) + "\n"); n++; break; }
      catch (x) { if (a < 2 && (!x.status || x.status === 429 || x.status >= 500)) { await new Promise((s) => setTimeout(s, 4000 * (a + 1))); continue; } console.log(r.id, "failed:", String(x.message).slice(0, 200)); break; }
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
console.log("answered", n);
