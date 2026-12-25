/** What providers send. The Entra and Okta bodies are copied from their own documentation (read 2026-12-21). */
import { describe, expect, it } from "vitest";
import { readFilter, readGroup, readGroupPatch, readPatch, readUser, ScimError, type Profile } from "../../src/scim/request";

const ann: Profile = { userName: "ann@x.test", givenName: "Ann", familyName: "Lee", email: "ann@x.test" };
const patch = (...Operations: unknown[]) => readPatch({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations }, ann);
const refusal = (run: () => unknown) => { try { run(); } catch (e) { return e instanceof ScimError ? [e.status, e.scimType] : e; } return "accepted"; };

describe("a whole user", () => {
  it("reads Entra's create request", () => {
    expect(readUser({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"],
      externalId: "0a21f0f2-8d2a-4f8e-bf98-7363c4aed4ef", userName: "Test_User_00aa00aa", active: true,
      emails: [{ primary: true, type: "work", value: "Test_User_11bb11bb@testuser.com" }],
      meta: { resourceType: "User" }, name: { formatted: "givenName familyName", familyName: "familyName", givenName: "givenName" }, roles: [],
    })).toEqual({
      active: true,
      profile: { userName: "Test_User_00aa00aa", externalId: "0a21f0f2-8d2a-4f8e-bf98-7363c4aed4ef", formatted: "givenName familyName", givenName: "givenName", familyName: "familyName", email: "Test_User_11bb11bb@testuser.com" },
    });
  });
  it("reads Okta's create request, and keeps nothing of the password or groups in it", () => {
    const change = readUser({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "test.user@okta.local", name: { givenName: "Test", familyName: "User" },
      emails: [{ primary: true, value: "test.user@okta.local", type: "work" }], displayName: "Test User", locale: "en-US",
      externalId: "00ujl29u0le5T6Aj10h7", groups: [], password: "1mz050nq", active: true,
    });
    expect(change.profile.displayName).toBe("Test User");
    expect(JSON.stringify(change)).not.toMatch(/1mz050nq|groups|locale/);
  });
  it("leaves active unset when the provider does not say", () => expect(readUser({ userName: "a" }).active).toBeUndefined());
  it("refuses a body without a userName, and one that is not an object", () => {
    expect(refusal(() => readUser({ displayName: "x" }))).toEqual([400, "invalidValue"]);
    expect(refusal(() => readUser([]))).toEqual([400, "invalidSyntax"]);
    expect(refusal(() => readUser({ userName: "x".repeat(257) }))).toEqual([400, "invalidValue"]);
  });
});

