import fs from "node:fs";

const output = process.env.MY_MATE_EGRESS_PROBE_OUTPUT;
const url = process.env.MY_MATE_EGRESS_PROBE_URL;

setTimeout(async () => {
  let result;
  try {
    const response = await fetch(url);
    result = { status: "allowed", http_status: response.status };
  } catch (error) {
    result = {
      status: "blocked",
      code: error?.code || null,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  fs.writeFileSync(output, `${JSON.stringify(result)}\n`, "utf8");
}, 500);
