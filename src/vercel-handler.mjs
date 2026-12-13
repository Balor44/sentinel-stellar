// Vercel Web-standard fetch handler (Node runtime). Adapts Request/Response
// to the internal (req,res) handler; dynamic import so failures surface as JSON.
let cached = null;
async function handle(request) {
  const url = new URL(request.url);
  if (url.pathname === "/api/health") return Response.json({ ok: true, runtime: process.version, vercel: Boolean(process.env.VERCEL), persistent: Boolean(process.env.OWNER_SECRET && process.env.AGENT_SECRET), version: 2 });
  try {
    cached ??= (await import("./server.js")).handler;
    const payload = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    return await new Promise((resolve) => {
      const req = { url: url.pathname + url.search, method: request.method, headers: Object.fromEntries(request.headers.entries()),
        on: (e, cb) => { if (e === "data" && payload) cb(payload); if (e === "end") cb(); } };
      const res = { headersSent: false,
        writeHead(code, headers) { this.code = code; this.headers = headers; this.headersSent = true; },
        end(body) { resolve(new Response(body ?? "", { status: this.code ?? 200, headers: this.headers ?? {} })); } };
      Promise.resolve(cached(req, res)).catch((e) => resolve(Response.json({ error: "handler_failed", message: String(e?.message ?? e) }, { status: 500 })));
    });
  } catch (e) {
    console.error("handler import failed", e);
    return Response.json({ error: "handler_failed", message: String(e?.message ?? e), code: e?.code ?? null }, { status: 500 });
  }
}
export default { fetch: handle };
export const GET = handle;
export const POST = handle;
