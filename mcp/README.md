# Sentinel for Stellar — MCP server

Zero-dependency Model Context Protocol server (stdio) exposing Sentinel's
policy-gated agent payments as LLM tools: `sentinel_state`,
`check_budget`, `pay_within_policy`, `buy_weather`, `freeze`, `unfreeze`,
`audit_verify`.

```bash
SENTINEL_BASE_URL=https://sentinel-stellar.vercel.app node mcp/server.js
```

Claude Desktop / Cursor configuration, tool reference, and safety notes:
[`../docs/sdk-mcp.md`](../docs/sdk-mcp.md).

Note: `server.js` imports the SDK from `../sdk/index.js`, so run it from
this repo layout (or vendor `sdk/` alongside it).
