import {isIP} from "node:net";
import {createHash, randomUUID} from "node:crypto";
import {parseUserAgent} from "./parseUserAgent";
import {lookupIpLocation, vercelIpLocation} from "./corporateIpLocation";
import {fromDashboardServer} from "./dashboardRelay";
import {issueNumber, verifiedNumber, wellFormed, type VisitorNumber} from "./visitorNumber";

const origin = "https://dev.fairways.tech";
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Cache-Control": "no-store",
  "Vary": "Origin",
};
const eventNames = {
  visit: "Visit session",
  navigation: "Page navigation",
  field: "Form field activated",
  "login-attempt": "Sign-in attempted",
} as const;
const pages = {
  entry: "Corporate entry",
  dashboard: "Dashboard",
  association: "Association portal",
  other: "Other page",
} as const;
const fields = {
  "login-email": "Sign-in email field",
  "login-password": "Sign-in password field",
  input: "Input",
  textarea: "Text area",
  select: "Selection",
} as const;
type VisitEvent = {
  event: keyof typeof eventNames;
  page: keyof typeof pages;
  field?: keyof typeof fields;
  email?: string;
};

function browserRequest(request: Request) {
  return request.headers.get("origin") === origin &&
    new URL(request.url).origin === "https://fairways.tech";
}

const json = (status: number, body: object, extra: Record<string, string> = cors) =>
  new Response(JSON.stringify(body), {status, headers: {...extra, "Content-Type": "application/json"}});

/** Gives a dashboard or app visitor their own dotted address with a proof. */
export function visitorNumber(request: Request) {
  if (!browserRequest(request)) return new Response(null, {status: 403, headers: {"Cache-Control": "no-store"}});
  const ip = process.env.VERCEL === "1" ? request.headers.get("x-vercel-forwarded-for")?.trim() ?? "" : "";
  if (ip && !withinBudget(ip, addressBudget)) return new Response(null, {status: 429, headers: cors});
  const number = issueNumber(ip);
  return number ? json(200, number) : new Response(null, {status: 503, headers: cors});
}

/** The sign-in record keeps a dotted address only after this check. It tells the caller nothing
 * it did not already have, so it needs no identity of its own. */
export async function checkNumber(request: Request) {
  const refused = (status: number) => new Response(null, {status, headers: {"Cache-Control": "no-store"}});
  const caller = request.headers.get("x-vercel-forwarded-for")?.trim() ?? "";
  if (process.env.VERCEL !== "1" || !isIP(caller)) return refused(503);
  if (!withinBudget(caller, checkBudget)) return refused(429);
  const size = Number(request.headers.get("content-length"));
  if (!(size > 0 && size <= 512)) return refused(413);
  const ip = verifiedNumber(await request.json().catch(() => null));
  return ip ? json(200, {ip}, {"Cache-Control": "no-store"}) : refused(400);
}

export function preflight(request: Request) {
  if (!browserRequest(request) || request.headers.get("access-control-request-method") !== "POST" ||
      request.headers.get("access-control-request-headers")?.trim().toLowerCase() !== "content-type") {
    return new Response(null, {status: 403, headers: {"Cache-Control": "no-store"}});
  }
  return new Response(null, {status: 204, headers: {
    ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600", "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
  }});
}

const sources = {
  direct: "Direct visit", dashboard: "Dashboard referral", website: "Fairways.Tech website",
  external: "External referral", unknown: "Source unavailable",
} as const;
const knownPaths = ["/", "/login", "/dashboard/workspace", "/dashboard/administration", "/dashboard/farmers"];
type VisitBatch = {visit: string; events: VisitEvent[]; firstStep?: number;
  source?: keyof typeof sources; path?: string; screen?: string; hasCampaign?: boolean; address?: VisitorNumber};

