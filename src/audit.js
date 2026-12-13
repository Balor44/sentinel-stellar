import { createHash } from "node:crypto";
// Hash-chained audit log: each entry commits to the previous entry's hash,
// so tampering with history is detectable via verifyChain().
export function appendAudit(log, entry, at) {
  const prevHash = log.length ? log[log.length - 1].hash : "GENESIS";
  const { at: entryAt, ...rest } = entry;
  const body = { ...rest, prevHash, at: at ?? entryAt ?? new Date().toISOString() };
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const full = { ...body, hash };
  log.push(full);
  return full;
}
export function verifyChain(log) {
  let prev = "GENESIS";
  for (const e of log) {
    if (e.prevHash !== prev) return false;
    const { hash, ...body } = e;
    if (createHash("sha256").update(JSON.stringify(body)).digest("hex") !== hash) return false;
    prev = hash;
  }
  return true;
}
