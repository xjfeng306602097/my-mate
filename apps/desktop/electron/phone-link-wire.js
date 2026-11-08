// Shared with the Android WebView. Keep SCTP messages below the negotiated minimum.
(() => {
function createWire(channel, onFrame) {
  const limit = 2 * 1024 * 1024;
  const chunkSize = 12 * 1024;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let chunks = [], size = 0;
  channel.binaryType = "arraybuffer";
  channel.onmessage = event => {
    try {
      const packet = new Uint8Array(event.data);
      if (packet.length < 2 || packet.length > chunkSize + 1 || packet[0] > 1) throw new Error("Invalid phone frame");
      size += packet.length - 1;
      if (size > limit) throw new Error("Phone frame exceeds limit");
      chunks.push(packet.subarray(1));
      if (!packet[0]) return;
      const result = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
      chunks = []; size = 0;
      onFrame(JSON.parse(decoder.decode(result)));
    } catch { channel.close(); }
  };
  return frame => {
    const data = encoder.encode(JSON.stringify(frame));
    if (channel.readyState !== "open" || data.length > limit || channel.bufferedAmount + data.length > limit) {
      channel.close();
      throw new Error("连接中断，请稍后重试。");
    }
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const part = data.subarray(offset, offset + chunkSize);
      const packet = new Uint8Array(part.length + 1);
      packet[0] = Number(offset + part.length === data.length);
      packet.set(part, 1);
      channel.send(packet);
    }
  };
}

async function gather(pc, description) {
  await pc.setLocalDescription(description);
  if (pc.iceGatheringState !== "complete") await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error("等待网络连接超时。")); }, 18_000);
    const cleanup = () => { clearTimeout(timer); pc.removeEventListener("icegatheringstatechange", changed); };
    const changed = () => { if (pc.iceGatheringState === "complete") { cleanup(); resolve(); } };
    pc.addEventListener("icegatheringstatechange", changed);
    changed();
  });
  return pc.localDescription.sdp;
}
globalThis.MyMatePhoneWire = Object.freeze({ createWire, gather });
})();
