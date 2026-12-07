import assert from "node:assert/strict";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ROUNDS = 50;

type StreamRequest = {
  model: string;
  last_role: string;
  tool_ids: string[];
};

type StreamRound = StreamRequest & { chunks: string[] };

export type ProviderStreamCassette = { schema_version: 1; protocol: "openai-compatible"; rounds: StreamRound[] };

function requestShape(init?: RequestInit): StreamRequest {
  assert.equal(typeof init?.body, "string", "Provider replay needs a JSON request body");
  const body = JSON.parse(init!.body as string);
  assert.equal(body.stream, true, "Provider replay expects a streamed request");
  assert.equal(typeof body.model, "string");
  assert.ok(Array.isArray(body.messages) && body.messages.length > 0);
  const lastRole = body.messages.at(-1).role;
  assert.equal(typeof lastRole, "string");
  const toolIds = body.messages.filter((message: { role: string }) => message.role === "tool")
    .map((message: { tool_call_id?: string }) => {
      assert.equal(typeof message.tool_call_id, "string", "Tool result has no call reference");
      return message.tool_call_id!;
    }).sort();
  return { model: body.model, last_role: lastRole, tool_ids: toolIds };
}

/** The user prompt and tooling are synthetic. Store only request shape and response bytes. */
export function createProviderStreamRecorder(upstream: typeof fetch, forbiddenValues: string[] = []) {
  const recordings: Array<Promise<StreamRound>> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.ok(recordings.length < MAX_ROUNDS, "Provider recording round limit reached");
    const shape = requestShape(init);
    const response = await upstream(url, init);
    assert.ok(response.ok && response.headers.get("content-type")?.includes("text/event-stream"), "Provider did not return a successful SSE stream");
    const copy = response.clone();
    const recording = (async () => {
      const chunks: string[] = [];
      let bytes = 0;
      for await (const chunk of copy.body!) {
        bytes += chunk.byteLength;
        assert.ok(bytes <= MAX_RESPONSE_BYTES, "Provider recording response exceeds the fixture limit");
        chunks.push(Buffer.from(chunk).toString("base64"));
      }
      assertSafeRound(chunks, forbiddenValues);
      return { ...shape, chunks };
    })();
    void recording.catch(() => {});
    recordings.push(recording);
    return response;
  };
  return { fetchImpl, async cassette(): Promise<ProviderStreamCassette> {
    const rounds = await Promise.all(recordings);
    assert.ok(rounds.length > 0, "No provider traffic was recorded");
    return { schema_version: 1, protocol: "openai-compatible", rounds };
  } };
}

function assertSafeRound(chunks: string[], forbiddenValues: string[] = []): Buffer[] {
  assert.ok(Array.isArray(chunks) && chunks.length > 0, "Empty provider SSE fixture");
  let bytes = 0;
  const decoded = chunks.map(chunk => {
    assert.ok(typeof chunk === "string" && chunk.length <= MAX_RESPONSE_BYTES * 2, "Invalid provider SSE chunk");
    const raw = Buffer.from(chunk, "base64");
    assert.equal(raw.toString("base64"), chunk, "Malformed provider SSE chunk encoding");
    bytes += raw.byteLength;
    assert.ok(bytes <= MAX_RESPONSE_BYTES, "Provider recording response exceeds the fixture limit");
    return raw;
  });
  const text = Buffer.concat(decoded).toString("utf8");
  assert.match(text, /(?:^|\n)data:\s*\[DONE\]\s*(?:$|\n)/u, "Unterminated provider SSE fixture");
  assert.ok(!/\b(?:sk-[\w-]{16,}|Bearer\s+[\w.-]{16,})\b|[A-Za-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/[^/\s]+\//iu.test(text),
    "Provider recording resembles a credential or private filesystem path");
  assert.ok(!forbiddenValues.some(value => value && text.toLowerCase().includes(value.toLowerCase())), "Provider recording contains protected data");
  return decoded;
}

export function createProviderStreamReplay(cassette: ProviderStreamCassette) {
  assert.equal(cassette.schema_version, 1);
  assert.equal(cassette.protocol, "openai-compatible");
  assert.ok(cassette.rounds.length > 0 && cassette.rounds.length <= MAX_ROUNDS);
  const bodies = cassette.rounds.map(round => assertSafeRound(round.chunks));
  let accepted = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const round = cassette.rounds[accepted];
    assert.ok(round, "Provider made an extra request after the last recorded round");
    assert.deepEqual(requestShape(init), { model: round.model, last_role: round.last_role, tool_ids: [...round.tool_ids].sort() },
      `Provider flow drift in round ${accepted + 1}`);
    const chunks = bodies[accepted++]!;
    let cursor = 0;
    return new Response(new ReadableStream({ pull(controller) {
      const chunk = chunks[cursor++];
      if (chunk) controller.enqueue(new Uint8Array(chunk));
      else controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  };
  return { fetchImpl, assertConsumed() { assert.equal(accepted, cassette.rounds.length, "Provider did not consume all recorded rounds"); } };
}
