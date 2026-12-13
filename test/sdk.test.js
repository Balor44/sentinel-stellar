// SDK + MCP tests. No network: SDK tests inject a mock fetch; the MCP
// stdio test spawns mcp/server.js against a local mock HTTP server.
import test from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { SentinelClient, SentinelError, predictDecision, verifyAuditChain } from "../sdk/index.js";
import { handleMessage, createMessageParser, TOOLS } from "../mcp/server.js";

const VENDOR = "GVENDORAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ROGUE = "GROGUEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function auditChain(events) {
  const log = [];
  for (const event of events) {
    const body = { event, prevHash: log.length ? log[log.length - 1].hash : "GENESIS", at: "2026-12-13T00:00:00.000Z" };
    log.push({ ...body, hash: createHash("sha256").update(JSON.stringify(body)).digest("hex") });
  }
  return log;
}

function stateFixture(overrides = {}) {
  return {
    network: "stellar-testnet",
    persistent: true,
    accounts: {
      owner: { publicKey: "GOWNER" },
      agent: { publicKey: "GAGENT" },
      vendor: { publicKey: VENDOR },
      rogue: { publicKey: ROGUE },
    },
    policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [VENDOR] },
    frozen: false,
    spentToday: 1.5,
    agentInfo: { balance: "98.50" },
    payments: [
      { id: "pay_held", label: "big-purchase", amount: 3, recipient: VENDOR, status: "approval_required", reason: "held", at: "2026-12-13T01:00:00.000Z" },
      { id: "pay_blocked", label: "overspend", amount: 999, recipient: VENDOR, status: "blocked", reason: "too big", at: "2026-12-13T00:30:00.000Z" },
      { id: "pay_ok", label: "weather-api", amount: 0.1, recipient: VENDOR, status: "settled", txHash: "abc", at: "2026-12-13T00:00:00.000Z" },
    ],
    audit: auditChain(["payment_settled", "payment_blocked", "approval_required"]),
    auditValid: true,
    ...overrides,
  };
}

// Mock fetch router. Records calls; routes keyed "METHOD /path".
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    calls.push({ key, url, init, body: init.body ? JSON.parse(init.body) : undefined });
    const route = routes[key];
    if (!route) return jsonResponse(404, { error: "not found" });
    const { status = 200, body } = typeof route === "function" ? route(calls[calls.length - 1]) : route;
    return jsonResponse(status, body);
  };
  return { fetchImpl, calls };
}
const jsonResponse = (status, body) => ({
  status,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
});
const clientWith = (routes, opts = {}) => {
  const { fetchImpl, calls } = mockFetch(routes);
  return { client: new SentinelClient({ baseUrl: "http://sentinel.test/", fetch: fetchImpl, ...opts }), calls };
};

test("state() hits /api/state and passes agentId through when set", async () => {
  const { client, calls } = clientWith({ "GET /api/state": { body: stateFixture() } });
  const state = await client.state();
  assert.equal(state.policy.dailyCap, 20);
  assert.equal(calls[0].url, "http://sentinel.test/api/state"); // trailing slash trimmed

  const scoped = clientWith({ "GET /api/state": { body: stateFixture() } }, { agentId: "agent-1" });
  await scoped.client.state();
  assert.equal(scoped.calls[0].url, "http://sentinel.test/api/state?agentId=agent-1");
});

test("checkBudget() derives remaining budget and predicts decisions", async () => {
  const { client } = clientWith({ "GET /api/state": { body: stateFixture() } });
  const budget = await client.checkBudget({ amount: 0.1, recipient: VENDOR });
  assert.equal(budget.spentToday, 1.5);
  assert.equal(budget.remainingToday, 18.5);
  assert.equal(budget.balance, 98.5);
  assert.equal(budget.frozen, false);
  assert.equal(budget.prediction.decision, "approved");

  assert.equal((await client.checkBudget({ amount: 999, recipient: VENDOR })).prediction.decision, "blocked");
  assert.equal((await client.checkBudget({ amount: 0.5, recipient: ROGUE })).prediction.decision, "blocked");
  assert.equal((await client.checkBudget({ amount: 3, recipient: VENDOR })).prediction.decision, "approval_required");
  assert.equal((await client.checkBudget()).prediction, null);
});

test("predictDecision mirrors policy order incl. daily cap and kill switch", () => {
  const policy = { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [VENDOR] };
  assert.equal(predictDecision({ policy, amount: 1, recipient: VENDOR, spentToday: 19.5 }).decision, "blocked");
  assert.equal(predictDecision({ policy, amount: 0.1, recipient: VENDOR, frozen: true }).decision, "blocked");
  assert.equal(predictDecision({ policy, amount: 0, recipient: VENDOR }).decision, "blocked");
  // Exactly at the approval threshold still auto-approves (server uses >).
  assert.equal(predictDecision({ policy, amount: 2, recipient: VENDOR }).decision, "approved");
});