// HTML email input syntax, with the same length bound as the Corporate sign-in form.
const emailPattern = /^[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function validEvent(data: unknown): data is VisitEvent {
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.keys(data).some(key => !["page", "event", "field", "email"].includes(key))) return false;
  const item = data as Record<string, unknown>;
  if (typeof item.event !== "string" || !Object.prototype.hasOwnProperty.call(eventNames, item.event) ||
      typeof item.page !== "string" || !Object.prototype.hasOwnProperty.call(pages, item.page)) return false;
  if ("email" in item && (item.event !== "login-attempt" || !["entry", "dashboard"].includes(item.page) || typeof item.email !== "string" ||
      item.email.length > 254 || /\s/.test(item.email) || !emailPattern.test(item.email))) return false;
  if (item.event === "field") return typeof item.field === "string" && Object.prototype.hasOwnProperty.call(fields, item.field);
  return !("field" in item);
}

const maxBytes = 4096;
async function readEvent(request: Request): Promise<VisitBatch | null> {
  if (!request.body || Number(request.headers.get("content-length")) > maxBytes) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let offset = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (offset + value.length > maxBytes) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, offset);
      offset += value.length;
    }
    const data = JSON.parse(new TextDecoder().decode(bytes.subarray(0, offset)));
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some(key => !["visit", "events", "firstStep", "source", "path", "screen", "hasCampaign", "address"].includes(key))) return null;
    // Display only: an unusable address is left out, and the visit still counts.
    if ("address" in data && !wellFormed(data.address)) delete data.address;
    if ("hasCampaign" in data && typeof data.hasCampaign !== "boolean") return null;
    if (("firstStep" in data && (!Number.isSafeInteger(data.firstStep) || data.firstStep < 1 || data.firstStep > 1e9)) ||
        ("source" in data && (typeof data.source !== "string" || !Object.hasOwn(sources, data.source))) ||
        ("path" in data && !knownPaths.includes(data.path)) ||
        ("screen" in data && (typeof data.screen !== "string" || !/^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(data.screen) || /\s/.test(data.screen)))) return null;
    if (typeof data.visit !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.visit) ||
        !Array.isArray(data.events) || data.events.length < 1 || data.events.length > 12 ||
        !data.events.every(validEvent)) return null;
    return data;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

// Best-effort, per warm function instance. A submitted email is a browser claim.
// Addresses and visits are counted apart, so one cannot use up the other.
const newBudget = () => ({windowEnd: 0, counts: new Map<string, number>(), total: 0});
const visitBudget = newBudget(), addressBudget = newBudget(), checkBudget = newBudget();
// One household or phone holds a whole IPv6 /64, so its addresses share one budget.
function budgetKey(ip: string) {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const first = head ? head.split(":") : [];
  const missing = tail === undefined ? 0 : 8 - first.length - (tail ? tail.split(":").length : 0);
  return [...first, ...Array(Math.max(0, missing)).fill("0")].slice(0, 4).map(part => part.replace(/^0+(?=.)/, "")).join(":");
}
function withinBudget(address: string, budget = visitBudget) {
  const ip = budgetKey(address);
  const now = Date.now();
  if (now >= budget.windowEnd) {
    budget.windowEnd = now + 60_000;
    budget.counts.clear();
    budget.total = 0;
  }
  const count = budget.counts.get(ip) ?? 0;
  if (count >= 120 || budget.total >= 600) return false;
  budget.counts.set(ip, count + 1);
  budget.total++;
  return true;
}

const messageTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Amsterdam", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
});

function section(text: string) {
  return {type: "section", text: {type: "mrkdwn", text, verbatim: true}};
}
function context(text: string) {
  return {type: "context", elements: [{type: "mrkdwn", text, verbatim: true}]};
}

type Place = {city: string; region: string; country: string; radiusKm: number | null};
const placeText = (g: Place) => [g.city, g.region, g.country].filter(Boolean).join(", ").replace(/&/g, "&amp;") +
  (g.radiusKm ? " (within about " + g.radiusKm + " km)" : "");

/** A short mark of the browser's own description and languages. Equal marks mean the same kind of browser
 * with the same settings, which often is one device; different marks are certainly different browsers. */
