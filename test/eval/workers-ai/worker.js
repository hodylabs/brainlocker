// Local only, never deployed: `wrangler dev` gives it the real AI binding, and makeWorkersAi() calls it while recording.
export default {
  async fetch(request, env) {
    if (!env.EVAL_AI_KEY || request.headers.get("x-key") !== env.EVAL_AI_KEY) return new Response("forbidden", { status: 403 });
    const { model, input } = await request.json();
    const started = Date.now();
    try {
      const result = await env.AI.run(model, input);
      return Response.json({ ms: Date.now() - started, result });
    } catch (e) {
      return Response.json({ ms: Date.now() - started, error: String(e?.message ?? e).slice(0, 300) }, { status: 502 });
    }
  },
};
