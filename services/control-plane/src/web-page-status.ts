export function isWebSearchLandingPage(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const { hostname, pathname, searchParams } = new URL(value);
    const site = (domain: string) => hostname === domain || hostname.endsWith(`.${domain}`);
    return pathname === "/search" && (site("bing.com") || site("google.com") || site("google.com.hk") || site("yahoo.com")) ||
      site("duckduckgo.com") && searchParams.has("q") && ["/", "/html", "/html/", "/lite", "/lite/"].includes(pathname) ||
      pathname === "/s" && (site("baidu.com") && searchParams.has("wd") || site("so.com") && searchParams.has("q")) ||
      site("sogou.com") && pathname === "/web" && searchParams.has("query") ||
      site("archive.org") && pathname === "/wayback/available" ||
      hostname.startsWith("search.") && pathname.startsWith("/search/") && searchParams.has("keywords");
  } catch {
    return false;
  }
}

export function unavailableWebPage(title: string, content: string): "challenge" | "not_found" | null {
  const heading = title.replace(/\s+/gu, " ").trim();
  // Loading shells are not a readable job page, even with HTTP 200.
  if (content.length < 500 && /^(?:正在加载中|正在加载|加载中|loading)(?:[.,，。…:：\s]|$)/iu.test(content.trim())) return "challenge";
  if (content.length < 500 && /^(?:请稍候|please wait)(?:\s|[-–—|:]|$)/iu.test(heading)) return "challenge";
  if (content.length < 2_000 && /(?:unfortunately,\s*bots use duckduckgo too|complete the following challenge to confirm this search was made by a human|select all squares containing a duck|环境存在异常)/iu.test(content)) return "challenge";
  if (content.length < 2_000 && /此验证码用于确认这些请求是您的正常行为而不是自动程序发出的[，,]\s*需要您协助验证/u.test(content) &&
    /验证码\s*[：:]/u.test(content)) return "challenge";
  if (content.length < 2_000 && /^are you not a robot\?$/iu.test(heading) &&
    /please confirm that you are not a robot/iu.test(content)) return "challenge";
  if (/^client challenge$/iu.test(heading) &&
    /A required part of this site couldn.t load/iu.test(content)) return "challenge";
  if (/^(?:WEB\s*应用防火墙|访问异常(?:页面)?|安全检查|人机验证|验证码(?:验证|校验)?|just a moment(?:[.!…]|&hellip;)*|checking your browser|access denied|verify (?:you are )?human)$/iu.test(heading) ||
    content.length < 2_000 && /^(?:当前正在对访问请求进行人机识别检测|please verify (?:that )?you are (?:a )?human|complete the security check to continue)/iu.test(content.trim())) return "challenge";
  if (/^(?:(?:[^\s]{1,40}[-–—|:：]\s*)?(?:404(?:\s*[-–—|:：]?\s*(?:not found|错误页面|页面不存在))?|page not found|页面不存在|页面未找到))$/iu.test(heading) ||
    /^(?:很抱歉[，,]\s*)?您要访问的页面地址已经失效或者页面不存在/u.test(content.trim())) return "not_found";
  return null;
}