describe("a patch", () => {
  it.each([
    ["Entra by default", { op: "Replace", path: "active", value: "False" }],
    ["Entra with its compliance flag", { op: "replace", path: "active", value: false }],
    ["Okta", { op: "replace", value: { active: false } }],
    ["a full attribute path", { op: "replace", path: "urn:ietf:params:scim:schemas:core:2.0:User:active", value: false }],
    ["another case", { op: "replace", value: { Active: "false" } }],
  ])("reads a switch-off from %s", (_who, operation) => expect(patch(operation)).toEqual({ profile: ann, active: false }));

  it("refuses an active value it cannot read, instead of ignoring it", () => {
    for (const value of ["no", 0, null, "", {}]) expect(refusal(() => patch({ op: "replace", path: "active", value }))).toEqual([400, "invalidValue"]);
    expect(refusal(() => patch({ op: "remove", path: "active" }))).toEqual([400, "invalidValue"]);
  });
  it("reads Entra's several attributes, one path each", () => {
    expect(patch(
      { op: "Replace", path: "displayName", value: "Pvlo" },
      { op: "Replace", path: 'emails[type eq "work"].value', value: "TestBcwqnm@test.microsoft.com" },
      { op: "Replace", path: "name.givenName", value: "Gtfd" },
      { op: "Replace", path: "name.familyName", value: "Pkqf" },
      { op: "Replace", path: "externalId", value: "Eqpj" },
      { op: "Replace", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:employeeNumber", value: "Eqpj" },
    ).profile).toEqual({ userName: "ann@x.test", displayName: "Pvlo", email: "TestBcwqnm@test.microsoft.com", givenName: "Gtfd", familyName: "Pkqf", externalId: "Eqpj" });
  });
  it("reads Entra's several attributes in one object", () => {
    expect(patch({ op: "replace", value: { displayName: "Bjfe", "name.givenName": "Kkom", "name.familyName": "Unua", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:employeeNumber": "Aklq" } }).profile)
      .toMatchObject({ displayName: "Bjfe", givenName: "Kkom", familyName: "Unua" });
  });
  it("ignores what it does not keep, another email included, and can clear a value", () => {
    expect(patch({ op: "add", path: "nickName", value: "Babs" }, { op: "add", path: 'emails[type eq "home"].value', value: "h@x.test" }).profile).toEqual(ann);
    expect(patch({ op: "remove", path: "name.givenName" }).profile).toEqual({ userName: "ann@x.test", familyName: "Lee", email: "ann@x.test" });
  });
  it("keeps the main address when another kind is added, and takes a new main one", () => {
    expect(patch({ op: "add", path: "emails", value: [{ type: "home", value: "h@x.test" }] }).profile.email).toBe("ann@x.test");
    expect(patch({ op: "add", value: { emails: [{ type: "work", value: "w@x.test" }] } }).profile.email).toBe("w@x.test");
    expect(patch({ op: "replace", path: "emails", value: [{ type: "home", value: "h@x.test" }] }).profile.email).toBe("h@x.test");
  });
  it("never reads a role", () => expect(JSON.stringify(patch({ op: "add", path: "roles", value: [{ value: "admin" }] }, { op: "add", value: { role: "admin" } }))).not.toContain("admin"));
  it("refuses a malformed one", () => {
    expect(refusal(() => readPatch({}, ann))).toEqual([400, "invalidSyntax"]);
    expect(refusal(() => patch({ op: "move", path: "active" }))).toEqual([400, "invalidSyntax"]);
    expect(refusal(() => patch({ op: "remove" }))).toEqual([400, "noTarget"]);
    expect(refusal(() => patch({ op: "remove", path: "userName" }))).toEqual([400, "invalidValue"]);
    expect(refusal(() => patch(...Array(101).fill({ op: "add", path: "title", value: "x" })))).toEqual([400, "invalidSyntax"]);
  });
});

describe("a path", () => {
  const group = (...Operations: unknown[]) => readGroupPatch({ Operations });
  const name = { op: "replace", path: "displayName", value: "Ops" };

  it.each(["displayName[", "members[value eq \"1\"", "name.", "display name", "emails[]", "]", "urn:x:", "emails[type eq \"work].value"])("that cannot be read refuses the whole patch: %s", (path) => {
    expect(refusal(() => group(name, { op: "replace", path, value: "x" }))).toEqual([400, "invalidPath"]);
    expect(refusal(() => patch(name, { op: "replace", path, value: "x" }))).toEqual([400, "invalidPath"]);
  });
  it.each(["schemas", "nickName", " meta.location ", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:manager.value", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User",
    'addresses[type eq "work"].formatted', 'emails[type eq "a]b"].value', 'phoneNumbers[type eq "work" and (primary eq true)].value', "manager.$ref"])("that is only not kept here is ignored: %s", (path) => {
    expect(group(name, { op: "replace", path, value: "x" })).toEqual({ name: "Ops" });
    expect(patch({ op: "replace", path, value: "x" }).profile).toEqual(ann);
  });
});

describe("a group's external ID", () => {
  it("is cleared by null, and left alone when it is not sent", () => {
    expect(readGroup({ displayName: "Ops", externalId: null })).toEqual({ name: "Ops", externalId: null });
    expect(readGroup({ displayName: "Ops" })).toEqual({ name: "Ops" });
    expect(readGroup({ displayName: "Ops", externalId: "7" })).toEqual({ name: "Ops", externalId: "7" });
  });
});

describe("a filter", () => {
  it("reads the lookups providers make", () => {
    expect(readFilter('userName eq "test.user@okta.local"')).toEqual({ by: "userName", value: "test.user@okta.local" });
    expect(readFilter('USERNAME EQ "a \\"b\\""')).toEqual({ by: "userName", value: 'a "b"' });
    expect(readFilter('externalId eq "1"')).toEqual({ by: "externalId", value: "1" });
    expect(readFilter('emails[type eq "work"].value eq "a@b.c"')).toEqual({ by: "email", value: "a@b.c" });
    expect(readFilter(null)).toBeNull();
  });
  it("refuses the rest", () => {
    for (const f of ['userName co "a"', "userName eq a", 'title eq "x"', 'userName eq "a" or id eq "b"']) expect(refusal(() => readFilter(f))).toEqual([400, "invalidFilter"]);
  });
});
