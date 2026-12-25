/** What a hook's recall request asks for: from its body, or from the address, as a server from before 0.6.0 gets it. */
export const recallParams = (sent: { url: string; body?: string }): URLSearchParams =>
  new URLSearchParams(sent.url.includes("?") ? sent.url.split("?")[1] : JSON.parse(sent.body || "{}"));
