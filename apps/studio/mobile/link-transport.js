import "./phone-link-wire.js";
const { createWire, gather } = globalThis.MyMatePhoneWire;

const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const fromBase64 = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
const toBase64Url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encoder = new TextEncoder();
const failure = message => new Error(message || "暂时连不上电脑，请稍后重试。");
const privateIpv4 = /^(?:10\.[0-9]{1,3}|192\.168|172\.(?:1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}$/u;

function validateLink(data, allowLocal) {
  const credential = data?.invite || data?.token;
  if (data?.v !== 1 || typeof data.route !== "string" || !secretPattern.test(data.route) || typeof data.key !== "string"
      || !/^[A-Za-z0-9_-]{122}$/.test(data.key) || typeof credential !== "string" || !secretPattern.test(credential)) {
    throw failure("请扫描电脑端 My Mate 显示的配对二维码。");
  }
  const relay = new URL(data.relay);
  const lan = relay.protocol === "https:" && secretPattern.test(data.pin || "") && !!relay.port && privateIpv4.test(relay.hostname);
  if ((!lan && relay.protocol !== "wss:" && !(allowLocal && relay.protocol === "ws:" && relay.hostname === "127.0.0.1"))
      || relay.username || relay.password || relay.search || relay.hash || relay.pathname !== "/") throw failure("二维码中的连接地址无效。");
  return { v: 1, route: data.route, key: data.key, relay: relay.origin, ...(lan ? { pin: data.pin } : {}),
    ...(data.invite ? { invite: data.invite } : { token: data.token }) };
}

export function parseInvitation(text, allowLocal = false) {
  if (typeof text !== "string" || !/^mymate-phone:[A-Za-z0-9_-]{1,2000}$/.test(text)) throw failure("请扫描电脑端 My Mate 显示的配对二维码。");
  return validateLink(JSON.parse(new TextDecoder().decode(fromBase64(text.slice(13)))), allowLocal);
}

export async function verifyAnswer(link, nonce, offer, answer) {
  if (typeof answer.sdp !== "string" || answer.sdp.length > 64 * 1024 || !/^[A-Za-z0-9_-]{86}$/.test(answer.signature)) return false;
  const key = await crypto.subtle.importKey("spki", fromBase64(link.key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const hash = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(offer))));
  const data = encoder.encode(JSON.stringify(["my-mate-phone-link-v1", link.route, nonce, hash, answer.sdp]));
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64(answer.signature), data);
}

async function dial(link, onFrame, onClose, onStatus, registerCancel) {
  const url = `${link.relay}/v1/phone/${link.route}`;
  const signaling = link.pin ? null : new WebSocket(url);
  const nonce = crypto.randomUUID();
  let pc, channel, send, offer, disconnectedTimer, settled = false, authenticated = false;
  let signalStep = 0;
  const dispose = () => {
    clearTimeout(disconnectedTimer);
    if (acceptLanEvent) globalThis.removeEventListener("my-mate-lan-answer", acceptLanEvent);
    pc?.close(); signaling?.close();
  };
  let acceptLanEvent;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(failure("连接超时，请确认电脑保持在线。")), 65_000);
    function fail(error) {
      if (settled) return;
      settled = true; clearTimeout(timer); dispose(); reject(error);
    }
    registerCancel(() => fail(failure("连接已取消。")));
    const processSignal = async data => {
      try {
        const message = JSON.parse(data);
        if (message.type === "ice" && signalStep === 0) {
          signalStep = 1;
          pc = new RTCPeerConnection({ iceServers: message.iceServers });
          channel = pc.createDataChannel("my-mate-phone-v1");
          send = createWire(channel, frame => {
            if (frame.type === "confirming") return onStatus("请在电脑上确认配对");
            if (frame.type === "rejected" || frame.type === "retry") return fail(Object.assign(failure(frame.message), { rejected: frame.type === "rejected" }));
            if (!settled && frame.type === "authenticated" && secretPattern.test(frame.token)) {
              settled = true; authenticated = true; clearTimeout(timer);
              resolve({ send, close: dispose, token: frame.token });
              return;
            }
            if (settled) onFrame(frame);
          });
          channel.onopen = () => {
            try { send({ type: "auth", ...(link.invite ? { invite: link.invite, name: "Android 手机" } : { token: link.token }) }); }
            catch (error) { fail(error); }
          };
          const disconnect = () => {
            if (!settled) { fail(failure()); return; }
            if (authenticated) { authenticated = false; dispose(); onClose(); }
          };
          channel.onclose = disconnect;
          pc.onconnectionstatechange = () => {
            clearTimeout(disconnectedTimer);
            if (pc.connectionState === "failed") disconnect();
            if (pc.connectionState === "disconnected") disconnectedTimer = setTimeout(disconnect, 5000);
          };
          offer = await gather(pc, await pc.createOffer());
          if (settled) return;
          const payload = JSON.stringify({ type: "offer", nonce, sdp: offer });
          if (signaling) signaling.send(payload);
          else globalThis.MyMateAndroid.exchangeLanOffer(nonce, url, link.pin, payload);
        } else if (message.type === "answer" && signalStep === 1 && offer) {
          signalStep = 2;
          if (!await verifyAnswer(link, nonce, offer, message)) return fail(failure("无法验证电脑身份，请在电脑上重新扫码配对。"));
          if (!settled) await pc.setRemoteDescription({ type: "answer", sdp: message.sdp });
        } else if (message.type === "identity_error") fail(failure("无法验证电脑身份，请在电脑上重新扫码配对。"));
        else fail(failure(message.type === "busy" ? "连接请求较多，请稍后重试。"
          : link.pin ? "无法通过 Wi-Fi 连接电脑，请检查两台设备的网络和电脑防火墙。" : "电脑暂时离线，请确认 My Mate 正在运行。"));
      } catch (error) { fail(error); }
    };
    if (signaling) {
      signaling.onclose = () => { if (signalStep < 2) fail(failure()); };
      signaling.onmessage = event => { void processSignal(event.data); };
    } else if (typeof globalThis.MyMateAndroid?.exchangeLanOffer === "function") {
      acceptLanEvent = event => {
        if (event.detail?.id !== nonce) return;
        globalThis.removeEventListener("my-mate-lan-answer", acceptLanEvent);
        void processSignal(event.detail.response);
      };
      globalThis.addEventListener("my-mate-lan-answer", acceptLanEvent);
      void processSignal('{"type":"ice","iceServers":[]}');
    } else fail(failure("请更新 Android 版 My Mate 后再扫码。"));
  });
}

