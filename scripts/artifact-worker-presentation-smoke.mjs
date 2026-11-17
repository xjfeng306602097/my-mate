import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dockerBin = process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker";
const releaseVersion = process.env.MY_MATE_ARTIFACT_WORKER_RELEASE_VERSION || "0.2.1";
const image = process.env.MY_MATE_ARTIFACT_WORKER_IMAGE || `my-mate-artifact-worker:${releaseVersion}`;
const inputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-presentation-smoke-input-"));
const configuredOutput = process.env.MY_MATE_ARTIFACT_PRESENTATION_EVIDENCE_DIR?.trim() || "";
const outputRoot = configuredOutput
  ? path.resolve(configuredOutput)
  : fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-presentation-smoke-output-"));
const keepOutput = Boolean(configuredOutput);

const fixtureSource = "My Mate E2E quality fixture (illustrative data; generated 2026-08-07)";
const sources = (extra = []) => [fixtureSource, ...extra];
const presentation = {
  title: "2025 年中国出海 SaaS 行业研究",
  subtitle: "质量回归样例 · 10 页 · 4 张可编辑数据图表",
  theme: "editorial-research",
  quality_profile: "editorial-research",
  minimum_chart_count: 4,
  slides: [
    {
      layout: "title",
      eyebrow: "CHINA SaaS GLOBALIZATION / 2025",
      title: "2025 年中国出海 SaaS 行业研究",
      subtitle: "从产品全球化走向本地化经营：增长结构、区域选择与执行路线",
      sources: sources(),
    },
    {
      layout: "metrics",
      title: "行业正在从机会窗口进入能力竞赛",
      subtitle: "样例指标用于验证卡片式信息层级与中文字体渲染",
      metrics: [
        { value: "36%", label: "海外收入增速", detail: "样例企业中位数，同比" },
        { value: "4.2x", label: "头部估值溢价", detail: "高留存与全球收入结构" },
        { value: "61%", label: "AI 功能渗透率", detail: "已嵌入核心工作流" },
        { value: "18 月", label: "本地化回收期", detail: "重点市场样例中位数" },
      ],
      takeaway: "增长仍在，但胜负手已从低成本获客转向产品、合规与本地交付的组合能力。",
      sources: sources(),
    },
    {
      layout: "chart",
      title: "出海 SaaS 收入保持双位数增长",
      takeaway: "2023—2027E 样例收入指数 CAGR 为 28%",
      bullets: ["AI 原生工作流扩张客单价", "中型企业成为新增量", "渠道伙伴贡献更稳定的复购"],
      chart: {
        type: "column",
        title: "海外 SaaS 收入指数（2023=100）",
        categories: ["2023", "2024", "2025E", "2026E", "2027E"],
        series: [{ name: "收入指数", values: [100, 124, 158, 201, 267] }],
        unit: "指数",
      },
      sources: sources(["Illustrative model; not investment advice"]),
    },
    {
      layout: "chart",
      title: "区域增长分化：成熟市场看效率，新兴市场看速度",
      takeaway: "北美仍是收入高地，东南亚的增长斜率更陡",
      bullets: ["北美强调安全、集成与品牌信任", "欧洲合规门槛高但留存稳定", "东南亚需优先建设渠道和本地支付"],
      chart: {
        type: "line",
        title: "区域收入指数（2023=100）",
        categories: ["2023", "2024", "2025E", "2026E"],
        series: [
          { name: "北美", values: [100, 121, 148, 178] },
          { name: "欧洲", values: [100, 118, 139, 166] },
          { name: "东南亚", values: [100, 137, 184, 246] },
        ],
        unit: "指数",
      },
      sources: sources(),
    },
    {
      layout: "comparison",
      title: "两种增长路径，需要两套组织打法",
      left_title: "产品驱动增长（PLG）",
      right_title: "销售驱动增长（SLG）",
      left_bullets: ["自助试用与即时价值", "低摩擦付费和扩容", "社区内容形成自然流量", "适合标准化、高频产品"],
      right_bullets: ["行业方案与高层共识", "安全审查和复杂集成", "本地售前、交付与续约", "适合高客单与强合规场景"],
      takeaway: "领先团队用 PLG 获取信号，再由本地销售承接高价值账户。",
      sources: sources(),
    },
    {
      layout: "chart",
      title: "真正拖慢增长的不是流量，而是本地化摩擦",
      takeaway: "合规、交付和渠道是最常见的扩张瓶颈",
      bullets: ["把合规前置到产品路线图", "用伙伴覆盖长尾市场", "核心区域建立客户成功团队"],
      chart: {
        type: "bar",
        title: "受访团队提及的主要挑战",
        categories: ["数据合规", "本地交付", "渠道质量", "品牌信任", "支付税务"],
        series: [{ name: "提及比例", values: [74, 68, 57, 49, 41] }],
        unit: "%",
      },
      sources: sources(),
    },
    {
      layout: "timeline",
      title: "从试水到规模化：四阶段推进",
      timeline: [
        { label: "0–3M", title: "验证需求", detail: "锁定一个垂直场景与种子客户" },
        { label: "3–6M", title: "产品适配", detail: "完成语言、支付、合规最小闭环" },
        { label: "6–12M", title: "复制渠道", detail: "建立伙伴分层与联合获客机制" },
        { label: "12–18M", title: "本地经营", detail: "配置销售、成功和交付负责人" },
      ],
      takeaway: "每一阶段都用留存与回收期作为继续投入的硬门槛。",
      sources: sources(),
    },
    {
      layout: "chart",
      title: "收入结构从订阅走向复合变现",
      takeaway: "用量计费和增值服务正在提升扩张收入",
      bullets: ["订阅仍是可预测收入底座", "AI 用量计费降低低频客户门槛", "服务收入应服务于产品复用，而非项目制"],
      chart: {
        type: "doughnut",
        title: "2025E 样例收入结构",
        categories: ["订阅", "AI 用量", "增值模块", "服务与实施"],
        series: [{ name: "收入占比", values: [56, 19, 15, 10] }],
        unit: "%",
      },
      sources: sources(),
    },
    {
      layout: "quote",
      title: "组织能力决定第二增长曲线",
      quote: "出海不是把国内产品翻译成英文，而是把产品、合规、渠道与客户成功重新组合。",
      attribution: "My Mate 研究框架",
      sources: sources(),
    },
    {
      layout: "closing",
      title: "三项优先行动",
      takeaway: "聚焦一个市场、跑通一条路径、建立一套可复制的经营系统。",
      bullets: ["用 90 天验证场景与付费意愿", "把合规和本地交付写进产品里程碑", "以净收入留存和 CAC 回收期决定扩张节奏"],
      sources: sources(),
    },
  ],
};

