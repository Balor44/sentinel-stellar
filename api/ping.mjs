export default { fetch() { return Response.json({ ok: true, ping: true }); } };
export function GET() { return Response.json({ ok: true, ping: true }); }
