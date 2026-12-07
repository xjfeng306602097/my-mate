import { createPhoneTransport } from "./link-transport.js";

const $ = id => document.getElementById(id);
const android = window.MyMateAndroid;
const status = text => { $("link-message").textContent = text; };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export function installLink({ paired, lost }) {
  const transport = createPhoneTransport({ saved: android.getLink(), save: value => {
    if (!android.saveLink(value)) throw new Error("手机暂时无法保存配对信息。");
  }, onStatus: status, onLost: lost, allowLocal: android.isDebug() });
  const video = $("scan-camera");
  let scan = 0, decoder, reconnect, attempt = 0;

  function controls() {
    $("scan-start").hidden = transport.hasLink();
    $("link-retry").hidden = !transport.hasLink();
    $("link-forget").hidden = !transport.hasLink();
  }

  function stopScan() {
    scan++;
    video.srcObject?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
    video.hidden = true;
    $("scan-cancel").hidden = true;
    controls();
  }

  function qrDecoder() {
    decoder ||= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/jsqr.js";
      script.onload = () => resolve(window.jsQR);
      script.onerror = () => { decoder = null; reject(new Error("二维码扫描组件暂时无法启动。")); };
      document.head.append(script);
    });
    return decoder;
  }

  async function rejoin() {
    clearTimeout(reconnect);
    controls();
    if (!transport.hasLink()) { status(""); return; }
    status("正在连接电脑…");
    try { await paired(); attempt = 0; }
    catch (error) {
      controls(); status(error.message);
      if (!document.hidden && transport.hasLink()) reconnect = setTimeout(rejoin, Math.min(20_000, 1000 * 2 ** Math.min(++attempt, 5)));
    }
  }

  $("scan-start").addEventListener("click", async () => {
    const generation = ++scan;
    $("scan-start").hidden = true;
    $("scan-cancel").hidden = false;
    status("将电脑上的二维码放进取景框。");
    try {
      const read = await qrDecoder();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 640 } } });
      if (scan !== generation) { stream.getTracks().forEach(track => track.stop()); return; }
      video.srcObject = stream; video.hidden = false; await video.play();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      while (scan === generation) {
        if (video.readyState >= 2) {
          canvas.width = Math.min(640, video.videoWidth);
          canvas.height = Math.round(video.videoHeight * canvas.width / video.videoWidth);
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          const image = context.getImageData(0, 0, canvas.width, canvas.height);
          const code = read(image.data, image.width, image.height, { inversionAttempts: "dontInvert" });
          if (code?.data.startsWith("https://") && /#mymate-pair-[A-Za-z0-9_-]{43}$/u.test(code.data)) {
            stopScan();
            if (typeof android.openHttpsPairing !== "function") status("请更新 Android 版 My Mate 后再扫码。");
            else if (!android.openHttpsPairing(code.data)) status("公网配对地址无效，请在电脑上重新生成二维码。");
            else status("已扫码，正在连接电脑…");
            return;
          }
          if (code?.data.startsWith("mymate-phone:")) {
            stopScan(); status("已扫码，正在连接电脑…");
            try { await transport.pair(code.data); await rejoin(); }
            catch (error) { controls(); status(error.message); }
            return;
          }
        }
        await pause(120);
      }
    } catch {
      if (scan === generation) { stopScan(); status("无法打开相机，请在系统设置里允许相机访问后重试。"); }
    }
  });
  $("scan-cancel").addEventListener("click", () => { stopScan(); status(""); });
  $("link-retry").addEventListener("click", rejoin);
  $("link-forget").addEventListener("click", () => { clearTimeout(reconnect); transport.forget(); controls(); status(""); });
  $("link-manual").addEventListener("click", () => { stopScan(); android.openManual(); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { clearTimeout(reconnect); stopScan(); }
    else if (!$("link").hidden && transport.hasLink()) void rejoin();
  });
  window.addEventListener("online", () => { if (!$("link").hidden && transport.hasLink()) void rejoin(); });
  return { transport, rejoin, controls };
}

export async function saveArtifact(transport, path, label) {
  if (!android.beginSave(label)) throw new Error("请先完成当前文件的保存。");
  try {
    while (android.saveState() === "waiting") await pause(150);
    if (android.saveState() !== "ready") return;
    const response = await transport.request(path);
    if (!response.ok || !response.body) throw new Error("电脑暂时无法提供这个文件。");
    const reader = response.body.getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (!android.writeSaveChunk(btoa(String.fromCharCode(...part.value)))) throw new Error("保存文件失败。");
      }
      if (!android.finishSave(true)) throw new Error("保存文件失败。");
    } finally { await reader.cancel().catch(() => {}); }
  } finally { android.finishSave(false); }
}
