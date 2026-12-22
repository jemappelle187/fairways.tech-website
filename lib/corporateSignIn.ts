import {isIP} from "node:net";
import {fromIdentityServer} from "./dashboardRelay";
import {lookupIpLocation} from "./corporateIpLocation";
import {postToSlack} from "./corporateVisit";

// Only the Fairways identity server may report a sign-in attempt; a browser cannot reach this channel.
const headings = {
  SIGNED_IN: "✅ Signed in",
  CODE_REQUIRED: "🔐 Password accepted - email code required",
  WRONG_DETAILS: "⚠️ Sign-in failed - wrong email or password",
  TOO_MANY_ATTEMPTS: "⛔ Sign-in blocked - too many attempts",
  ACCOUNT_DISABLED: "⛔ Sign-in refused - account disabled",
  MORE_FAILURES: "⚠️ More failed sign-ins",
} as const;
const platforms: Record<string, string> = {IOS: "iOS", ANDROID: "Android", MACOS: "macOS", WINDOWS: "Windows", LINUX: "Linux", CHROMEOS: "ChromeOS"};
const activity = "https://dev.fairways.tech/sign-in-activity";
type Notice = {outcome: keyof typeof headings; client: "WEB_BROWSER" | "MOBILE_APP"; platform: string; deviceType: string;
  account: string | null; at: number; ip: string | null; ipv4?: string | null; browser?: string | null; model?: string | null; osVersion?: string | null};
// Any address the identity server accepted, or the masked form older servers send. Slack shows it as plain text,
// so a stricter pattern here would only drop a notice the Founder should see.
const accountPattern = /^[^\s@<>\x00-\x1f\x7f]{1,128}@[^\s@<>\x00-\x1f\x7f]{1,253}$/;

export function readNotice(value: unknown): Notice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = ["outcome", "client", "platform", "deviceType", "account", "at", "ip"];
  // Later identity servers add the browser, phone model and system version, and the dotted address next to an IPv6 ip;
  // older notices lack them.
  const optional = ["browser", "model", "osVersion", "ipv4"];
  if (!keys.every(key => key in v) || Object.keys(v).some(key => !keys.includes(key) && !optional.includes(key))) return null;
  if (v.model !== undefined && v.model !== null && (typeof v.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,63}$/.test(v.model))) return null;
  if (v.osVersion !== undefined && v.osVersion !== null && (typeof v.osVersion !== "string" || !/^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(v.osVersion))) return null;
  if (v.browser !== undefined && v.browser !== null &&
      (typeof v.browser !== "string" || !/^[A-Z][A-Za-z]{1,15}(?: [A-Z][A-Za-z]{1,15})? \d{1,4}(?:\.\d{1,3})?$/.test(v.browser))) return null;
  if (typeof v.outcome !== "string" || !Object.hasOwn(headings, v.outcome)) return null;
  if (v.client !== "WEB_BROWSER" && v.client !== "MOBILE_APP") return null;
  if (typeof v.platform !== "string" || !/^[A-Z_]{2,20}$/.test(v.platform)) return null;
  if (typeof v.deviceType !== "string" || !/^[A-Z_]{2,20}$/.test(v.deviceType)) return null;
  if (v.account !== null && (typeof v.account !== "string" || v.account.length > 254 || !accountPattern.test(v.account))) return null;
  if (typeof v.at !== "number" || !Number.isSafeInteger(v.at) || Math.abs(v.at - Date.now()) > 86_400_000) return null;
  if (v.ip !== null && (typeof v.ip !== "string" || !isIP(v.ip))) return null;
  if (v.ipv4 !== undefined && v.ipv4 !== null && (typeof v.ipv4 !== "string" || isIP(v.ipv4) !== 4 || isIP(String(v.ip)) !== 6)) return null;
  return v as Notice;
}

const when = (at: number) => {
  const d = new Date(at);
  const date = new Intl.DateTimeFormat("en-GB", {timeZone: "UTC", day: "numeric", month: "long", year: "numeric"}).format(d);
  return date + " at " + d.toISOString().slice(11, 16) + " UTC";
};
const label = (value: string) => platforms[value] ?? value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, " ");

export async function signInMessage(n: Notice) {
  const where = (n.client === "MOBILE_APP" ? "📱 App" : "💻 Dashboard") + " - " + label(n.platform);
  const blocks: object[] = [
    {type: "header", text: {type: "plain_text", text: headings[n.outcome], emoji: true}},
    {type: "context", elements: [{type: "mrkdwn", verbatim: true, text: "🟠 DEV - dev.fairways.tech\n" + where + "\n" + when(n.at)}]},
  ];
  if (n.outcome === "MORE_FAILURES") {
    blocks.push({type: "section", text: {type: "plain_text", text: "More than 20 failed sign-ins in 10 minutes. Further attempts in this period appear only in Sign-in activity."}});
  } else {
    if (n.account) blocks.push({type: "section", text: {type: "plain_text", text: "Account: " + n.account}});
    const system = n.osVersion ? label(n.platform) + " " + n.osVersion.replace(/(?:\.0)+$/, "") : "";
    const phone = [n.model ? "Phone model: " + n.model : "", system ? "System: " + system : "", n.browser ? "Browser: " + n.browser : ""].filter(Boolean);
    if (phone.length) blocks.push({type: "section", text: {type: "plain_text", text: phone.join("\n")}});
    const geo = n.ip ? await lookupIpLocation(n.ip) : null;
    const area = geo ? [geo.city, geo.region, geo.country].filter(Boolean).join(", ") : "";
    const text = n.ip
      ? "📍 " + (area ? "Estimated location: " + area + (geo?.radiusKm ? " (within about " + geo.radiusKm + " km)" : "") : "Location unavailable") +
        "\n" + (isIP(n.ip) === 6 ? "IPv6: " + n.ip + " (used for the location)" + (n.ipv4 ? "\nIPv4: " + n.ipv4 : "") : "IPv4: " + n.ip) +
        (geo?.network ? "\nNetwork: " + geo.network : "")
      : "📍 IP address and location appear in Sign-in activity after about 10 minutes.";
    blocks.push({type: "section", text: {type: "plain_text", text}});
  }
  blocks.push({type: "context", elements: [{type: "mrkdwn", verbatim: true, text: "<" + activity + "|Open Sign-in activity>"}]});
  return {unfurl_links: false, unfurl_media: false, text: "🟠 DEV " + headings[n.outcome], blocks};
}

export async function receiveSignIn(request: Request) {
  const reply = (status: number) => new Response(null, {status, headers: {"Cache-Control": "no-store"}});
  if (!(await fromIdentityServer(request.headers.get("authorization")))) return reply(403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return reply(415);
  const raw = await request.text();
  if (raw.length > 1024) return reply(413);
  let notice: Notice | null = null;
  try { notice = readNotice(JSON.parse(raw)); } catch { notice = null; }
  if (!notice) return reply(400);
  const webhook = process.env.SLACK_WEBHOOK_URL_DEV;
  if (!webhook || !/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(webhook)) {
    console.warn("[CORPORATE_SIGN_IN] DEV webhook is not configured");
    return reply(503);
  }
  return reply(await postToSlack(webhook, JSON.stringify(await signInMessage(notice))) ? 204 : 502);
}
