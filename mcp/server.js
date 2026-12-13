#!/usr/bin/env node
// Sentinel for Stellar — MCP server (stdio, zero dependencies).
//
// Exposes Sentinel's policy-gated agent payments as Model Context
// Protocol tools so an LLM host (Claude Desktop, Cursor, ...) can check
// budgets, pay within policy, buy the paid weather API, verify the audit
// chain, and — as an owner control — freeze/unfreeze the agent.
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout, per the MCP
// stdio spec. Content-Length-framed input is also accepted. All logging
// goes to stderr; stdout carries protocol messages only.
//
// Config (environment):
//   SENTINEL_BASE_URL  Sentinel deployment (default: public testnet demo)
//   SENTINEL_AGENT_ID  Optional default agent id (multi-agent deployments)

import { pathToFileURL } from "node:url";
import { SentinelClient } from "../sdk/index.js";

export const SERVER_INFO = { name: "sentinel-for-stellar", version: "0.1.0" };
export const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const agentIdProp = {
  type: "string",
  description: "Optional agent id on multi-agent deployments. Omit for the default agent.",
};

/** Tool definitions advertised via tools/list. */
export const TOOLS = [
  {
    name: "sentinel_state",
    description:
      "Full Sentinel state: agent/owner/vendor accounts, policy (per-tx limit, daily cap, approval threshold, allowlist), payments, audit chain, and whether the kill switch is active. Read-only.",
    inputSchema: {
      type: "object",
      properties: { agentId: agentIdProp },
      additionalProperties: false,
    },
  },
  {
    name: "check_budget",
    description:
      "Budget snapshot before spending: spent/remaining today, limits, frozen flag, and — when amount (and optionally recipient) is given — a prediction of the policy decision (approved / approval_required / blocked). Makes no payment.",
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "number", description: "Candidate payment amount in XLM (testnet)." },
        recipient: { type: "string", description: "Candidate recipient Stellar public key (G...)." },
        agentId: agentIdProp,
      },
      additionalProperties: false,
    },
  },
  {
    name: "pay_within_policy",
    description:
      "Pay XLM (Stellar testnet) through Sentinel policy. The payment settles only if it passes the kill switch, allowlist, per-transaction limit, and daily cap; amounts above the approval threshold are held for owner co-sign. Blocked/held outcomes are returned as data with status and reason, not errors.",
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "number", description: "Amount in XLM (testnet). Must be > 0." },
        recipient: { type: "string", description: "Recipient Stellar public key (G...). Must be allowlisted to settle." },
        label: { type: "string", description: "Human-readable label recorded with the payment." },
        agentId: agentIdProp,
      },
      required: ["amount", "recipient"],
      additionalProperties: false,
    },
  },
  {
    name: "buy_weather",
    description:
      "Buy the x402-style paid weather API through Sentinel: policy-checks and settles 0.10 XLM on Stellar testnet, then returns the weather data. If policy blocks/holds the payment, data is null and the payment outcome explains why.",
    inputSchema: {
      type: "object",
      properties: { agentId: agentIdProp },
      additionalProperties: false,
    },
  },
  {
    name: "freeze",
    description:
      "OWNER CONTROL: engage the kill switch. The agent signer is disabled on-chain (master weight set to 0), so the agent cannot sign any payment until unfrozen. Stellar testnet.",
    inputSchema: {
      type: "object",
      properties: { agentId: agentIdProp },
      additionalProperties: false,
    },
  },
  {
    name: "unfreeze",
    description:
      "OWNER CONTROL: release the kill switch, restoring the agent signer's on-chain weight so policy-gated payments can settle again. Stellar testnet.",
    inputSchema: {
      type: "object",
      properties: { agentId: agentIdProp },
      additionalProperties: false,
    },
  },
  {
    name: "audit_verify",
    description:
      "Verify Sentinel's hash-chained audit log (recomputed locally from the state payload) and return the most recent entries. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, description: "Most recent entries to include (default 10). Verification covers the full chain." },
        agentId: agentIdProp,
      },
      additionalProperties: false,
    },
  },
];

