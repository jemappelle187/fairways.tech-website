import {createHmac, timingSafeEqual} from "node:crypto";
import {isIP} from "node:net";

// This site is reachable over IPv4 only, so it sees a visitor's familiar dotted address while
// the dashboard sees the IPv6 address that gives the better location. The browser carries the
// dotted address to the dashboard with this proof. It cannot make one up or change it.
// Short, because people change networks. It stays a claim about the same browser, not proof of it.
const lifetime = 20 * 60;
export type VisitorNumber = {ip: string; until: number; proof: string};

function seal(ip: string, until: number) {
  // A key derived from the existing server-only webhook address. Nothing new to store.
  const base = process.env.SLACK_WEBHOOK_URL_DEV;
  if (!base) return null;
  const key = createHmac("sha256", base).update("fairways/visitor-number/v1").digest();
  return createHmac("sha256", key).update(ip + "|" + until).digest("base64url");
}

export function issueNumber(address: string | null): VisitorNumber | null {
  const ip = address?.trim() ?? "";
  if (isIP(ip) !== 4) return null;
  const until = Math.floor(Date.now() / 1000) + lifetime;
  const proof = seal(ip, until);
  return proof ? {ip, until, proof} : null;
}

export function wellFormed(value: unknown): value is VisitorNumber {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).sort().join() === "ip,proof,until" && typeof item.ip === "string" && isIP(item.ip) === 4 &&
    Number.isSafeInteger(item.until) && typeof item.proof === "string" && /^[A-Za-z0-9_-]{43}$/.test(item.proof);
}

export function verifiedNumber(value: unknown): string | null {
  if (!wellFormed(value)) return null;
  const now = Date.now() / 1000;
  if (value.until <= now || value.until > now + lifetime + 60) return null;
  const expected = seal(value.ip, value.until);
  return expected && timingSafeEqual(Buffer.from(expected), Buffer.from(value.proof)) ? value.ip : null;
}
