// Says which keys are set and which Luna / Haiku models each endpoint lists.
const e = process.env;
for (const k of ["K_EVAL", "U_EVAL", "M_EVAL", "K_E2E", "K_ANTHROPIC", "K_OPENAI"]) console.log(k, e[k] ? "set" : "empty");
const known = ["api.openai.com", "api.anthropic.com", "api.deepseek.com", "openrouter.ai"];
const host = e.U_EVAL ? new URL(e.U_EVAL).host : "api.deepseek.com";
console.log("eval host:", known.includes(host) ? host.split(".").join(" dot ") : "another host");
console.log("eval model:", [...(e.M_EVAL || "(default)")].join(" "));
async function list(name, url, headers) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    const ids = (j.data || []).map((m) => m.id);
    console.log(name, "HTTP", r.status, "models:", ids.length, ids.filter((i) => /luna|haiku/i.test(i)).map((i) => [...i].join(" ")).join(" | "));
  } catch (x) { console.log(name, "failed:", x.name); }
}
const anthropic = (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" });
if (e.K_EVAL) {
  const base = (e.U_EVAL || "https://api.deepseek.com/v1").replace(/\/+$/, "");
  await list("eval", `${base}/models?limit=200`, { authorization: `Bearer ${e.K_EVAL}`, ...(host.includes("anthropic") ? anthropic(e.K_EVAL) : {}) });
}
if (e.K_E2E) await list("e2e", "https://api.anthropic.com/v1/models?limit=200", anthropic(e.K_E2E));
if (e.K_ANTHROPIC) await list("anthropic", "https://api.anthropic.com/v1/models?limit=200", anthropic(e.K_ANTHROPIC));
if (e.K_OPENAI) await list("openai", "https://api.openai.com/v1/models", { authorization: `Bearer ${e.K_OPENAI}` });
