function createRemoteBackground({ app, Tray, Menu, nativeImage, reveal, disable }) {
  const pixels = Buffer.alloc(16 * 16 * 4);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const white = y >= 5 && y <= 11 && (x === 4 || x === 7 || x === 10 || y === 5 && x >= 4 && x <= 10) || x === 12 && y === 11;
    const offset = (y * 16 + x) * 4;
    pixels[offset] = white ? 245 : 72; pixels[offset + 1] = white ? 247 : 100; pixels[offset + 2] = white ? 244 : 35; pixels[offset + 3] = 255;
  }
  const tray = new Tray(nativeImage.createFromBitmap(pixels, { width: 16, height: 16 }));
  tray.setToolTip("My Mate · 手机访问已开启，关闭窗口后继续运行");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开 My Mate", click: reveal },
    { label: "关闭手机访问", click: () => { void disable(); } },
    { type: "separator" },
    { label: "退出 My Mate 并停止任务", click: () => app.quit() },
  ]));
  tray.on("double-click", reveal);
  return tray;
}
module.exports = { createRemoteBackground };