const TOOL_HANDLERS = {
  sentinel_state: (client, args) => client.state({ agentId: args.agentId }),
  check_budget: (client, args) =>
    client.checkBudget({ amount: args.amount, recipient: args.recipient, agentId: args.agentId }),
  pay_within_policy: (client, args) =>
    client.payWithinPolicy({
      amount: args.amount, recipient: args.recipient,
      label: args.label ?? "mcp-payment", agentId: args.agentId,
    }),
  buy_weather: (client, args) => client.buyWeather({ agentId: args.agentId }),
  freeze: (client, args) => client.freeze({ agentId: args.agentId }),
  unfreeze: (client, args) => client.unfreeze({ agentId: args.agentId }),
  audit_verify: (client, args) =>
    client.audit({ agentId: args.agentId, limit: args.limit ?? 10 }),
};

function validateArgs(name, args) {
  if (args === undefined) return {};
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError(`Tool ${name}: arguments must be an object.`);
  }
  if (name === "pay_within_policy") {
    if (typeof args.amount !== "number" || !Number.isFinite(args.amount)) {
      throw new TypeError("Tool pay_within_policy: `amount` (number, XLM) is required.");
    }
    if (typeof args.recipient !== "string" || !args.recipient) {
      throw new TypeError("Tool pay_within_policy: `recipient` (Stellar public key) is required.");
    }
  }
  if (name === "check_budget" && args.amount !== undefined
      && (typeof args.amount !== "number" || !Number.isFinite(args.amount))) {
    throw new TypeError("Tool check_budget: `amount` must be a number (XLM).");
  }
  return args;
}

const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolText = (value, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

/**
 * Handle one JSON-RPC message. Returns the response object, or null for
 * notifications (no reply). Exported for tests; the stdio loop below is
 * a thin shell around this.
 * @param {Object} msg Parsed JSON-RPC message.
 * @param {SentinelClient} client
 * @returns {Promise<Object|null>}
 */
export async function handleMessage(msg, client) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id ?? null, -32600, "Invalid Request");
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const id = msg.id ?? null;
  try {
    switch (msg.method) {
      case "initialize":
        return result(id, {
          protocolVersion: msg.params?.protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return result(id, {});
      case "tools/list":
        return result(id, { tools: TOOLS });
      case "tools/call": {
        const name = msg.params?.name;
        const handler = TOOL_HANDLERS[name];
        if (!handler) return rpcError(id, -32602, `Unknown tool: ${String(name)}`);
        try {
          const args = validateArgs(name, msg.params?.arguments);
          return result(id, toolText(await handler(client, args)));
        } catch (err) {
          // Tool execution errors are results with isError, per MCP spec,
          // so the model can see and react to them.
          return result(id, toolText(
            { error: String(err?.message ?? err), status: err?.status ?? undefined }, true));
        }
      }
      default:
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    return isNotification ? null : rpcError(id, -32603, `Internal error: ${err?.message ?? err}`);
  }
}

/** Build a client from environment config. */
export function clientFromEnv(env = process.env) {
  return new SentinelClient({
    baseUrl: env.SENTINEL_BASE_URL ?? "https://sentinel-stellar.vercel.app",
    agentId: env.SENTINEL_AGENT_ID || undefined,
  });
}

/**
 * Split a stdin chunk stream into JSON-RPC messages. Supports both
 * newline-delimited JSON (MCP stdio spec) and Content-Length framing.
 * Exported for tests.
 */
export function createMessageParser(onMessage) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    for (;;) {
      const framed = /^Content-Length:\s*(\d+)\r?\n\r?\n/i.exec(buffer);
      if (framed) {
        const length = Number(framed[1]);
        const start = framed[0].length;
        if (buffer.length < start + length) return; // wait for the rest
        const raw = buffer.slice(start, start + length);
        buffer = buffer.slice(start + length);
        onMessage(raw);
        continue;
      }
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onMessage(line);
    }
  };
}

export function serveStdio(client = clientFromEnv()) {
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  // Serialize handling so responses stay in request order even when a
  // tool call awaits the network.
  let queue = Promise.resolve();
  const enqueue = (raw) => {
    queue = queue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        send(rpcError(null, -32700, "Parse error"));
        return;
      }
      const response = await handleMessage(msg, client);
      if (response) send(response);
    }).catch((err) => console.error("sentinel-mcp:", err));
  };
  const parse = createMessageParser(enqueue);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", parse);
  console.error(
    `sentinel-for-stellar MCP server ready (baseUrl=${client.baseUrl}, tools=${TOOLS.map((t) => t.name).join(",")})`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) serveStdio();
