/**
 * Work in progress shared inside ONE request, by its env object (src/index.ts makes one per request and per cron run).
 * Never across requests: Cloudflare ends a request's I/O with it, so when its client hangs up, whoever else waits for its
 * promise gets error 1101. Across requests remember only what is finished. Forgotten once settled, so a failure is retried.
 */
const running = new WeakMap<object, Map<string, Promise<unknown>>>();

export function onceInRequest<T>(env: object, name: string, work: () => Promise<T>): Promise<T> {
  let mine = running.get(env);
  if (!mine) running.set(env, (mine = new Map()));
  let promise = mine.get(name) as Promise<T> | undefined;
  if (!promise) {
    promise = work().finally(() => mine.delete(name));
    mine.set(name, promise);
  }
  return promise;
}
