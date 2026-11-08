export function unavailableWebPage(title: string, content: string): "challenge" | "not_found" | null {
  const heading = title.replace(/\s+/gu, " ").trim();
  if (/^client challenge$/iu.test(heading) &&
    /A required part of this site couldn.t load/iu.test(content)) return "challenge";
  if (/^(?:WEB\s*应用防火墙|访问异常(?:页面)?|安全检查|人机验证|验证码|just a moment(?:[.!…]|&hellip;)*|checking your browser|access denied|verify (?:you are )?human)$/iu.test(heading) ||
    content.length < 2_000 && /^(?:当前正在对访问请求进行人机识别检测|please verify (?:that )?you are (?:a )?human|complete the security check to continue)/iu.test(content.trim())) return "challenge";
  if (/^(?:(?:[^\s]{1,40}[-–—|:：]\s*)?(?:404(?:\s*[-–—|:：]?\s*(?:not found|错误页面|页面不存在))?|page not found|页面不存在|页面未找到))$/iu.test(heading) ||
    /^(?:很抱歉[，,]\s*)?您要访问的页面地址已经失效或者页面不存在/u.test(content.trim())) return "not_found";
  return null;
}
