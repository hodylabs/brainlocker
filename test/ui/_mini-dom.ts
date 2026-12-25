/**
 * Real nodes for page code that builds with createElement, inside bootDashboard()'s fake page: a tree, text nodes,
 * events and focus. There is no innerHTML on purpose: setting it throws, except on a <select>, whose menu
 * fillLockerMenu() writes and escapes itself.
 */
import { HTML } from "./_dashboard-harness";

export class Node {
  parent: El | null = null;
  constructor(public data = "") {}
  get textContent(): string { return this.data; }
}

export class El extends Node {
  [key: string]: any;
  kids: Node[] = [];
  attrs = new Map<string, string>();
  heard: [string, (e: any) => unknown][] = [];
  value = ""; checked = false; disabled = false; scrollTop = 0; style: any = {}; dataset: any = {}; files: any[] = [];
  selectionStart?: number;
  constructor(public tag: string, private doc: { activeElement: El | null }) { super(); if (tag === "input" || tag === "textarea") this.selectionStart = 0; }
  get tagName() { return this.tag.toUpperCase(); }
  get id() { return this.attrs.get("id") ?? ""; }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(value: string) { this.attrs.set("class", value); }
  get hidden() { return this.attrs.has("hidden"); }
  set hidden(on: boolean) { if (on) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); if (name === "disabled") this.disabled = true; }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  get textContent(): string { return this.kids.map((kid) => kid.textContent).join(""); }
  set textContent(text: string) { this.replaceChildren(text); }
  set innerHTML(html: string) { if (this.tag !== "select") throw new Error("innerHTML on the Skills page"); this.menu = html; }
  append(...kids: (Node | string)[]) {
    for (const kid of kids) { const node = kid instanceof Node ? kid : new Node(String(kid)); node.parent = this; this.kids.push(node); }
  }
  replaceChildren(...kids: (Node | string)[]) { this.kids = []; this.append(...kids); }
  replaceWith(other: El) { const at = this.parent!.kids; at[at.indexOf(this)] = other; other.parent = this.parent; }
  addEventListener(type: string, fn: (e: any) => unknown) { this.heard.push([type, fn]); }
  contains(node: Node | null): boolean { return !!node && (node === this || this.contains(node.parent)); }
  focus() { this.doc.activeElement = this; }
  setSelectionRange(from: number) { this.selectionStart = from; }
  all(): El[] { return this.kids.flatMap((kid) => (kid instanceof El ? [kid, ...kid.all()] : [])); }
  /** What a person would see: not what is hidden. */
  get seen(): string { return this.hidden ? "" : this.kids.map((kid) => (kid instanceof El ? kid.seen : kid.textContent)).join(" "); }
  async fire(type: string, event: object = {}) {
    if (this.disabled) return;
    for (const [heard, fn] of this.heard) if (heard === type) await fn({ type, preventDefault() {}, stopPropagation() {}, ...event });
  }
}

/** Puts real nodes in these places of the page, and gives back a way to find what the page put there. */
export function realNodes(ctx: any, ids: string[]) {
  const doc = ctx.document;
  const before = doc.getElementById;
  const roots = new Map(ids.map((id) => { const root = new El("div", doc); root.setAttribute("id", id); return [id, root]; }));
  const find = (id: string) => roots.get(id) ?? [...roots.values()].flatMap((root) => root.all()).find((el) => el.id === id);
  doc.activeElement = null;
  doc.createElement = (tag: string) => new El(tag, doc);
  doc.getElementById = (id: string) => find(id) ?? (HTML.includes(`id="${id}"`) ? before(id) : null);
  return (id: string): El => { const el = find(id); if (!el) throw new Error(`#${id} is not on the page`); return el; };
}
