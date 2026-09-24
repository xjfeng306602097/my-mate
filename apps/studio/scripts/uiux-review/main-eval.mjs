// Evaluate an expression in the Electron main process via the Node inspector.
const [target] = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
};
const send = (method, params) => new Promise((resolve) => { const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })); });
await send("Runtime.enable", {});
const result = await send("Runtime.evaluate", { expression: process.argv[2], awaitPromise: true, returnByValue: true, includeCommandLineAPI: true });
console.log(JSON.stringify(result.result?.result?.value ?? result.result, null, 2));
ws.close();
