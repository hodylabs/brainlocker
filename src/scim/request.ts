/**
 * What an identity provider sends, reduced to the few attributes we keep. Everything else (roles,
 * password, phone numbers) is ignored on purpose: a sync can never set a role or a credential.
 * The shapes are the ones Microsoft Entra and Okta document; see test/unit/scim-request.test.ts.
 */
export class ScimError extends Error {
  constructor(public status: number, message: string, public scimType?: string) { super(message); }
}

/** A person as the provider describes them. `active` is kept apart: it is applied on its own, never merged. */
export interface Profile {
  userName: string;
  externalId?: string;
  displayName?: string;
  formatted?: string;
  givenName?: string;
  familyName?: string;
  email?: string;
}
export interface Change { profile: Profile; active?: boolean }

const MAX_VALUE_LENGTH = 256;
const MAX_OPERATIONS = 100;
const CORE = "urn:ietf:params:scim:schemas:core:2.0:user:";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Attribute names are not case sensitive (RFC 7643, 2.1). */
const pick = (o: Record<string, unknown>, name: string): unknown => o[Object.keys(o).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name];

function text(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ScimError(400, `${name} must be a string`, "invalidValue");
  if (value.length > MAX_VALUE_LENGTH) throw new ScimError(400, `${name} is limited to ${MAX_VALUE_LENGTH} characters`, "invalidValue");
  return value;
}

/** Entra sends "False" as a string unless a flag is set, so both are read. Anything else is an error, never a guess. */
function flag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && /^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  throw new ScimError(400, "active must be true or false", "invalidValue");
}

/** The one address we keep: the primary one, else the work one, else the first. */
function mainEmail(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const list = (Array.isArray(value) ? value : [value]).map((e) => (isObject(e) ? e : { value: e }) as Record<string, unknown>);
  const best = list.find((e) => pick(e, "primary") === true || String(pick(e, "primary")).toLowerCase() === "true")
    ?? list.find((e) => String(pick(e, "type")).toLowerCase() === "work") ?? list[0];
  return best && text(pick(best, "value"), "emails.value");
}

function set(change: Change, key: Exclude<keyof Profile, "userName">, value: string | undefined): void {
  if (value === undefined) delete change.profile[key]; else change.profile[key] = value;
}

function setUserName(change: Change, value: unknown): void {
  const name = text(value, "userName")?.trim();
  if (!name) throw new ScimError(400, "userName is required", "invalidValue");
  change.profile.userName = name;
}

function setName(change: Change, value: unknown): void {
  if (!isObject(value)) throw new ScimError(400, "name must be an object", "invalidValue");
  for (const part of ["formatted", "givenName", "familyName"] as const) {
    const given = pick(value, part);
    if (given !== undefined) set(change, part, text(given, `name.${part}`));
  }
}

/** Whether a list of addresses names one that should take over: a primary or a work one. */
const namesMain = (value: unknown) => (Array.isArray(value) ? value : [value]).some((e) => isObject(e)
  && (String(pick(e, "primary")).toLowerCase() === "true" || String(pick(e, "type")).toLowerCase() === "work"));

/** An attribute path as we compare it: any case, with or without the schema in front. */
function normal(rawPath: string): string {
  const path = rawPath.trim().toLowerCase();
  return path.startsWith(CORE) ? path.slice(CORE.length) : path;
}

