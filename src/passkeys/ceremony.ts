/**
 * The WebAuthn half of passkeys: what the browser is asked for, and the check of what it sends back. The only
 * module that imports @simplewebauthn/server. Its errors can quote client data, so they are never logged or returned.
 */
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransport, type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { fromBase64Url, toBase64Url } from "../push/base64url";

/**
 * Ed25519, ES256 and RS256. Not post-quantum: the Workers runtime cannot verify ML-DSA yet, and a passkey made with
 * it would register (nothing is attested) and then never sign in. Add -48 (ML-DSA-44) once it can.
 */
const ALGORITHMS = [-8, -7, -257];
const TRANSPORTS = new Set<string>(["ble", "hybrid", "internal", "nfc", "usb"]);
/** The 1023 bytes WebAuthn allows for a credential's id, in base64url. */
const MAX_CREDENTIAL_ID = 1366;

/** Where a ceremony happens. A passkey works only on the host it was made on. */
export interface Site { rpID: string; origin: string }
export function siteOf(request: Request): Site {
  const { hostname, origin } = new URL(request.url);
  return { rpID: hostname, origin };
}

export interface StoredKey { credentialId: string; publicKey: string; counter: number; transports: string }
export type NewKey = StoredKey;

const transportsOf = (stored: string) => JSON.parse(stored) as AuthenticatorTransport[];

export function enrolmentOptions(
  site: Site, person: { id: string; name: string; email: string | null }, existing: { credentialId: string; transports: string }[],
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: "Brain Locker", rpID: site.rpID, userName: person.email ?? person.name, userDisplayName: person.name,
    userID: new Uint8Array(new TextEncoder().encode(person.id)), attestationType: "none", supportedAlgorithmIDs: ALGORITHMS,
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: existing.map((k) => ({ id: k.credentialId, transports: transportsOf(k.transports) })),
  });
}

/** Names no passkey, so it tells a stranger nothing about who has one. */
export const signInOptions = (site: Site): Promise<PublicKeyCredentialRequestOptionsJSON> =>
  generateAuthenticationOptions({ rpID: site.rpID, allowCredentials: [], userVerification: "required" });

/** The challenge a response says it answers, or null. Not proof of anything until the response is verified against it. */
export function claimedChallenge(response: unknown): string | null {
  try {
    const { challenge } = JSON.parse(new TextDecoder().decode(fromBase64Url((response as RegistrationResponseJSON).response.clientDataJSON)));
    return typeof challenge === "string" && challenge.length <= 128 ? challenge : null;
  } catch {
    return null;
  }
}

export const credentialIdOf = (response: unknown): string | null => {
  const id = (response as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.length <= MAX_CREDENTIAL_ID ? id : null;
};

/** The new passkey, or null when the response is not a good answer to `challenge` here. */
export async function verifyEnrolment(site: Site, challenge: string, response: unknown): Promise<NewKey | null> {
  try {
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON, expectedChallenge: challenge, expectedOrigin: site.origin, expectedRPID: site.rpID,
      requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!verified || !registrationInfo) return null;
    const { id, publicKey, counter, transports } = registrationInfo.credential;
    return {
      credentialId: id, publicKey: toBase64Url(publicKey), counter,
      transports: JSON.stringify([...new Set(transports ?? [])].filter((t) => TRANSPORTS.has(t))),
    };
  } catch {
    return null;
  }
}

/** The passkey's new counter, or null when the response was not signed by `key`, for `userId`, over `challenge`, here. */
export async function verifySignIn(site: Site, challenge: string, response: unknown, userId: string, key: StoredKey): Promise<number | null> {
  try {
    // The passkey names the person it was made for. It has to be the person it is stored under.
    const handle = (response as AuthenticationResponseJSON).response.userHandle;
    if (handle && new TextDecoder().decode(fromBase64Url(handle)) !== userId) return null;
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON, expectedChallenge: challenge, expectedOrigin: site.origin, expectedRPID: site.rpID,
      requireUserVerification: true,
      credential: { id: key.credentialId, publicKey: new Uint8Array(fromBase64Url(key.publicKey)), counter: key.counter, transports: transportsOf(key.transports) },
    });
    return verified ? authenticationInfo.newCounter : null;
  } catch {
    return null;
  }
}
