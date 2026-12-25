/** A passkey device in Node: makes real ES256 keys and signs what a browser would send, or something wrong on purpose. */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const b64u = (data: Uint8Array | string) => Buffer.from(data).toString("base64url");
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

export interface Lie { origin?: string; rpId?: string; verified?: boolean; challenge?: string; userHandle?: string | null }

export class Authenticator {
  readonly id = b64u(randomBytes(32));
  /** 0 is what synced passkeys always say. */
  counter = 0;
  userId = "";
  readonly #key: KeyObject;
  readonly #jwk: { x: string; y: string };

  constructor(readonly origin: string) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#key = privateKey;
    this.#jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  }

  #client(type: string, challenge: string, lie: Lie) {
    return Buffer.from(JSON.stringify({ type, challenge: lie.challenge ?? challenge, origin: lie.origin ?? this.origin, crossOrigin: false }));
  }
  #data(lie: Lie, flags: number) {
    return Buffer.concat([sha256(lie.rpId ?? new URL(this.origin).hostname), Buffer.from([flags | 1 | (lie.verified === false ? 0 : 4)]), u32(this.counter)]);
  }

  create(options: { challenge: string; user: { id: string } }, lie: Lie = {}) {
    this.userId = Buffer.from(options.user.id, "base64url").toString();
    const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(this.#jwk.x, "base64url"))], [-3, new Uint8Array(Buffer.from(this.#jwk.y, "base64url"))],
    ]) as never);
    const id = Buffer.from(this.id, "base64url");
    const authData = Buffer.concat([this.#data(lie, 0x40), Buffer.alloc(16), u16(id.length), id, cose]);
    const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]) as never);
    return {
      id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64u(this.#client("webauthn.create", options.challenge, lie)), attestationObject: b64u(attestationObject), transports: ["internal", "made-up"] },
    };
  }

  get(options: { challenge: string }, lie: Lie = {}) {
    const [client, data] = [this.#client("webauthn.get", options.challenge, lie), this.#data(lie, 0)];
    const handle = lie.userHandle === undefined ? this.userId : lie.userHandle;
    return {
      id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(client), authenticatorData: b64u(data), signature: b64u(sign("sha256", Buffer.concat([data, sha256(client)]), this.#key)),
        ...(handle !== null && { userHandle: b64u(handle) }),
      },
    };
  }
}