/** An attribute, with or without its schema and a part of it, or a filter in brackets (RFC 7644, 3.5.2). */
const PATH = /^(?:[^\s[\]"]+:)?[a-z$][\w$-]*(?:\.[a-z$][\w$-]*)?(?:\[(?:"(?:[^"\\]|\\.)*"|[^"[\]])+\](?:\.[a-z$][\w$-]*)?)?$/i;

/** The path of an operation, "" without one. One that nobody can read refuses the whole request: ignored, it would look as if it had been done. */
function pathOf(operation: Record<string, unknown>): string {
  const path = pick(operation, "path") ?? "";
  if (typeof path !== "string" || (path && !PATH.test(path.trim()))) throw new ScimError(400, "path must be an attribute, such as displayName", "invalidPath");
  return path;
}

/** One attribute by its path. A path we do not keep is ignored. */
function apply(change: Change, rawPath: string, value: unknown, adding = false): void {
  const path = normal(rawPath);
  // Adding a home address beside the one we keep does not replace it.
  if (adding && path === "emails" && change.profile.email && !namesMain(value)) return;
  if (path === "active") change.active = flag(value);
  else if (path === "username") setUserName(change, value);
  else if (path === "externalid") set(change, "externalId", text(value, "externalId"));
  else if (path === "displayname") set(change, "displayName", text(value, "displayName"));
  else if (path === "name") {
    if (value === undefined) for (const part of ["formatted", "givenName", "familyName"] as const) set(change, part, undefined);
    else setName(change, value);
  }
  else if (path === "name.formatted") set(change, "formatted", text(value, "name.formatted"));
  else if (path === "name.givenname") set(change, "givenName", text(value, "name.givenName"));
  else if (path === "name.familyname") set(change, "familyName", text(value, "name.familyName"));
  else if (/^emails(\[(type eq "work"|primary eq "?true"?)\])?(\.value)?$/.test(path)) set(change, "email", mainEmail(value));
}

/** A whole person, for POST and PUT. */
export function readUser(body: unknown): Change {
  if (!isObject(body)) throw new ScimError(400, "Send a user as a JSON object", "invalidSyntax");
  const change: Change = { profile: { userName: "" } };
  setUserName(change, pick(body, "userName"));
  for (const name of ["externalId", "displayName", "name", "emails", "active"]) {
    const value = pick(body, name);
    if (value !== undefined && value !== null) apply(change, name, value);
  }
  return change;
}

/** `current` with a PATCH applied. */
export function readPatch(body: unknown, current: Profile): Change {
  const operations = isObject(body) ? pick(body, "Operations") : undefined;
  if (!Array.isArray(operations) || !operations.length || operations.length > MAX_OPERATIONS) {
    throw new ScimError(400, `Send 1 to ${MAX_OPERATIONS} Operations`, "invalidSyntax");
  }
  const change: Change = { profile: { ...current } };
  for (const operation of operations) {
    if (!isObject(operation)) throw new ScimError(400, "Each operation must be an object", "invalidSyntax");
    const op = String(pick(operation, "op")).toLowerCase(); // Entra sends Add, Replace and Remove
    const value = pick(operation, "value");
    if (op !== "add" && op !== "replace" && op !== "remove") throw new ScimError(400, "op must be add, replace or remove", "invalidSyntax");
    const path = pathOf(operation);
    if (op === "remove") {
      if (!path) throw new ScimError(400, "remove needs a path", "noTarget");
      apply(change, path, undefined);
    } else if (path) {
      apply(change, path, value, op === "add");
    } else {
      if (!isObject(value)) throw new ScimError(400, "An operation without a path needs an object as its value", "invalidValue");
      for (const [key, v] of Object.entries(value)) apply(change, key, v, op === "add");
    }
  }
  return change;
}

/**
 * What a PUT (a `whole` person) or a PATCH says about `active`, and nothing else: read first and on its own, so a mistake anywhere else in
 * the request cannot keep someone in. Whatever is wrong with the rest is reported after.
 */
export function readActive(body: unknown, whole: boolean): boolean | undefined {
  if (!isObject(body)) return undefined;
  const operations = pick(body, "Operations");
  if (whole || !Array.isArray(operations)) {
    const value = pick(body, "active");
    return value === undefined || value === null ? undefined : flag(value);
  }
  let active: boolean | undefined;
  for (const operation of operations.slice(0, MAX_OPERATIONS).filter(isObject)) {
    if (String(pick(operation, "op")).toLowerCase() === "remove") continue;
    const path = pick(operation, "path");
    const value = pick(operation, "value");
    const said = typeof path === "string" && path ? [[path, value] as const] : isObject(value) ? Object.entries(value) : [];
    for (const [key, v] of said) if (normal(key) === "active") active = flag(v);
  }
  return active;
}

export type Filter = { by: "id" | "userName" | "externalId" | "email"; value: string };
const FILTER = /^\s*(id|userName|externalId|emails(?:\[type eq "work"\])?(?:\.value)?)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i;

/** A string inside a filter, with its quotes. */
function quoted(value: string): string {
  try { return JSON.parse(value) as string; } catch { throw new ScimError(400, "The filter's value is not a valid string", "invalidFilter"); }
}

/** The lookups providers make: one attribute that equals one value. */
export function readFilter(filter: string | null): Filter | null {
  if (!filter) return null;
  const found = filter.length <= 1024 ? FILTER.exec(filter) : null;
  if (!found) throw new ScimError(400, `Only 'eq' on id, userName, externalId or emails is supported`, "invalidFilter");
  const value = quoted(found[2]);
  const name = found[1].toLowerCase();
  return { by: name === "username" ? "userName" : name === "externalid" ? "externalId" : name === "id" ? "id" : "email", value };
}

/** A group as it should become. What is not sent is not there. `all`: the group holds only `on`, else `on` comes in and `off` goes out. */
export interface GroupChange { name?: string; externalId?: string | null; members?: { all: boolean; on: string[]; off: string[] } }

const GROUP_CORE = "urn:ietf:params:scim:schemas:core:2.0:group:";
/** How Entra and Okta name one member to take out. The ID keeps its case. */
const ONE_MEMBER = /^(?:urn:ietf:params:scim:schemas:core:2\.0:group:)?members\[\s*value\s+eq\s+("(?:[^"\\]|\\.)*")\s*\]$/i;

/** The IDs in a members value. Anything else is an error, never read as nobody: that would empty the group. */
function memberIds(value: unknown): string[] {
  if (value === null) throw new ScimError(400, "members cannot be null. Leave it out to change nobody, or send [] to empty the group", "invalidValue");
  return (Array.isArray(value) ? value : [value]).map((member) => {
    const id = isObject(member) ? pick(member, "value") : member;
    if (typeof id !== "string" || !id || id.length > MAX_VALUE_LENGTH) throw new ScimError(400, "Each member needs an id as its value", "invalidValue");
    return id;
  });
}

function groupName(value: unknown): string {
  const name = text(value, "displayName");
  if (!name?.trim()) throw new ScimError(400, "displayName is required", "invalidValue");
  return name;
}

/**
 * A whole group, for POST and PUT. Without a list of members it says nothing about them. `null` is refused, here and in a PATCH: RFC 7643, 2.5
 * reads it as nobody, but many programs write it for "not set", and then everybody would lose the group's locker. `[]` empties it (RFC 7644, 3.5.1).
 */
export function readGroup(body: unknown): GroupChange {
  if (!isObject(body)) throw new ScimError(400, "Send a group as a JSON object", "invalidSyntax");
  const members = pick(body, "members");
  const externalId = pick(body, "externalId");
  return {
    name: groupName(pick(body, "displayName")), // Sent as null it is cleared, as in a PATCH.
    ...(externalId !== undefined && { externalId: text(externalId, "externalId") ?? null }),
    ...(members !== undefined && { members: { all: true, on: [...new Set(memberIds(members))], off: [] } }),
  };
}

/** A PATCH, with its operations taken in order: the last word about a person counts. How many there are is limited by the size of the request. */
export function readGroupPatch(body: unknown): GroupChange {
  const operations = isObject(body) ? pick(body, "Operations") : undefined;
  if (!Array.isArray(operations) || !operations.length) throw new ScimError(400, "Send at least one operation in Operations", "invalidSyntax");
  const change: GroupChange = {};
  const inside = new Map<string, boolean>();
  let all = false;
  let touched = false;
  const setMembers = (op: string, ids: string[]) => {
    touched = true;
    if (op === "replace") { all = true; inside.clear(); }
    for (const id of ids) inside.set(id, op !== "remove");
  };
  const one = (op: string, rawPath: string, value: unknown) => {
    const single = ONE_MEMBER.exec(rawPath.trim());
    if (single && op === "remove") return setMembers(op, [quoted(single[1])]);
    const lower = rawPath.trim().toLowerCase();
    const path = lower.startsWith(GROUP_CORE) ? lower.slice(GROUP_CORE.length) : lower;
    if (path === "members") {
      // RFC 7644, 3.5.2.2: without a value, everybody goes.
      if (op === "remove" && value === undefined) setMembers("replace", []);
      else setMembers(op, memberIds(value));
    } else if (path.startsWith("members")) throw new ScimError(400, "Only members, or members[value eq \"id\"] to remove one, is supported", "invalidPath");
    else if (path === "displayname") change.name = groupName(op === "remove" ? undefined : value);
    else if (path === "externalid") change.externalId = (op === "remove" ? undefined : text(value, "externalId")) ?? null;
  };
  for (const operation of operations) {
    if (!isObject(operation)) throw new ScimError(400, "Each operation must be an object", "invalidSyntax");
    const op = String(pick(operation, "op")).toLowerCase();
    const value = pick(operation, "value");
    if (op !== "add" && op !== "replace" && op !== "remove") throw new ScimError(400, "op must be add, replace or remove", "invalidSyntax");
    const path = pathOf(operation);
    if (path) one(op, path, value);
    else if (op === "remove") throw new ScimError(400, "remove needs a path", "noTarget");
    else if (!isObject(value)) throw new ScimError(400, "An operation without a path needs an object as its value", "invalidValue");
    else for (const [key, v] of Object.entries(value)) one(op, key, v);
  }
  if (touched) {
    const ids = [...inside];
    change.members = { all, on: ids.filter(([, on]) => on).map(([id]) => id), off: all ? [] : ids.filter(([, on]) => !on).map(([id]) => id) };
  }
  return change;
}

export type GroupFilter = { by: "id" | "displayName" | "externalId"; value: string };
const GROUP_FILTER = /^\s*(id|displayName|externalId)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i;

export function readGroupFilter(filter: string | null): GroupFilter | null {
  if (!filter) return null;
  const found = filter.length <= 1024 ? GROUP_FILTER.exec(filter) : null;
  if (!found) throw new ScimError(400, "Only 'eq' on id, displayName or externalId is supported", "invalidFilter");
  const name = found[1].toLowerCase();
  return { by: name === "displayname" ? "displayName" : name === "externalid" ? "externalId" : "id", value: quoted(found[2]) };
}

/** Whether the provider wants a group's people in the answer: what it says, or `unasked`. Entra asks to leave them out. */
export function wantsMembers(params: URLSearchParams, unasked = true): boolean {
  const names = (value: string) => value.toLowerCase().split(",").map((n) => n.trim().replace(GROUP_CORE, ""));
  const only = params.get("attributes");
  return !names(params.get("excludedAttributes") ?? "").includes("members") && (only ? names(only).some((n) => n === "members" || n.startsWith("members.")) : unasked);
}
