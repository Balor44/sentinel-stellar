// Type definitions for sentinel-for-stellar-sdk (see index.js).

export interface SentinelClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  agentId?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface Payment {
  id: string;
  label: string;
  amount: number;
  recipient: string;
  status: "settled" | "blocked" | "approval_required";
  reason?: string;
  trace?: string[];
  txHash?: string;
  explorer?: string;
  signatures?: number;
  agentId?: string;
  [key: string]: unknown;
}

export interface BudgetPrediction {
  amount: number;
  recipient: string | null;
  decision: "approved" | "approval_required" | "blocked";
  reasons: string[];
}

export interface BudgetCheck {
  frozen: boolean;
  balance: number | null;
  spentToday: number;
  dailyCap: number;
  remainingToday: number;
  perTxLimit: number;
  approvalThreshold: number;
  allowlist: string[];
  prediction: BudgetPrediction | null;
}

export class SentinelError extends Error {
  status: number;
  body: unknown;
  code: string;
  constructor(
    message: string,
    info?: { status?: number; body?: unknown; code?: string; cause?: unknown },
  );
}

export class SentinelClient {
  constructor(options?: SentinelClientOptions | string);
  baseUrl: string;
  agentId?: string;
  health(): Promise<Record<string, unknown>>;
  state(opts?: { agentId?: string }): Promise<Record<string, any>>;
  weatherTerms(): Promise<{
    amount: string;
    asset: string;
    network: string;
    payTo: string;
    description?: string;
    [key: string]: unknown;
  }>;
  checkBudget(opts?: {
    amount?: number | string;
    recipient?: string;
    agentId?: string;
  }): Promise<BudgetCheck>;
  payWithinPolicy(payment: {
    amount: number | string;
    recipient: string;
    label?: string;
    agentId?: string;
  }): Promise<Payment>;
  buyWeather(opts?: { agentId?: string }): Promise<{
    payment: Payment | null;
    data: Record<string, unknown> | null;
  }>;
  approve(idOrOpts: string | { id: string; agentId?: string }): Promise<Payment>;
  freeze(opts?: { agentId?: string }): Promise<{
    frozen: boolean;
    txHash?: string;
    explorer?: string;
    [key: string]: unknown;
  }>;
  unfreeze(opts?: { agentId?: string }): Promise<{
    frozen: boolean;
    txHash?: string;
    explorer?: string;
    [key: string]: unknown;
  }>;
  audit(opts?: { agentId?: string; limit?: number }): Promise<{
    valid: boolean | null;
    serverValid: boolean | null;
    count: number;
    entries: Record<string, unknown>[];
  }>;
  agents(): Promise<{ agents: Record<string, unknown>[]; source: "api" | "derived-from-state" }>;
  alerts(opts?: { agentId?: string; limit?: number }): Promise<{
    alerts: Record<string, unknown>[];
    source: "api" | "derived-from-state";
  }>;
}

export function predictDecision(args: {
  policy?: {
    perTxLimit?: number;
    dailyCap?: number;
    approvalThreshold?: number;
    allowlist?: string[];
  };
  amount: number | string;
  recipient?: string;
  spentToday?: number;
  frozen?: boolean;
}): BudgetPrediction;

export function verifyAuditChain(
  entries: Record<string, unknown>[],
): Promise<boolean | null>;

export default SentinelClient;