function browserMark(userAgent: string, languages: string) {
  return createHash("sha256").update(userAgent + "\n" + languages).digest("hex").slice(0, 6);
}

async function slackPayload(data: VisitBatch, headers: Headers, ip: string, relayed: boolean) {
  const userAgent = headers.get("user-agent") ?? "";
  const {device, browserLabel, model, os: family, isBot} = parseUserAgent(userAgent, headers.get("sec-ch-ua-model"));
  // Chromium browsers hide the real Android version ("Android 10; K") but send it as a hint once the dashboard asks.
  const release = /^"(\d{1,3}(?:\.\d{1,3}){0,2})"$/.exec(headers.get("sec-ch-ua-platform-version") ?? "")?.[1];
  const os = family + (release && release !== "0.0.0" && family === "Android" ? " " + release.replace(/(?:\.0)+$/, "") : "");
  // The dashboard sees IPv6 when the device has it; this site only ever sees the dotted IPv4 address.
  const v6 = isIP(ip) === 6 ? ip : null;
  const v4 = isIP(ip) === 4 ? ip : verifiedNumber(data.address);
  const [lookup, v4Lookup] = await Promise.all([lookupIpLocation(ip), v6 && v4 ? lookupIpLocation(v4) : null]);
  const geo = lookup ?? vercelIpLocation(relayed ? new Headers() : headers);
  const area = [geo.city, geo.region, geo.country].filter(Boolean).join(", ").replace(/&/g, "&amp;");
  const locationTitle = area || geo.mapLink
    ? "Estimated location: " + (area || "see coordinates") + (geo.radiusKm ? " (within about " + geo.radiusKm + " km)" : "")
    : "Location unavailable";
  const comparison = v4Lookup && placeText(v4Lookup) !== placeText(geo) ? "IPv4 estimate for comparison: " + placeText(v4Lookup) : "";
  const locationDetails = [
    lookup ? (v6 ? "IPv6" : "IPv4") + "-based estimate (<https://www.maxmind.com|MaxMind GeoLite>)" : (area || geo.mapLink) && "IP-based estimate (Vercel)",
    v6 ? "IPv6: \`" + v6 + "\` (used for the location)"
      : relayed ? "IPv6: none - this device reached the dashboard over IPv4" : "IPv6: not visible - this route is IPv4 only",
    "IPv4: " + (v4 ?? "not reported"),
    comparison,
    geo.network && "Network: " + geo.network.replace(/&/g, "&amp;"),
    geo.asn && "ASN: " + geo.asn,
    geo.mapLink && "🗺️ IP-based coordinates: " + geo.mapLink,
  ].filter(Boolean).join("\n");
  const deviceIcon = isBot ? "🤖" : /iPhone|iPad|Android/.test(device) ? "📱" : "💻";
  const first = data.events[0].event;
  const last = data.events[data.events.length - 1].event;
  const hasLogin = data.events.some(item => item.event === "login-attempt");
  const title = first === "visit" ? "👤 New visit session" : hasLogin ? "🎯 Sign-in attempted" : "👤 Visit session";
  const firstStep = data.firstStep ?? 1;
  const journey = data.events.map((item, index) => {
    let line: string;
    if (item.event === "field") line = fields[item.field!] + " activated";
    else if (item.event === "login-attempt") line = "Sign-in attempted";
    else line = pages[item.page] + (item.event === "navigation" ? " navigation" : " viewed");
    return (firstStep + index) + ". " + line + (data.path ? " — " + data.path : "");
  });
  const emails = data.events.flatMap((item, index) => item.email
    ? [{type: "section", text: {type: "plain_text",
        text: "✉️ Email entered at step " + (firstStep + index) + " (unverified)\n" + item.email}}] : []);
  const languages = (headers.get("accept-language") ?? "").slice(0, 120);
  const shownLanguages = languages.split(",").map(part => part.split(";")[0].trim())
    .filter(tag => /^(?:[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}|\*)$/i.test(tag)).slice(0, 6).join(", ");
  const details = [os, data.screen, shownLanguages && "Languages: " + shownLanguages,
    last === "visit" || last === "navigation" ? "Page viewed" : eventNames[last]].filter(Boolean).join(" • ");
  const mark = userAgent ? "Browser mark: \`" + browserMark(userAgent, languages) + "\`" : "";
  const eventId = randomUUID();
  return {
    unfurl_links: false,
    unfurl_media: false,
    text: "🟠 DEV " + eventNames[first] + " on dev.fairways.tech",
    blocks: [
      {type: "header", text: {type: "plain_text", text: title, emoji: true}},
      context(["🟠 DEV • dev.fairways.tech", deviceIcon + " " + device + " • " + browserLabel, model && "Model: " + model, messageTime.format(new Date())].filter(Boolean).join("\n")),
      section("*🧭 Journey*\n" + journey.join("\n")),
      ...emails,
      section("*📍 " + locationTitle + "*\n" + locationDetails),
      ...(data.source ? [section("*🌐 " + sources[data.source] + "*" + (data.hasCampaign ? "\nCampaign link" : ""))] : []),
      context("⚙️ " + details + (mark ? "\n" + mark : "") + "\n_Session: \`" + data.visit.slice(0, 8) + "…\` • Event: \`" + eventId.slice(0, 8) + "…\`_"),
    ],
  };
}

