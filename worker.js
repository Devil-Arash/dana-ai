/**
 * Dana AI - Cloudflare Worker web-search fallback.
 * Requires the Workers AI binding (AI) and an AI Gateway with credits
 * or a configured search-provider key. Do not put account tokens in index.html.
 */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
function cleanText(s) {
  return String(s || "").replace(/\u00a0/g, " ").replace(/[\t\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
}
function words(s) {
  return cleanText(s).toLowerCase().replace(/[يى]/g, "ی").replace(/ك/g, "ک")
    .split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1);
}
function makeExcerpt(text, query, maxWords = 20) {
  const plain = cleanText(text);
  if (!plain) return "";
  const q = new Set(words(query));
  const sentences = plain.split(/(?<=[.!؟?])\s+/).filter(Boolean);
  let chosen = "", best = -1;
  for (const sentence of sentences.slice(0, 100)) {
    const ws = words(sentence);
    if (!ws.length) continue;
    let hits = 0;
    for (const w of ws) if (q.has(w)) hits++;
    const score = hits / Math.max(1, Math.sqrt(ws.length));
    if (score > best) { best = score; chosen = sentence; }
  }
  if (!chosen) chosen = plain;
  const selected = words(chosen);
  return selected.slice(0, maxWords).join(" ") + (selected.length > maxWords ? "…" : "");
}
async function getPageExcerpt(url, query) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return "";
    const response = await fetch(u.toString(), {
      headers: { "Accept": "text/html,application/xhtml+xml" },
      redirect: "follow"
    });
    if (!response.ok) return "";
    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("application/xhtml+xml")) return "";
    const length = Number(response.headers.get("content-length") || 0);
    if (length > 2_000_000) return "";
    const chunks = [];
    let collected = 0;
    const rewriter = new HTMLRewriter()
      .on("script,style,noscript,svg,iframe,nav,footer,header,aside,form,button,template", {
        element(element) { element.remove(); }
      })
      .on("body", {
        text(text) {
          if (collected < 80_000) {
            const part = text.text.slice(0, Math.max(0, 80_000 - collected));
            chunks.push(part);
            collected += part.length;
          }
        }
      });
    await rewriter.transform(response).text();
    return makeExcerpt(chunks.join(" "), query, 20);
  } catch {
    return "";
  }
}
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return json({ error: "Use POST with {query}." }, 405);
    if (!env.AI || typeof env.AI.websearch !== "function") {
      return json({ error: "Workers AI binding is missing. Configure [ai] binding = AI." }, 503);
    }
    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON body." }, 400); }
    const query = String(body?.query || "").trim();
    if (!query || query.length > 500) return json({ error: "Query must be 1–500 characters." }, 400);
    try {
      const provider = env.SEARCH_PROVIDER || "ceramic";
      const searchResponse = await env.AI.websearch({
        gatewayId: env.AI_GATEWAY_ID || "default",
        query,
        provider,
        limit: 5
      });
      if (!searchResponse.ok) {
        const details = await searchResponse.text();
        return json({ error: "Web search provider failed.", details: details.slice(0, 500) }, 502);
      }
      const payload = await searchResponse.json();
      const items = Array.isArray(payload.items) ? payload.items.slice(0, 5) : [];
      const sources = await Promise.all(items.map(async (item) => {
        const url = String(item.url || "");
        if (!url) return null;
        let excerpt = await getPageExcerpt(url, query);
        if (!excerpt) excerpt = makeExcerpt(item.description || "", query, 20);
        return {
          title: String(item.title || url).slice(0, 180),
          url,
          description: String(item.description || "").slice(0, 420),
          excerpt
        };
      }));
      return json({ query, provider, sources: sources.filter(Boolean) });
    } catch (error) {
      return json({ error: "Search request failed.", details: String(error?.message || error).slice(0, 400) }, 502);
    }
  }
};