test("payWithinPolicy() posts amount/recipient/label and unwraps payment", async () => {
  const payment = { id: "pay_1", status: "settled", amount: 0.1, recipient: VENDOR, txHash: "abc" };
  const { client, calls } = clientWith({ "POST /api/pay": { body: { payment } } });
  const out = await client.payWithinPolicy({ amount: "0.10", recipient: VENDOR, label: "weather-api" });
  assert.deepEqual(out, payment);
  assert.deepEqual(calls[0].body, { amount: 0.1, recipient: VENDOR, label: "weather-api" });
});

test("payWithinPolicy() resolves blocked outcomes as data and validates input", async () => {
  const payment = { id: "pay_2", status: "blocked", amount: 999, recipient: VENDOR, reason: "limit" };
  const { client, calls } = clientWith({ "POST /api/pay": { body: { payment } } }, { agentId: "agent-9" });
  const out = await client.payWithinPolicy({ amount: 999, recipient: VENDOR });
  assert.equal(out.status, "blocked");
  assert.equal(calls[0].body.agentId, "agent-9"); // forward-compatible param
  assert.equal(calls[0].body.label, "agent-payment");

  await assert.rejects(() => client.payWithinPolicy({ recipient: VENDOR }), TypeError);
  await assert.rejects(() => client.payWithinPolicy({ amount: 1 }), TypeError);
});

test("buyWeather() returns data on settle and data:null on policy block (403)", async () => {
  const settled = clientWith({
    "POST /api/agent/weather": { body: { payment: { id: "p", status: "settled" }, data: { city: "Abuja", tempC: 31 } } },
  });
  const ok = await settled.client.buyWeather();
  assert.equal(ok.payment.status, "settled");
  assert.equal(ok.data.city, "Abuja");

  const blocked = clientWith({
    "POST /api/agent/weather": { status: 403, body: { payment: { id: "p", status: "blocked", reason: "cap" } } },
  });
  const no = await blocked.client.buyWeather();
  assert.equal(no.payment.status, "blocked");
  assert.equal(no.data, null);
});

test("weatherTerms() treats HTTP 402 as the expected answer", async () => {
  const terms = { amount: "0.10", asset: "XLM", network: "stellar:testnet", payTo: VENDOR };
  const { client } = clientWith({ "GET /api/weather": { status: 402, body: { error: "Payment Required", terms } } });
  assert.deepEqual(await client.weatherTerms(), terms);
});

test("approve()/freeze()/unfreeze() post the documented bodies", async () => {
  const { client, calls } = clientWith({
    "POST /api/approve": { body: { payment: { id: "pay_held", status: "settled", signatures: 2 } } },
    "POST /api/kill": (call) => ({ body: { frozen: call.body.frozen, txHash: "tx" } }),
  });
  assert.equal((await client.approve("pay_held")).signatures, 2);
  assert.deepEqual(calls[0].body, { id: "pay_held" });
  assert.equal((await client.freeze()).frozen, true);
  assert.deepEqual(calls[1].body, { frozen: true });
  assert.equal((await client.unfreeze()).frozen, false);
  assert.deepEqual(calls[2].body, { frozen: false });
  await assert.rejects(() => client.approve(), TypeError);
});

test("audit() verifies the hash chain locally and detects tampering", async () => {
  const { client } = clientWith({ "GET /api/state": { body: stateFixture() } });
  const audit = await client.audit({ limit: 2 });
  assert.equal(audit.valid, true);
  assert.equal(audit.count, 3);
  assert.equal(audit.entries.length, 2);

  const tampered = stateFixture();
  tampered.audit[0].event = "forged";
  const bad = clientWith({ "GET /api/state": { body: tampered } });
  assert.equal((await bad.client.audit()).valid, false);
  assert.equal(await verifyAuditChain([]), true);
});

test("alerts()/agents() fall back to state on 404, use the API when present", async () => {
  const legacy = clientWith({ "GET /api/state": { body: stateFixture({ frozen: true }) } });
  const { alerts, source } = await legacy.client.alerts();
  assert.equal(source, "derived-from-state");
  assert.deepEqual(alerts.map((a) => a.type), ["kill_switch_on", "approval_required", "payment_blocked"]);

  const { agents, source: agentSource } = await legacy.client.agents();
  assert.equal(agentSource, "derived-from-state");
  assert.equal(agents[0].publicKey, "GAGENT");

  const modern = clientWith({
    "GET /api/alerts": { body: { alerts: [{ type: "custom" }] } },
    "GET /api/agents": { body: { agents: [{ id: "agent-1" }, { id: "agent-2" }] } },
  });
  assert.equal((await modern.client.alerts()).source, "api");
  assert.equal((await modern.client.agents()).agents.length, 2);
});

