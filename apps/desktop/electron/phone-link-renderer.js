"use strict";
const { createWire, gather } = globalThis.MyMatePhoneWire;

const peers = new Map();
const relay = window.phoneLink;
const notify = (type, attempt, data) => relay.send({ type, attempt, ...data });

function close(attempt) {
  const peer = peers.get(attempt);
  if (!peer) return;
  peers.delete(attempt);
  peer.pc.close();
  notify("close", attempt);
}

async function answer(message) {
  const { attempt, iceServers, sdp } = message;
  const pc = new RTCPeerConnection({ iceServers });
  const peer = { pc, send: null };
  peers.set(attempt, peer);
  pc.ondatachannel = ({ channel }) => {
    if (peer.send || channel.label !== "my-mate-phone-v1") { channel.close(); return; }
    peer.send = createWire(channel, frame => notify("frame", attempt, { frame }));
    channel.onclose = () => close(attempt);
  };
  pc.onconnectionstatechange = () => { if (["closed", "failed"].includes(pc.connectionState)) close(attempt); };
  await pc.setRemoteDescription({ type: "offer", sdp });
  const reply = await gather(pc, await pc.createAnswer());
  if (peers.has(attempt)) notify("answer", attempt, { sdp: reply });
}

relay.receive(message => {
  const { type, attempt, frame } = message;
  if (type === "offer") { void answer(message).catch(() => close(attempt)); return; }
  if (type === "close") { close(attempt); return; }
  if (type === "frame") {
    try { peers.get(attempt)?.send?.(frame); } catch { close(attempt); }
  }
});
