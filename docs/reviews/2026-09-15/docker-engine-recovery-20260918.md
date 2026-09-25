# Docker Desktop 恢复与剩余阻塞（2026-09-18）

当前状态：Docker Desktop 已从 4.88.1 升级到 4.91.0，Engine 29.8.0 可运行，Artifact Worker 的真实 DOCX/XLSX 写入和读回通过。但正常重启仍会复现 Windows socket 访问错误；本次是恢复当前可用性，**尚未完成永久修复**。

## 已执行的修复

- 使用 Docker 官方 `docker desktop update --quiet` 完成升级，更新包签名有效，安装日志于 `2026-09-18T02:03:49.881802900Z` 记录 `Installation succeeded`。安装仍采用 WSL2 后端。
- 停止故障 Docker 进程后，仅将两个含零字节临时 socket 的目录改名保存并创建新目录：`%LOCALAPPDATA%\Docker\run` 和 `%LOCALAPPDATA%\docker-secrets-engine`。
- 没有重置 Docker、删除 WSL 分发或虚拟磁盘、清空镜像、修改安全软件配置，或触碰 My Mate 正常桌面 profile。
- 原有 7 个镜像的 10 个标签及完整 image ID 均保留；修复前没有容器。Docker 的官方升级/启动更新了 `settings-store.json` 和 `install-settings.json` 的文件哈希，旧 `settings.json` 哈希保持一致，不能声称所有设置文件逐字节不变。

## 根因已定位到的层次

4.88.1 在移除 `sailor-ingest.sock` 时返回 Win32 `1920 / ERROR_CANT_ACCESS_FILE`。4.90 官方发布说明确实包含 stuck socket 启动修复，但本机升级后的 4.91 仍无法将刚创建的 socket 重命名为 `.stale`。

4.91 的新端点启动于 `02:06:27Z`，引擎/API 可用；执行正常 `docker desktop restart --timeout 45` 后，于 `02:07:07.895Z` 再次出现相同错误。因此问题不是仅有旧版本遗留文件。

进一步使用 .NET 创建最小 AF_UNIX socket，排除了 My Mate 与 Docker 的业务逻辑：

| 检查 | 结果 |
| --- | --- |
| 工作区 tmp / `%LOCALAPPDATA%\Temp` 创建和删除 socket | 通过 |
| `%LOCALAPPDATA%` / `%LOCALAPPDATA%\Docker` 新子目录内创建 socket | 创建成功，删除报 1920 |
| 同一个失败 socket 连同目录移动到 Temp | 可读，tag 为 `0x80000023`（AF_UNIX），零长度 reparse data |
| 同一目录再移回 Docker，目录 ACL 不变 | 再次报 1920 |
| 提升到管理员后读取失败路径 | 仍报 1920 |
| AF_UNIX 驱动 / C 盘状态 | 驱动运行中；NTFS，Healthy / OK |

故障跟随路径，不能解释为镜像损坏、普通权限不足或 socket 文件内容损坏。管理员只读诊断发现 C 盘加载了 Norton / Gen Digital 的 `nllSP`、`nllMonFlt`、`nllSnx` 文件过滤驱动，也有 Windows 系统过滤驱动。**尚未通过受控对照证明某个驱动是原因，不能直接认定 Norton 为根因。**

测试过将独立 socket 目录通过 Junction 暴露到原路径，绑定未通过；该方案未应用于 Docker 的实际目录，测试 Junction 已移除。

## 验证证据

证据目录：`output/docker-engine-recovery-20260918/`。

- `version-current.json`：恢复后 Docker Desktop 4.91.0 / Engine 29.8.0。
- `official-upgrade-completion.log`、`restart-failure-4.91.log`：官方升级成功与后续重启失败。
- `preservation-check.json`：原有 10 个标签全部保留；设置文件并非全部哈希不变。
- `artifact-worker-check.json`：`my-mate-artifact-worker:0.2.0` 在 `--pull=never --network=none --read-only`、可写 tmpfs 和明确输出挂载下，生成并读回 DOCX/XLSX。
- `engine-check-after-upgrade.docx`、`engine-check-after-upgrade.xlsx`：实际输出文件。这是容器及 Office 库检查，不是完整应用端文件交付 E2E。
- `afunix-path-comparison.json`、`host-admin-diagnostics.txt`：路径对照与管理员只读诊断。
- `preserved-endpoint-directories.json`：每次隔离保留的旧端点目录，没有删除原端点。
- `runtime-worker-smoke-after-fixture-fix.log`：隔离 Runtime Worker Docker 集成测试通过，包含两个确定性节点、结果交接、评分/trace/replay，结束时活动 jobs/workers/leases 清零，没有遗留测试容器。使用本机已有 `my-mate-runtime-worker:0.1.0-e2e-local` 镜像，未重建镜像；该证据不代表所有最新 Worker 源码已进入此旧镜像。

首次 Worker smoke 失败原因是测试入口没有向 Control Plane 与 Gateway 注入同一内部认证密钥，doctor 请求返回 `401 trusted_identity_secret_missing`（`runtime-worker-doctor-retry.json`），不是 Docker 引擎失效。已修正 `scripts/runtime-worker-docker-smoke.mjs`：生成进程内随机密钥供两个隔离服务使用，不依赖或输出真实密钥；doctor 非零退出时保留 stdout 的健康报告并记录 stderr。语法检查与修复后的隔离 smoke 均通过。

## 尚待完成

1. 通过受控的文件过滤兼容性诊断，确定 AppData 路径为何拒绝 AF_UNIX 重解析点。若需要安全软件例外测试，应由用户明确同意，仅限上述两个临时 socket 目录，测试后恢复设置；不能通过关闭整个防护、改 ACL 或重置 WSL 来猜测修复。
2. 完成至少两轮正常 Docker Desktop 重启后，再将宿主恢复标记为持久通过。
3. 已有镜像的 Runtime Worker Docker 集成验证通过。隔离的真实 Skill E2E、最新源码镜像验收和原生 Electron E2E 仍属于独立验收项，不能由本轮容器检查替代。

官方版本说明：https://docs.docker.com/desktop/release-notes/#4900
