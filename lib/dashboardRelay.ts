import {createPublicKey, verify, type JsonWebKey} from "node:crypto";

// The dashboard server proves itself with a short-lived token that Google signs for its own
// service identity. There is no shared secret to store, rotate or leak.
export const relayAudience = "https://fairways.tech/api/corporate-visit";
const dashboardIdentity = "100946841038554723102";
const keysUrl = "https://www.googleapis.com/oauth2/v3/certs";
type SigningKey = JsonWebKey & {kid?: string};
let keys: SigningKey[] = [];
let readAt = 0;
let nextRead = 0;
let reading: Promise<void> | null = null;

async function readKeys() {
  // An unknown key id may ask for fresh keys at most once a minute, a failed read again after five seconds.
  nextRead = Date.now() + 5_000;
  const response = await fetch(keysUrl, {redirect: "error", cache: "no-store", signal: AbortSignal.timeout(3000)});
  if (!response.ok) throw new Error("KEYS_UNAVAILABLE");
  const data = await response.json();
  if (!Array.isArray(data?.keys)) throw new Error("KEYS_UNAVAILABLE");
  keys = data.keys;
  readAt = Date.now();
  nextRead = readAt + 60_000;
}

async function signingKey(kid: string) {
  const find = () => keys.find(key => key.kid === kid);
  if (find() && Date.now() - readAt < 3_600_000) return find();
  if (reading || Date.now() >= nextRead) {
    reading ??= readKeys().finally(() => {reading = null;});
    await reading;
  }
  return find();
}

const part = (value: string) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

/** The identity server reports sign-in attempts for the Founder's Slack channel. */
export const signInAudience = "https://fairways.tech/api/corporate-sign-in";
const identityServer = "101563679955453789690";

export function fromDashboardServer(authorization: string | null) {
  return fromGoogleIdentity(authorization, relayAudience, dashboardIdentity);
}
export function fromIdentityServer(authorization: string | null) {
  return fromGoogleIdentity(authorization, signInAudience, identityServer);
}

async function fromGoogleIdentity(authorization: string | null, audience: string, subject: string) {
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization ?? "")?.[1];
  if (!token || token.length > 4096) return false;
  try {
    const [head, claims, signature] = token.split(".");
    const {alg, kid} = part(head);
    if (alg !== "RS256" || typeof kid !== "string") return false;
    const value = part(claims);
    const now = Date.now() / 1000;
    // Cheap checks first, so an arbitrary token cannot cause a key request.
    if (value.iss !== "https://accounts.google.com" || value.aud !== audience || value.sub !== subject ||
        typeof value.exp !== "number" || value.exp <= now || value.exp > now + 7200 ||
        typeof value.iat !== "number" || value.iat > now + 300) return false;
    const key = await signingKey(kid);
    return !!key && verify("RSA-SHA256", Buffer.from(head + "." + claims),
      createPublicKey({key, format: "jwk"}), Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}
