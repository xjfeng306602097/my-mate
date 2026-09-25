# Harness 优化续验收记录（2026-09-24）

## 本轮完成

- Electron 启动器在应用路径前提升 `--user-data-dir`、`--remote-debugging-port`、`--disable-gpu`，修复隔离 profile/CDP 参数被当作应用参数的问题。
- 新增启动器顺序回归测试；Desktop 检查通过 92/92。
- 恢复 Studio 渲染测试的 `readSource` 辅助入口，并保留 GenUI hydration 的应用边界入口。
- Mermaid 源码回退动作保留应用契约标记，Studio 检查通过 505/505。
- Control Plane TypeScript 检查通过。

## 验证结果

- `npm --prefix apps/studio run check`：505 passed。
- `npm --prefix apps/desktop run check`：92 passed。
- `npm --prefix services/control-plane run check`：passed。
- Electron 隔离 profile 试跑：CDP `/json/version` 可用，日志推进到 `window-created`。

## 尚未闭环

- 完整 Electron UI resilience E2E 仍需 Control Plane/Gateway/Studio 三个本地服务同时运行；当前工作区未启动 6373/6374，不能把该项记为通过。隔离 Electron 后续退出发生在 service supervisor 启动阶段，已排除 CDP 参数和单实例锁为根因。
- `npm run check:quality:all` 仍被质量门禁拦截：新路由目录规则、`permission-intent.ts` 文本规则，以及若干新增测试中的显式 `any`。这些属于待治理项，不能用注释掩盖。
- 发布工作区仍有大量未提交改动，因此不能生成干净提交绑定的安装包/hash，也不能宣称生产发布验收完成。
- 真实 Provider、重启恢复和多进程 Electron 全链路证据仍待在干净版本上补采。

