// Vercel serverless entry. Dynamic import inside the handler so an import
// failure surfaces as JSON diagnostics instead of FUNCTION_INVOCATION_FAILED.
let cached = null;
export default async function handler(req, res) {
  try {
    if (req.url?.startsWith("/api/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, runtime: process.version, vercel: Boolean(process.env.VERCEL) }));
    }
    cached ??= (await import("../src/server.js")).handler;
    return await cached(req, res);
  } catch (e) {
    console.error("handler import/invocation failed", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: "handler_failed", message: String(e?.message ?? e), code: e?.code ?? null }));
  }
}
