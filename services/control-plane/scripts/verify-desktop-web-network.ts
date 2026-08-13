import * as tls from "node:tls";
import { fetch as undiciFetch } from "undici";
import { safeWebRequest } from "../src/web-network.js";

const urls = [
  "https://docs.n8n.io/workflows/executions/",
  "https://www.bing.com/search?q=my-mate-desktop-network-check",
];

for (const url of urls) {
  try {
    if (process.env.MY_MATE_VERIFY_NATIVE_FETCH === "1" || process.env.MY_MATE_VERIFY_UNDICI_FETCH === "1") {
      const nodeTls = tls as typeof tls & {
        getCACertificates: (type: "system") => string[];
        setDefaultCACertificates: (certificates: string[]) => void;
      };
      nodeTls.setDefaultCACertificates([...new Set([...tls.rootCertificates, ...nodeTls.getCACertificates("system")])]);
    }
    const response = await Promise.race([
      process.env.MY_MATE_VERIFY_NATIVE_FETCH === "1" || process.env.MY_MATE_VERIFY_UNDICI_FETCH === "1"
        ? (process.env.MY_MATE_VERIFY_UNDICI_FETCH === "1" ? undiciFetch(url) : fetch(url)).then(async (item) => ({ status: item.status, body: new Uint8Array(await item.arrayBuffer()) }))
        : safeWebRequest({ url, max_bytes: 256 * 1024 }),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(Object.assign(new Error("Desktop network verification timed out."), { code: "verification_timeout" })), 30_000);
      }),
    ]);
    if (response.status < 200 || response.status >= 400 || response.body.byteLength < 1_000) {
      process.exit(21);
    }
  } catch (error) {
    console.error(JSON.stringify({
      url,
      code: (error as { code?: unknown })?.code || null,
      message: error instanceof Error ? error.message : String(error),
      cause: error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code || null : null,
    }));
    process.exit((error as { code?: unknown })?.code === "web_tls_certificate_untrusted" ? 22 : 23);
  }
}

process.exit(0);
