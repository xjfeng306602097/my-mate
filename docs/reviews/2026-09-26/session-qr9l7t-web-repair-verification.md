# qr9l7t 网页研究链路修复验收

日期：2026-09-26。修复基线：`fa52e7d`。故障会话：`sess_20260926T010241683Z_000_qr9l7t`。

## 改动

| 故障 | 修复后的行为 | 回归覆盖 |
|---|---|---|
| 正文丢失 PDF/Excel 地址 | 保留解析后的绝对链接和标签；附件优先进入最多 100 条的 links 列表 | 相对链接、非法 scheme、超过 100 条导航链接 |
| 同 URL 的文本缓存吞掉 HTML/更长读取 | 缓存键包含规范 URL、格式、max_chars；浏览器 fallback 不被文本缓存短路 | text→html、短→长、重复请求预算 |
| 空搜索、验证页、数字百科内容被当作证据 | 返回 search_status/attempts；auto 最多尝试一个备用引擎；识别明确的数字百科误命中，保留跨语言结果 | 空结果、验证页、Bing 跳转、中文查询命中英文来源 |
| 取得 PDF 后仍拒绝解析 | 有界 Worker 提取 PDF 文字和 XLSX 单元格；CSV/TSV 保留表格标记 | 真实格式 fixture、坏 PDF、膨胀 ZIP、公式仅使用缓存值 |
| 越界分页只有错误而无恢复信息 | 授权与 digest 校验后，返回有效页范围、总页数、原始字节数及协议版本 | 越界、跨会话、digest、正常回读 |
| 缺少官方原表也标为完成 | 已尝试网页研究或明确指定在线来源时，普通页面/下载索引不满足原表门槛；完整 table/document 是必要条件；缺口保留 incomplete 并禁止自动重放 | 真实中文请求、general_direct、正向文档读取、HTTP 收尾、重启恢复 |
| 浏览器误拦 Fake-IP | isolated Electron partition 使用带认证的本机代理；公共 DNS 验证后直拨数字公共 IP；HTTPS 由浏览器对原域名校验证书 | DNS/私网、CONNECT/HTTP、关闭竞态、临时 Electron profile |

自动停止通过结构化 completion contract 表达，不依赖英文提示文本匹配。用户仍可提供来源或显式继续任务。

## 验收证据

1. Control Plane 共 126 项定向测试通过：Web/Artifact 组 45 项、Provider 组 60 项、loop/checkpoint 组 21 项。最后的微调另复验提取/loop 10 项和 HTTP/recovery 1 项，不重复计入总数。网络与模型 fixture 是确定性的，不称作真实模型 E2E。
2. 使用安全 Web 请求读取真实 WHO 目录，并从返回链接选择 PDF 简化表和 XLSX，均成功提取。对 48 月龄的 P3/P15/P50/P85/P97 做跨格式一致性断言，全部一致。此操作无模型参与，仅验证抓取、文档提取和数据保留。
3. 编译后的 `dist/src/web-document-reader.js` 能启动随构建复制的 MJS Worker 并解析 XLSX fixture，避免只在源码运行时成功。
4. Desktop 98 项测试通过。独立临时 profile 的真实 Electron 浏览器 smoke 分别覆盖模拟 Fake-IP DNS 和未模拟 DNS 两种模式，均断言页面包含 `Example Domain`；普通模式证据为 `output/web-research-hardening/electron-live-dns.log`。这不是整个桌面对话界面的全链路 E2E。

构建、质量门、文档链接检查和 diff 空白检查通过。完成契约采用持久化顶层 checkpoint 标记统一控制各恢复入口，没有为 HTTP 单独再写一套提示文字判断。

本机原始证据位于 `output/web-research-hardening/`：`combined-tests.tap`、`live-source-evidence.json`、`verified-evidence.json`、`compiled-worker.log`、`build.log`。输出目录被 Git 忽略，源码回归测试在仓库内。

真实来源：

- [WHO 身高标准目录](https://www.who.int/tools/child-growth-standards/standards/length-height-for-age)
- [从目录提取的 PDF 简化表](https://cdn.who.int/media/docs/default-source/child-growth/child-growth-standards/indicators/length-height-for-age/sft_lhfa_boys_p_2_5.pdf?sfvrsn=4d1adced_9)
- [从目录提取的 XLSX](https://cdn.who.int/media/docs/default-source/child-growth/child-growth-standards/indicators/length-height-for-age/tab_lhfa_boys_p_2_5.xlsx?sfvrsn=d6758a88_9)

## 边界与生效

- PDF/XLSX 下载上限 2 MiB；Worker 最长 10 秒；PDF 最多 50 页，表格最多 10,000 行，提取文本最多 100,000 字符，ZIP 声明展开尺寸最多 16 MiB。扫描 PDF/OCR、旧 XLS、加密或损坏文件不在本次支持范围。Worker 是资源隔离，不是操作系统沙箱。
- table/document 标记证明工具拿到了对应内容，不证明网站身份、年龄范围或模型引用绝对正确。未做真实 Provider 的医学数值生成质量验收；原会话推演值没有作为基准，也没有写回历史对话。
- 搜索备用源是有限恢复，不绕过 TLS、私网或访问权限检查。外站仍可能拒绝访问。
- pinned proxy 仅用于 isolated 浏览器。外部 Chrome/Edge 遇到 Fake-IP 仍关闭该路径并说明需要安全传输，不放开私网地址。
- 未修改日常 Provider、用户会话或配置，也未重启日常 Electron。运行中的旧进程不会自动获得源码修复；结束正在执行的任务后需要重启开发桌面及其后端，安装包用户需要重新构建版本。
- 自动审批拒绝删除测试临时 profile `C:\Users\shaw3\AppData\Local\Temp\my-mate-browser-smoke-yyLxvb`，因此保留该目录，没有换工具重试删除。