export function createPhoneTransport({ saved, save, onStatus, onLost = () => {}, allowLocal = false }) {
  let link = null, live = null, dialing = null, cancelDial = null, sequence = 0;
  const http = new Map(), sockets = new Map();
  try { if (saved) link = validateLink(JSON.parse(saved), allowLocal); } catch { save(""); }
  const next = () => String(++sequence);

  function dropped() {
    live = null;
    for (const request of http.values()) {
      clearTimeout(request.timer);
      if (request.body) request.body.error(failure()); else request.reject(failure());
      request.pulled?.();
    }
    http.clear();
    for (const socket of sockets.values()) { socket.readyState = WebSocket.CLOSED; socket.onclose?.({ code: 1006 }); }
    sockets.clear();
    onLost();
  }

  function received(frame) {
    const socket = sockets.get(frame.id);
    if (socket) {
      if (frame.type === "opened") { socket.readyState = WebSocket.OPEN; socket.onopen?.(); }
      if (frame.type === "event") socket.onmessage?.({ data: frame.text });
      if (frame.type === "closed") { sockets.delete(frame.id); socket.readyState = WebSocket.CLOSED; socket.onclose?.({ code: frame.code }); }
      return;
    }
    const request = http.get(frame.id);
    if (!request) return;
    const clear = () => { clearTimeout(request.timer); http.delete(frame.id); };
    if (frame.type === "failure") {
      clear(); if (request.body) request.body.error(failure(frame.message)); else request.reject(failure(frame.message));
      request.pulled?.();
    } else if (frame.type === "headers" && !request.body) {
      clearTimeout(request.timer);
      if ([204, 205, 304].includes(frame.status)) {
        clear(); live.send({ type: "cancel", id: frame.id });
        request.resolve(new Response(null, { status: frame.status, headers: frame.headers }));
        return;
      }
      const body = new ReadableStream({
        start(controller) { request.body = controller; },
        pull() {
          live.send({ type: "pull", id: frame.id });
          return new Promise(resolve => {
            request.pulled = resolve;
            request.timer = setTimeout(() => {
              clear(); request.body.error(failure("读取电脑响应超时。")); resolve();
              try { live?.send({ type: "cancel", id: frame.id }); } catch {}
            }, 30_000);
          });
        },
        cancel() { clear(); request.pulled?.(); try { live?.send({ type: "cancel", id: frame.id }); } catch {} },
      });
      request.resolve(new Response(body, { status: frame.status, headers: frame.headers }));
    } else if (frame.type === "data" && request.body && request.pulled) {
      clearTimeout(request.timer); request.body.enqueue(fromBase64(frame.bytes)); request.pulled(); request.pulled = null;
    } else if (frame.type === "end" && request.body) {
      clear(); request.body.close(); request.pulled?.();
    }
  }

  async function ensure() {
    if (live) return live;
    if (dialing) return dialing;
    if (!link) throw failure("请先扫码配对。");
    const target = link;
    dialing = dial(target, received, dropped, onStatus, cancel => { cancelDial = cancel; }).then(result => {
      if (link !== target) { result.close(); throw failure("连接已切换。"); }
      const { invite, ...identity } = link;
      link = { ...identity, token: result.token };
      try { save(JSON.stringify(link)); } catch (error) { result.close(); throw error; }
      live = result;
      return live;
    }).catch(error => {
      if (error.rejected && link === target) { link = null; save(""); }
      throw error;
    }).finally(() => { dialing = null; cancelDial = null; });
    return dialing;
  }

  return {
    hasLink: () => Boolean(link),
    async pair(text) {
      if (live || dialing) throw failure("请先断开当前电脑。");
      link = parseInvitation(text, allowLocal);
      await ensure();
    },
    forget() { cancelDial?.(); const current = live; link = null; save(""); if (current) current.close(); else dropped(); },
    async request(path, options = {}) {
      const active = await ensure();
      const id = next();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { http.delete(id); reject(failure("电脑响应超时。")); }, 30_000);
        http.set(id, { resolve, reject, timer });
        try { active.send({ type: "http", id, path, method: options.method || "GET", body: options.body, csrf: options.headers?.["x-csrf-token"] }); }
        catch (error) { clearTimeout(timer); http.delete(id); reject(error); }
      });
    },
    open(path, csrf) {
      const id = next();
      const socket = { readyState: WebSocket.CONNECTING, send(text) { live.send({ type: "send", id, text }); },
        close() { sockets.delete(id); this.readyState = WebSocket.CLOSED; try { live?.send({ type: "close", id }); } catch {} } };
      sockets.set(id, socket);
      void ensure().then(active => { if (sockets.has(id)) active.send({ type: "open", id, path, csrf }); }).catch(() => {
        if (sockets.delete(id)) { socket.readyState = WebSocket.CLOSED; socket.onclose?.({ code: 1006 }); }
      });
      return socket;
    },
  };
}
