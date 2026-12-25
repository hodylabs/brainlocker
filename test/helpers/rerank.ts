/** The passages a reranker request carries, in the order the model must score them. */
export const passagesOf = (input: unknown): string[] =>
  (JSON.parse((input as { messages: { content: string }[] }).messages[1].content) as { passages: { text: string }[] }).passages.map(p => p.text);

export const rerankQueryOf = (input: unknown): string =>
  (JSON.parse((input as { messages: { content: string }[] }).messages[1].content) as { query: string }).query;

/** An answer in the shape Workers AI returns for gpt-oss: one score per passage as JSON text. */
export const scoreReply = (scores: readonly unknown[]) => ({ choices: [{ message: { content: JSON.stringify(scores) } }] });