export async function postToSlack(webhook: string, body: string) {
  async function post(attempt: number): Promise<Response | undefined> {
    try {
      const result = await fetch(webhook, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
        headers: {"Content-Type": "application/json"}, body,
      });
      if (!result.ok) {
        const wait = result.headers.get("retry-after") ?? "";
        console.warn("[CORPORATE_VISIT] Slack rejected", {attempt, status: result.status,
          retryAfterSeconds: /^\d{1,6}$/.test(wait) ? Number(wait) : null});
      }
      return result;
    } catch (error) {
      const cause = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "transport";
      console.warn("[CORPORATE_VISIT] Slack delivery uncertain", {attempt, cause});
      return undefined;
    }
  }
  let result = await post(1);
  // Retry only an explicit rate rejection, never an uncertain delivery.
  if (result?.status === 429) {
    const wait = result.headers.get("retry-after");
    if (wait && /^[1-5]$/.test(wait)) {
      await new Promise(resolve => setTimeout(resolve, Number(wait) * 1000));
      result = await post(2);
    }
  }
  return result?.ok === true;
}

export async function receiveVisit(request: Request) {
  // The dashboard reaches visitors over IPv6 as well; this site has IPv4 only. Its server may
  // therefore pass on the address it saw. A browser can never supply an address itself.
  const relayed = request.headers.has("authorization");
  if (relayed ? !(await fromDashboardServer(request.headers.get("authorization"))) : !browserRequest(request)) {
    return new Response(null, {status: 403, headers: {"Cache-Control": "no-store"}});
  }
  const reply = (status: number) => new Response(null, {status, headers: cors});
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return reply(415);
  const data = await readEvent(request);
  if (!data) return reply(400);
  // Only an edge-observed address is used. No IP/host/location is accepted in the payload.
  const ip = request.headers.get(relayed ? "x-fairways-visitor-ip" : "x-vercel-forwarded-for")?.trim() ?? "";
  if (process.env.VERCEL !== "1" || !isIP(ip)) return reply(503);
  if (!withinBudget(ip)) return reply(429);

  const webhook = process.env.SLACK_WEBHOOK_URL_DEV;
  if (!webhook) {
    console.warn("[CORPORATE_VISIT] DEV webhook is not configured");
    return reply(204);
  }
  if (!/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(webhook)) {
    console.warn("[CORPORATE_VISIT] Invalid DEV webhook configuration");
    return reply(503);
  }
  const sent = await postToSlack(webhook, JSON.stringify(await slackPayload(data, request.headers, ip, relayed)));
  return reply(sent ? 204 : 502);
}
