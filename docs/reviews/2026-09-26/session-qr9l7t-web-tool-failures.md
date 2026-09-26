# 会话 qr9l7t 工具失败诊断

日期：2026-09-26。会话：`sess_20260926T010241683Z_000_qr9l7t`。诊断源码基线：`fa52e7d`。

本文记录修复前的故障；后续实现和验收见 [修复验收记录](session-qr9l7t-web-repair-verification.md)。以下“当前”指诊断时的源码与运行环境，不代表修复后的状态。

证据来自日常 Gateway 的只读会话详情、源码核查、当前 DNS 查询，以及独立进程中的链接提取/结果分页探针。未重新执行该会话、修改 Provider 或变更网络防护。

## 结论

该会话的主要问题在网页研究链路，不是 DAG 派工，也未出现上一轮的 Windows 写入助手错误。网页搜索缺少有效结果，正文提取丢掉附件链接，HTML 请求被旧文本缓存替代，浏览器兜底被网络防护拦截；模型随后猜测下载地址，消耗抓取预算，最后输出未经官方原表核实的推演数据。

持久化记录共 32 个 Action，21 成功、11 失败。这是 Action 数，不把尚未建立 Action 就被工具投影拒绝的请求混入统计。

| 失败类别 | 次数 | 证据 |
|---|---:|---|
| `web_fetch_http_error`，HTTP 404 | 6 | 错误的 WHO 页面路径和多个未验证的 PDF 路径 |
| `web_fetch_binary_unsupported` | 1 | CDC PDF 返回 `application/pdf`，当前工具明确不解析二进制内容 |
| `web_fetch_access_denied`，HTTP 403 | 1 | CDC HTML 页面拒绝直接请求 |
| `browser_url_private` | 1 | 上述 403 的自动浏览器兜底被拒绝，是同一失败链上的另一个 Action |
| `tool_result_page_out_of_range` | 2 | 请求 WHO 结果的第 2、3 页，实际只有 1 页 |

## 确定的实现问题

### 1. 网页提取丢失可继续访问的链接

`services/control-plane/src/web-capabilities.ts` 的 `extractedHtml()` 使用节点 `textContent`，未保留锚点的 `href`。会话拿到 WHO 页面的 “Download: PDF | Excel” 和表格名称，却没有附件地址。

独立探针输入带有 PDF 和 Excel 锚点的 HTML，实际返回 `Boys table PDF | Excel`，`link_retained=false`。这是确定可复现的实现缺口。

### 2. 网页缓存忽略请求格式和输出长度

`services/control-plane/src/conversation-tools.ts` 中 `fetched_pages` 只按 URL 查询。命中后立即返回先前结果，没有对齐新请求的 `format`、`max_chars`。

会话的 `act_20260926T010510684Z_000_o5pnt1` 请求 `format=html, max_chars=100000`，实际结果却是 `format=text, cache_hit=true`，正文与先前的 7861 字符文本一致。模型试图读取 HTML 获得真实下载地址，但这条恢复路径没有生效。

### 3. 浏览器和普通 Web 请求的 Fake-IP 处理不一致

浏览器失败 Action：`act_20260926T010502725Z_000_dxvmqq`，错误 `browser_url_private`。

当前只读复查 `www.cdc.gov` 的系统 DNS 结果为 `198.18.0.107`，属于代理常用的 Fake-IP 范围。`apps/desktop/src/browser-capability.cjs` 对该范围直接拒绝；而 `services/control-plane/src/web-network.ts` 的普通 Web 请求已有可信公共 DNS 二次验证与地址固定逻辑。

历史 Action 没记录当时的解析地址，因此当前 DNS 查询是复查证据，不能伪装成历史 DNS 日志。源码分歧和当前环境足以解释该兼容性风险；修复不能简单放开私网/保留网段。

## 工具能力和模型调用问题

1. **搜索成功不等于有效证据。** 8 次 `web_search` 都记为成功，实际使用 Bing；6 次结果为空，另 2 次主要返回“4 - Wikipedia”“4（自然数之一）”等无关内容。代码只依据 HTTP/解析结果返回 `ok=true`，没有自动换搜索源或明确区分搜索受阻、解析异常、真正无结果。当前证据尚不能判定空结果来自 Bing 页面变体、拦截还是解析问题。
2. **PDF 能力缺口。** 当前 `fetchWeb()` 只接收文本类型；CDC PDF 是确实拿到了二进制响应后被拒绝。不能据此说所有 WHO PDF 都“解析失败”：本次那些 WHO PDF URL 实际返回的是 404，尚未进入 PDF 解析。
3. **分页调用越界。** 对 `act_20260926T010502832Z_000_qxlryx` 的原始结果调用当前分页算法，得到 `original_bytes=8661, page_count=1`。模型跳过第 1 页，直接请求不存在的第 2、3 页。摘要被截短并不代表原始结果必然有多页；错误反馈也没有告诉模型有效页数。
4. **网页预算被无效请求耗尽。** 本轮网页抓取上限是 6 次。第二个用户回合中，CDC 403、WHO 正文成功、4 个猜测 PDF 地址的 404，正好用完 6 次。随后 `toolsAllowedForRound()` 移除 Web/Browser 工具并注入收尾提示。不是 Provider 断线，也不是总 tool round 超限；消息记录的 `tool_round_limit_reached=false`。

## 输出质量问题

会话最终标为 `completed / satisfied`。完成契约将 `web_fetch`、`web_search`、`tool_result_read` 等只读观察失败列为非阻塞错误，因此“回合结束”不代表“取得了用户要求的官方原表”。

最终回答承认使用推演和插值，却仍输出了具体百分位表。同一回答中，54 月龄身高中位数在两张表里分别写成 105.0 和 106.0，存在内部矛盾。这里仅核查回答一致性，没有将其中任何数值验证为医学标准。

这说明上一轮确定性 E2E 的通过不能证明真实检索任务的证据质量；应补真实网页样本和失败降级场景。

## 建议修复顺序和验收断言

1. 保留正文链接/附件地址，并修正 URL 相同但格式、长度不同的缓存语义。用包含相对/绝对附件链接的页面，验证 text → html、短读 → 长读不会被错误缓存替代。
2. 统一浏览器与 Web 的公共地址验证契约，验证 Fake-IP 代理下的公共站点可达，同时真实私网、DNS 重绑定和重定向仍被拒绝。
3. 明确搜索空结果/异常页面的分类与有限备用源策略；建立 PDF、表格附件的受控读取路径。不能以放松出站或文件权限代替能力实现。
4. 分页越界返回可恢复的页数信息；验证模型从实际 locator/Page 1 获取页数，不盲猜页码。
5. 为“必须引用官方原表”的任务建立证据质量验收：原表未取得时明确交付缺口，不以推演数据当作原表完成；加入表间一致性检查。

诊断阶段仅做只读核查与最小探针，随后已实施修复，详见上述验收记录。问题归因依据分别列明，未将未证实的外部原因写成定论。