test("HTTP and network failures throw SentinelError with status/code", async () => {
  const { client } = clientWith({ "POST /api/approve": { status: 400, body: { error: "No such pending approval" } } });
  await assert.rejects(() => client.approve("nope"), (err) => {
    assert.ok(err instanceof SentinelError);
    assert.equal(err.status, 400);
    assert.match(err.message, /No such pending approval/);
    return true;
  });

  const down = new SentinelClient({
    baseUrl: "http://sentinel.test",
    fetch: async () => { throw new Error("ECONNREFUSED"); },
  });
  await assert.rejects(() => down.state(), (err) =>
    err instanceof SentinelError && err.code === "network_error" && err.status === 0);
});

// ---- MCP protocol (unit) ----

const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });

test("MCP initialize + tools/list advertise the seven tools", async () => {
  const { client } = clientWith({});
  const init = await handleMessage(
    rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } }), client);
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "sentinel-for-stellar");
  assert.deepEqual(init.result.capabilities, { tools: {} });

  const list = await handleMessage(rpc("tools/list", {}, 2), client);
  assert.deepEqual(list.result.tools.map((t) => t.name), [
    "sentinel_state", "check_budget", "pay_within_policy", "buy_weather",
    "freeze", "unfreeze", "audit_verify",
  ]);
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(tool.description.length > 20);
  }
});

test("MCP tools/call check_budget runs against the client", async () => {
  const { client } = clientWith({ "GET /api/state": { body: stateFixture() } });
  const res = await handleMessage(
    rpc("tools/call", { name: "check_budget", arguments: { amount: 3, recipient: VENDOR } }, 3), client);
  assert.equal(res.result.isError, undefined);
  const budget = JSON.parse(res.result.content[0].text);
  assert.equal(budget.remainingToday, 18.5);
  assert.equal(budget.prediction.decision, "approval_required");
});

test("MCP errors: unknown tool/method, bad args as isError, notifications silent", async () => {
  const { client } = clientWith({});
  const unknownTool = await handleMessage(rpc("tools/call", { name: "nope", arguments: {} }), client);
  assert.equal(unknownTool.error.code, -32602);

  const unknownMethod = await handleMessage(rpc("resources/list", {}), client);
  assert.equal(unknownMethod.error.code, -32601);

  const badArgs = await handleMessage(
    rpc("tools/call", { name: "pay_within_policy", arguments: { recipient: VENDOR } }), client);
  assert.equal(badArgs.result.isError, true);
  assert.match(JSON.parse(badArgs.result.content[0].text).error, /amount/);

  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, client), null);
  assert.equal((await handleMessage(rpc("ping", {}), client)).result !== undefined, true);
});

test("MCP message parser handles NDJSON and Content-Length framing", () => {
  const seen = [];
  const parse = createMessageParser((raw) => seen.push(raw));
  parse('{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,');
  parse('"method":"ping"}\n');
  const framed = '{"jsonrpc":"2.0","id":3,"method":"ping"}';
  parse(`Content-Length: ${framed.length}\r\n\r\n${framed}`);
  assert.deepEqual(seen.map((s) => JSON.parse(s).id), [1, 2, 3]);
});

// ---- MCP stdio (end to end, spawned process + mock HTTP API) ----

test("MCP server over stdio: initialize, tools/list, tools/call check_budget", async () => {
  const api = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.startsWith("/api/state") ? stateFixture() : { ok: true }));
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${api.address().port}`;
  const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.js");
  const proc = spawn(process.execPath, [serverPath], {
    env: { ...process.env, SENTINEL_BASE_URL: baseUrl },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const lines = [];
    let buffer = "";
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; got: ${lines.join(" | ")}`)), 10_000);
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        buffer += chunk;
        while (buffer.includes("\n")) {
          const [line, ...rest] = buffer.split("\n");
          buffer = rest.join("\n");
          if (line.trim()) lines.push(JSON.parse(line));
        }
        if (lines.length >= 3) { clearTimeout(timer); resolve(); }
      });
      proc.on("error", reject);
    });
    const send = (msg) => proc.stdin.write(`${JSON.stringify(msg)}\n`);
    send(rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } }, 1));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send(rpc("tools/list", {}, 2));
    send(rpc("tools/call", { name: "check_budget", arguments: { amount: 0.1, recipient: VENDOR } }, 3));
    await done;

    const [init, list, call] = lines;
    assert.equal(init.id, 1);
    assert.equal(init.result.serverInfo.name, "sentinel-for-stellar");
    assert.equal(list.id, 2);
    assert.equal(list.result.tools.length, 7);
    assert.equal(call.id, 3);
    const budget = JSON.parse(call.result.content[0].text);
    assert.equal(budget.prediction.decision, "approved");
    assert.equal(budget.remainingToday, 18.5);
  } finally {
    proc.kill();
    api.close();
  }
});