function run(args, options = {}) {
  const result = spawnSync(dockerBin, args, { encoding: "utf8", windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || "Artifact Worker presentation smoke failed.");
  return result;
}

try {
  if (keepOutput && fs.existsSync(outputRoot) && fs.readdirSync(outputRoot).length) {
    throw new Error(`Presentation evidence directory must be empty: ${outputRoot}`);
  }
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.chmodSync(inputRoot, 0o755);
  fs.chmodSync(outputRoot, 0o777);
  fs.writeFileSync(path.join(inputRoot, "request.json"), JSON.stringify({
    schema_version: 1,
    output_name: "2025-china-global-saas-research.pptx",
    source_file: null,
    content: JSON.stringify({ presentation }),
    title: presentation.title,
    prefer_source_conversion: false,
  }));

  run([
    "run", "--pull", "never", "--rm", "--read-only", "--network", "none",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
    "--mount", `type=bind,source=${inputRoot},target=/input,readonly`,
    "--mount", `type=bind,source=${outputRoot},target=/output`,
    image,
  ]);

  const manifest = JSON.parse(fs.readFileSync(path.join(outputRoot, "manifest.json"), "utf8"));
  const validation = manifest.validation || {};
  assertEqual(manifest.ok, true, "manifest.ok");
  assertEqual(manifest.worker_version, releaseVersion, "worker_version");
  assertEqual(validation.quality_profile, "editorial-research", "quality_profile");
  assertEqual(validation.slide_count, 10, "slide_count");
  assertAtLeast(validation.chart_count, 4, "chart_count");
  assertEqual(validation.notes_count, 10, "notes_count");
  assertEqual(validation.sources_notes_count, 10, "sources_notes_count");
  assertEqual(validation.overflow_content_box_count, 0, "overflow_content_box_count");
  assertEqual(validation.content_boxes_within_canvas, true, "content_boxes_within_canvas");
  assertEqual(validation.rendered_slide_count, 10, "rendered_slide_count");
  assertEqual(validation.rendered_all_slides_checked, true, "rendered_all_slides_checked");
  const pptx = fs.readFileSync(path.join(outputRoot, manifest.output_file));
  const preview = fs.readFileSync(path.join(outputRoot, manifest.preview_file));
  if (pptx.subarray(0, 2).toString("ascii") !== "PK") throw new Error("Presentation output is not an OOXML ZIP package.");
  if (preview.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error("Presentation preview is not a PDF.");

  process.stdout.write(`${JSON.stringify({
    ok: true,
    image,
    output_dir: outputRoot,
    output_file: manifest.output_file,
    preview_file: manifest.preview_file,
    validation,
  })}\n`);
} finally {
  fs.rmSync(inputRoot, { recursive: true, force: true });
  if (!keepOutput) fs.rmSync(outputRoot, { recursive: true, force: true });
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
}

function assertAtLeast(actual, expected, label) {
  if (!Number.isFinite(Number(actual)) || Number(actual) < expected) {
    throw new Error(`${label}: expected at least ${expected}, received ${JSON.stringify(actual)}`);
  }
}
