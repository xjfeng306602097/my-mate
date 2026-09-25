# UI/UX 复测脚本（doc 146）

截图输出到 `tmp/uiux-review/shots`（可用 `UIUX_SHOTS_DIR` 改）。doc 146 引用的截图在本机 `docs/evidence/uiux-review-20260924/`，该目录被 `.gitignore` 忽略，不入库。

用真实 Desktop（Electron）加一个本地确定性 Provider 复现 doc 146 的所有场景。内容是中文的真实业务口吻，不是验收 fixture 的机器串。

| 文件 | 作用 |
|---|---|
| `seed.mjs` | 在隔离的数据目录里建 workspace `default`、一个已验证的 Provider Connection（指向本机 4741）、Main Agent / Researcher / Writer / Reviewer |
| `provider.mjs` | OpenAI 兼容的确定性 Provider：普通回复、澄清提问、`dag_propose` 计划、审核先退回一次再通过、CRM 节点返回 503 |
| `main-eval.mjs` | 通过 Node inspector 在 Electron 主进程执行表达式（用来替换原生选目录对话框） |
| `drive.mjs` | 通过 CDP 连接渲染进程，执行步骤并截图 |

## 步骤

```bash
npm --prefix services/control-plane run build
export MY_MATE_DATA_DIR=$PWD/tmp/uiux-review/runtime
export MY_MATE_STORAGE_BACKEND=sqlite MY_MATE_SQLITE_PATH=$MY_MATE_DATA_DIR/_storage/control-plane.sqlite3
export MY_MATE_PROVIDER_SECRET_KEY=uiux-review-provider-secret-key-0123456789
node --experimental-sqlite apps/studio/scripts/uiux-review/seed.mjs
node apps/studio/scripts/uiux-review/provider.mjs &
MY_MATE_DESKTOP_CDP_PORT=9223 npm --prefix apps/desktop run dev -- --inspect=9229
node apps/studio/scripts/uiux-review/main-eval.mjs \
  "require('electron').dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['<某个空目录>'] })"
node apps/studio/scripts/uiux-review/drive.mjs "await shot('01-first-launch')"
```

## 场景（按 doc 146 的截图编号）

1. 首次启动 → Add Workspace → 新建 `pricing-research`（01）
2. 普通任务：`帮我给客户写一封本周项目进展的周报邮件，语气专业但简洁。`（02、03）
3. 澄清提问：`调研 Notion AI、飞书智能伙伴、钉钉 AI 助理三家竞品的定价……`（04）；追问 `……请分两路并行调研……`（05）
4. 自然说法的工作流：`用工作流并行调研……最后让审核把关。`（06）
5. 能通过拓扑解析的说法：`用工作流完成竞品定价调研：两个独立调研分支……全部完成之后汇总成对比表……最后审核把关。`（07–11）
6. 失败：`用工作流从 CRM 拉取上季度销售数据，再生成按区域汇总的销售报表。`（12）。`UIUX_CRM_FAILURES=<n>` 让 CRM 步骤先返回 n 次 503 再恢复；不设则一直失败（持续故障）。复测「服务恢复后重试」时，先不设变量跑到人工关卡，再用 `UIUX_CRM_FAILURES=0` 重启 provider，点 Retry this step。
7. 主 Agent 清单（直接任务的子任务）：`帮我起草 Runwise 3.2 的发布说明：先梳理本版全部改动，再按用户价值分组，最后写成一页中文说明。` Provider 逐步调用 `task_checklist_update`。`UIUX_STEP_DELAY_MS=<毫秒>` 让每一步（以及工作流节点的结果）晚一点返回，方便截到进行中的状态。
8. 改动后的复测（doc 146 §7「复测截图」）另外跑了：执行方式选 Plan as a workflow 后发送不含「工作流」字样的请求；首轮只提问的任务（`帮我整理一份 Runwise 下季度的发布节奏建议。`）。

视口：1920×1080、1440×900、1280×720、1024×768、768×1024、390×844。Linux 下没有微软雅黑，中英混排的字重差异以 Windows 实测为准。
