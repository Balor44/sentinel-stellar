export default function handler(req, res) { res.statusCode = 200; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, ping2: true })); }
