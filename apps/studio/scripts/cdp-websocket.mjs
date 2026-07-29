// Node 22 exposes a standards-compatible WebSocket. This small adapter keeps
// the CDP scripts independent from another workspace's node_modules while
// preserving the EventEmitter-shaped API used by the existing clients.
export class CdpWebSocket {
  #socket;
  #listeners = new Map();

  constructor(url) {
    this.#socket = new WebSocket(url);
    for (const eventName of ["open", "error", "close", "message"]) {
      this.#socket.addEventListener(eventName, (event) => {
        const payload = eventName === "message"
          ? event.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString("utf8")
            : event.data
          : event;
        for (const listener of [...(this.#listeners.get(eventName) || [])]) listener(payload);
      });
    }
  }

  on(eventName, listener) {
    const listeners = this.#listeners.get(eventName) || [];
    listeners.push(listener);
    this.#listeners.set(eventName, listeners);
    return this;
  }

  once(eventName, listener) {
    const wrapped = (payload) => {
      this.#listeners.set(eventName, (this.#listeners.get(eventName) || []).filter((candidate) => candidate !== wrapped));
      listener(payload);
    };
    return this.on(eventName, wrapped);
  }

  send(payload) {
    this.#socket.send(payload);
  }

  close() {
    this.#socket.close();
  }
}
