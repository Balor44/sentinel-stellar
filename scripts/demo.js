// End-to-end demo against a running server (npm start in another terminal).
const B = process.env.BASE ?? "http://localhost:4021";
const post = async (u, b) => (await fetch(B + u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) })).json();
const state = await (await fetch(B + "/api/state")).json();
console.log("402 terms:", JSON.stringify((await (await fetch(B + "/api/weather")).json()).terms));
console.log("1 weather 0.10 XLM →", JSON.stringify((await post("/api/agent/weather")).payment));
console.log("2 overspend 999 →", JSON.stringify((await post("/api/pay", { amount: 999, recipient: state.accounts.vendor.publicKey, label: "overspend" })).payment));
console.log("3 rogue 0.5 →", JSON.stringify((await post("/api/pay", { amount: 0.5, recipient: state.accounts.rogue.publicKey, label: "rogue-payee" })).payment));
const big = (await post("/api/pay", { amount: 3, recipient: state.accounts.vendor.publicKey, label: "big-purchase" })).payment;
console.log("4 approval-required 3 XLM →", JSON.stringify(big));
console.log("4b owner co-sign →", JSON.stringify((await post("/api/approve", { id: big.id })).payment));
console.log("5 kill switch →", JSON.stringify(await post("/api/kill", { frozen: true })));
console.log("5b pay while frozen →", JSON.stringify((await post("/api/agent/weather")).payment));
console.log("6 unfreeze →", JSON.stringify(await post("/api/kill", { frozen: false })));
