import assert from "node:assert/strict";
import test from "node:test";
import { automaticSearchProviderOrder, hasUsableSearchResults, searchWeb, setWebRequestForTests, type WebSearchResult } from "../src/web-capabilities.js";
import { WebNetworkError } from "../src/web-network.js";

// docs/146 U-29 (sessions vkmdo4 and bat45r): from a mainland network Bing
// answered every research query with pages that matched one word (the city)
// or nothing, DuckDuckGo returned a challenge, and those pages were passed to
// the Agents as search results.

const result = (title: string, description = "", url = "https://example.org/"): WebSearchResult => ({ title, url, description, position: 1 });

function withAutomaticSearch(run: () => Promise<void>) {
  return async () => {
    const saved = ["MY_MATE_WEB_SEARCH_PROVIDER", "BRAVE_SEARCH_API_KEY", "TAVILY_API_KEY"].map((key) => [key, process.env[key]] as const);
    process.env.MY_MATE_WEB_SEARCH_PROVIDER = "auto";
    delete process.env.BRAVE_SEARCH_API_KEY;
    delete process.env.TAVILY_API_KEY;
    try {
      await run();
    } finally {
      setWebRequestForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
}

const html = (body: string, title = "search") => ({ status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(`<html><head><title>${title}</title></head><body>${body}</body></html>`) });
const bingPage = (items: WebSearchResult[]) => html(items.map((item) => `<li class="b_algo"><h2><a href="${item.url}">${item.title}</a></h2><div class="b_caption"><p>${item.description}</p></div></li>`).join(""));
const so360Page = (items: Array<WebSearchResult & { mdurl?: string | null }>) => html(`<ul class="result">${items.map((item) =>
  `<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=abc" ${item.mdurl === null ? "" : `data-mdurl="${item.mdurl || item.url}"`}>${item.title}</a></h3><p class="res-desc">${item.description}</p></li>`).join("")}</ul>`);

test("unconfirmed translations leave room for the next engine to find matching publications", withAutomaticSearch(async () => {
  setWebRequestForTests(async input => ({
    url: String(input.url),
    ...(String(input.url).includes("so.com") ? so360Page([result("Change your WhatsApp settings")])
      : bingPage([result("青岛年度用电统计公报", "", "https://publisher.example/report"), result("Free downloads", "", "https://other.example/")])),
  }));
  const found = await searchWeb("青岛 年度 用电 统计 公报", 5);
  assert.equal(found.provider, "bing");
  assert.deepEqual((found.results as WebSearchResult[]).map(row => row.url), ["https://publisher.example/report"]);
}));

test("search engines share one deadline and retain timeout receipts before the outer tool expires", async (context) => {
  await withAutomaticSearch(async () => {
    process.env.BRAVE_SEARCH_API_KEY = "isolated-test-key";
    let nowMs = 100_000;
    context.mock.method(Date, "now", () => nowMs);
    const timeouts: number[] = [];
    setWebRequestForTests(async (input) => {
      const timeoutMs = input.timeout_ms!;
      timeouts.push(timeoutMs);
      nowMs += timeoutMs;
      throw new WebNetworkError("web_request_timeout", "Fixture network deadline reached.");
    });
    const found = await searchWeb("四姑娘山 11月 天气", 6);
    assert.deepEqual(timeouts, [6_000, 6_000, 2_000]);
    assert.equal(nowMs, 114_000);
    assert.equal(found.ok, false);
    assert.equal(found.code, "web_search_unavailable");
    assert.ok((found.attempts as Array<{ code: string }>).every(attempt => attempt.code === "web_request_timeout"));
  })();
});

test("pages that match only the city, or nothing, are not search results", () => {
  assert.equal(hasUsableSearchResults("site:gov.cn filetype:pdf inurl:recruit 广州 算法 薪资", [result("广州算法工程师薪资公告")]), true);
  assert.equal(hasUsableSearchResults("site:gov.cn 广州 算法 薪资", [result("广州城市介绍")]), false);
  const salary = "上海 程序员 薪资 2025 报告";
  assert.equal(hasUsableSearchResults(salary, [result("上海市_百度百科"), result("上海市人民政府"), result("上海旅游必去十大景点游玩攻略")]), false);
  assert.equal(hasUsableSearchResults("广州 程序员 薪资 2025 5-10年经验", [
    result("JEX 香烟正品价格表，真伪鉴别口感评测"), result("JEX"), result("JeX犀利电子烟怎么样？ - 知乎"), result("JEX电子烟"),
  ]), false);
  assert.equal(hasUsableSearchResults("亲宝宝 宝宝树 妈妈网 用户量 2024 报告", [result("亲（汉语文字）_百度百科"), result("亲的意思,亲的解释,亲的拼音")]), false);
  assert.equal(hasUsableSearchResults("深圳 统计局 信息传输 软件 信息技术服务业 年平均工资", [result("谷歌翻译 - 手机或计算机上的个人随身口译工具"), result("Google 翻译")]), false);
  assert.equal(hasUsableSearchResults("software engineer salary Shenzhen Beijing Shanghai years of experience", [result("Software - Wikipedia"), result("Software Download - microsoft.com")]), false);
  assert.equal(hasUsableSearchResults("Shanghai software engineer salary", [result("上海市_百度百科"), result("上海市人民政府")]), false);
  // Portal and encyclopedia snippets mention almost everything; only titles count.
  assert.equal(hasUsableSearchResults("上海 儿童绘本 亲子阅读 调查 年购买 册数", [
    result("上海市人民政府", "上海市人民政府门户网站，发布政务信息、儿童阅读推广活动、调查数据与公共服务"),
    result("上海市_百度百科", "上海，简称沪，是中国的直辖市……图书馆、阅读、亲子活动"),
  ]), false);
});

test("search receipts retain measured network phases without fabricating absent measurements", withAutomaticSearch(async () => {
  const timings = { elapsed_ms: 90, dns_ms: 20, connect_ms: 10, tls_ms: 15, first_byte_ms: 50, download_ms: 20, request_count: 1 };
  setWebRequestForTests(async input => ({ url: String(input.url), network_timings: timings,
    ...so360Page([result("广州天气预报", "官方来源", "https://weather.example/guangzhou")]) }));
  const found = await searchWeb("广州天气", 3);
  const attempts = found.attempts as Array<{ elapsed_ms: number; network_timings?: typeof timings }>;
  assert.deepEqual(attempts[0].network_timings, timings);
  assert.ok(attempts[0].elapsed_ms >= 0);
  setWebRequestForTests(async input => ({ url: String(input.url),
    ...so360Page([result("广州天气预报", "官方来源", "https://weather.example/guangzhou")]) }));
  const unmeasured = await searchWeb("广州天气", 3);
  assert.equal((unmeasured.attempts as Array<Record<string, unknown>>)[0].network_timings, undefined);
}));

test("a search engine Fake-IP verification outage falls through without bypassing private address blocks", withAutomaticSearch(async () => {
  const requested: string[] = [];
  setWebRequestForTests(async input => {
    const url = String(input.url);
    requested.push(new URL(url).hostname);
    if (url.includes("so.com")) throw new WebNetworkError("web_fake_ip_resolution_failed", "Trusted DNS verification failed");
    return { url, ...bingPage([result("广州天气预报", "官方来源", "https://weather.example/guangzhou")]) };
  });
  const found = await searchWeb("广州天气", 3);
  assert.equal(found.ok, true);
  assert.equal(found.provider, "bing");
  assert.deepEqual(requested, ["www.so.com", "www.bing.com"]);
  assert.equal((found.attempts as Array<{ code?: string }>)[0].code, "web_fake_ip_resolution_failed");
  setWebRequestForTests(async () => { throw new WebNetworkError("web_url_private_blocked", "Private address blocked"); });
  await assert.rejects(searchWeb("广州天气", 3), (error: unknown) => error instanceof WebNetworkError && error.code === "web_url_private_blocked");
}));

test("on-topic results and English sources for a Chinese question still count", () => {
  assert.equal(hasUsableSearchResults("广州 程序员 薪资 5-10年经验", [
    result("【广州程序员薪资待遇_广州程序员工资多少】-猎聘", "实时广州程序员招聘信息.程序员薪资待遇数据详情"),
  ]), true);
  assert.equal(hasUsableSearchResults("北京市幼儿园保育教育费标准", [result("北京公办幼儿园保育教育费、住宿费收费标准")]), true);
  assert.equal(hasUsableSearchResults("4岁男孩 官方身高百分位表", [result("Child growth standards", "Height-for-age boys simplified field tables")]), true);
  assert.equal(hasUsableSearchResults("4岁男孩 官方身高百分位表", [result("4 - Wikipedia", "4 is the natural number following 3.")]), false);
  assert.equal(hasUsableSearchResults("official table", [result("Official table", "Source data")]), true);
});

test("360 Search results use their real destination and skip 360's own cards", withAutomaticSearch(async () => {
  const requested: string[] = [];
  setWebRequestForTests(async (input) => {
    requested.push(String(input.url));
    return { url: String(input.url), ...so360Page([
      { ...result("广州 程序员 薪资 5-10年经验-短视频大全"), mdurl: null },
      { ...result("广州编程员工资待遇(招聘要求) - 职友集", "广州编程员工资按经验统计,1-3年工资￥8.6K"), mdurl: "https://www.jobui.com/salary/guangzhou-bianchengyuan/" },
      { ...result("【广州程序员薪资待遇_广州程序员工资多少】-猎聘", "实时广州程序员招聘信息.程序员薪资待遇数据详情"), mdurl: "https://www.liepin.com/city-gz/zpchengxuyuana/xinzi/" },
      { ...result("广州 程序员 薪资_360图片"), mdurl: "https://image.so.com/i?q=x" },
    ]) };
  });
  const found = await searchWeb("广州 程序员 薪资 5-10年经验", 8);
  assert.match(requested[0]!, /^https:\/\/www\.so\.com\/s\?q=/u, "Chinese queries try 360 Search first");
  assert.equal(found.provider, "so360");
  assert.equal(found.search_status, "results");
  assert.deepEqual((found.results as WebSearchResult[]).map((item) => item.url), [
    "https://www.jobui.com/salary/guangzhou-bianchengyuan/",
    "https://www.liepin.com/city-gz/zpchengxuyuana/xinzi/",
  ]);
  assert.match((found.results as WebSearchResult[])[0]!.description, /1-3年工资/u);
}));

test("failed engines fall through and the successful engine is reused within its query language", withAutomaticSearch(async () => {
  const requested: string[] = [];
  setWebRequestForTests(async (input) => {
    const url = String(input.url);
    requested.push(new URL(url).hostname);
    if (url.includes("so.com")) return { url, ...html("<p>请输入验证码以便正常访问</p>", "访问异常页面") };
    if (url.includes("bing.com")) return { url, ...bingPage([result("上海市_百度百科"), result("上海市人民政府")]) };
    return { url, ...html('<div class="result"><a class="result__a" href="https://www.liepin.com/city-sh/">上海程序员薪资待遇 - 猎聘</a><div class="result__snippet">上海程序员薪资</div></div>') };
  });
  const found = await searchWeb("上海 程序员 薪资 2025 报告", 5);
  assert.deepEqual(requested, ["www.so.com", "www.bing.com", "html.duckduckgo.com"]);
  assert.equal(found.provider, "duckduckgo");
  assert.deepEqual((found.attempts as Array<{ provider: string; status: string; code?: string }>).map((attempt) => [attempt.provider, attempt.status]), [
    ["so360", "unavailable"], ["bing", "unrelated_results"], ["duckduckgo", "results"],
  ]);
  await searchWeb("上海 程序员 薪资 北京", 5);
  await searchWeb("上海 程序员 薪资 广州", 5);
  assert.deepEqual(requested.slice(3), ["html.duckduckgo.com", "html.duckduckgo.com"]);
  assert.deepEqual(automaticSearchProviderOrder("上海 程序员 薪资"), ["duckduckgo", "bing", "so360"]);
  assert.deepEqual(automaticSearchProviderOrder("official data"), ["bing", "duckduckgo", "so360"]);
}));

test("repeated unrelated results still move a degraded engine behind healthy alternatives", withAutomaticSearch(async () => {
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "bing";
  setWebRequestForTests(async input => ({ url: String(input.url), ...bingPage([result("Unrelated city encyclopedia")]) }));
  for (let i = 0; i < 3; i++) await searchWeb("official release metadata", 3);
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "auto";
  assert.deepEqual(automaticSearchProviderOrder("official data"), ["duckduckgo", "so360", "bing"]);
}));

test("when every engine is off-topic the Agent is told search is degraded", withAutomaticSearch(async () => {
  setWebRequestForTests(async (input) => {
    const url = String(input.url);
    if (url.includes("duckduckgo")) return { url, ...html('<form id="challenge-form"></form>', "Verify you are human") };
    return { url, ...(url.includes("so.com") ? so360Page([{ ...result("上海市_百度百科"), mdurl: "https://baike.baidu.com/item/上海市" }]) : bingPage([result("上海市人民政府")])) };
  });
  const found = await searchWeb("上海 程序员 薪资 2025 报告", 5);
  assert.equal(found.search_status, "unavailable");
  assert.equal(found.ok, false);
  assert.equal(found.code, "web_search_unavailable");
  assert.deepEqual(found.results, []);
  assert.equal(found.query_refinement_available, true);
  assert.match(String(found.message), /one shorter query/u);
  assert.match(String(found.message), /web_fetch/u);
}));

test("a valid empty search remains no_results and permits a different query", withAutomaticSearch(async () => {
  setWebRequestForTests(async input => ({ url: String(input.url), ...html("") }));
  const found = await searchWeb("广州 天气", 5);
  assert.equal(found.ok, true);
  assert.equal(found.search_status, "no_results");
  assert.equal(found.code, undefined);
}));

test("automatic search tries the second configured API when the first is unavailable", withAutomaticSearch(async () => {
  process.env.BRAVE_SEARCH_API_KEY = "fixture-brave";
  process.env.TAVILY_API_KEY = "fixture-tavily";
  const requested: string[] = [];
  setWebRequestForTests(async input => {
    const url = String(input.url);
    requested.push(new URL(url).hostname);
    if (url.includes("brave")) throw new WebNetworkError("web_request_timeout", "Fixture timeout");
    assert.equal(new URL(url).hostname, "api.tavily.com");
    return { url, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ results: [
      { title: "广州 AI 工程师薪酬报告", url: "https://sources.example/report", content: "真实来源线索" },
    ] })) };
  });
  assert.equal((await searchWeb("广州 AI 工程师 薪酬", 5)).provider, "tavily");
  assert.deepEqual(requested, ["api.search.brave.com", "api.tavily.com"]);
}));


test("separate off-topic titles cannot pool keywords to pass restaurant research relevance", () => {
  assert.equal(hasUsableSearchResults("广州 米其林 餐厅 名单 星级", [
    result("广州旅游入口"), result("米其林轮胎官网"), result("全球餐厅预订首页"),
  ]), false);
  assert.equal(hasUsableSearchResults("广州 米其林 餐厅 名单 星级", [result("广州米其林餐厅名单与星级")]), true);
});
