// Stand-in for the Workers AI binding, used only by the worker smoke check
// (scripts/smoke/worker-smoke.mjs). Workers AI exists only on Cloudflare, and
// this check runs with no Cloudflare account, so models are faked:
//   - embeddings are a deterministic hashed bag of words (512 dimensions, the
//     size of the real index), so texts sharing words score close together;
//   - the reranker keeps the order it was given;
//   - chat prompts get canned answers shaped like the real model's.
// Nothing here judges answer quality. The check is that the Worker's own code
// runs end to end in the real runtime.
const DIM = 512;

function embed(text) {
  const v = new Array(DIM).fill(0);
  for (const word of String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const ch of word) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 16777619);
    }
    v[(h >>> 0) % DIM] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

function sse(text) {
  return new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ response: text })}\n\n`));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

function reply(opts, text) {
  return opts?.stream ? sse(text) : { response: text };
}

export default function () {
  return {
    async run(model, opts) {
      if (model.includes("embeddinggemma")) {
        // The prompt each text starts with is not part of what it says.
        const texts = opts.input.map((t) => t.replace(/^(task: search result \| query|title: none \| text): /, ""));
        return { object: "list", data: texts.map((t, index) => ({ object: "embedding", index, embedding: embed(t) })) };
      }
      if (model.includes("gpt-oss-20b")) {
        const { passages } = JSON.parse(opts.messages[1].content);
        return { choices: [{ message: { content: JSON.stringify(passages.map((_, i) => 10 - (10 * i) / passages.length)) } }] };
      }
      const prompt = (opts?.messages ?? []).map((m) => m.content).join("\n") + (opts?.prompt ?? "");
      if (prompt.includes("Choose exactly one action")) return reply(opts, '{"action":"keep_both"}');
      if (prompt.includes("contradicts")) return reply(opts, '{"contradicts": false}');
      if (prompt.includes("Classify this memory")) return reply(opts, '{"kind":"note","status":"draft"}');
      return reply(opts, "(smoke summary)");
    },
  };
}
