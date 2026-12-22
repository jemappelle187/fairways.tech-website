const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const ts = require("typescript");
const root = path.resolve(__dirname, "..");

// Runs the real route code with its own parsers. Only outbound requests are fixtures.
function load(filename, modules = new Map()) {
  if (modules.has(filename)) return modules.get(filename);
  const {outputText} = ts.transpileModule(fs.readFileSync(path.join(root, filename + ".ts"), "utf8"),
    {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});
  const exports = {};
  modules.set(filename, exports);
  new Function("require", "exports", outputText)(name => name.startsWith("./") ? load(path.join(path.dirname(filename), name), modules) : require(name), exports);
  return exports;
}
const pair = crypto.generateKeyPairSync("rsa", {modulusLength: 2048});
const other = crypto.generateKeyPairSync("rsa", {modulusLength: 2048});
const jwk = {...pair.publicKey.export({format: "jwk"}), kid: "k1", alg: "RS256", use: "sig"};
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(change = {}, key = pair.privateKey, head = {alg: "RS256", kid: "k1"}) {
  const now = Math.floor(Date.now() / 1000);
  const body = encode(head) + "." + encode({iss: "https://accounts.google.com", aud: "https://fairways.tech/api/corporate-visit",
    sub: "100946841038554723102", iat: now, exp: now + 3600, ...change});
  return "Bearer " + body + "." + crypto.sign("RSA-SHA256", Buffer.from(body), key).toString("base64url");
}
const visitor = "2a02:a420:1::7";
const payload = {visit: "0b9f7a52-1c0e-4f6a-9d55-3c2b1a4e5f60", firstStep: 1, source: "direct", path: "/",
  events: [{event: "visit", page: "entry"}]};

async function send(t, headers, body = payload, modules = new Map()) {
  const env = {VERCEL: "1", MAXMIND_ACCOUNT_ID: "fake", MAXMIND_LICENSE_KEY: "fake",
    SLACK_WEBHOOK_URL_DEV: "https://hooks.slack.com/services/T/B/fixture"};
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    url = String(url);
    calls.push({url, body: options?.body});
    if (url.includes("oauth2/v3/certs")) return Response.json({keys: [jwk]});
    if (url.startsWith("https://geolite.info/")) return Response.json({traits: {ip_address: decodeURIComponent(url.split("/").at(-1))},
      city: {names: {en: "The Hague"}}, country: {names: {en: "Netherlands"}}, location: {latitude: 52.08, longitude: 4.31, accuracy_radius: 10}});
    return new Response("ok");
  };
  t.after(() => {for (const key in env) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];});
  try {
    const response = await load("lib/corporateVisit", modules).receiveVisit(new Request("https://fairways.tech/api/corporate-visit", {
      method: "POST", headers: {"content-type": "application/json", "x-vercel-forwarded-for": "8.8.8.8",
        "x-vercel-ip-city": "Groningen", "x-vercel-ip-country": "NL", ...headers}, body: JSON.stringify(body)}));
    return {status: response.status, calls, slack: calls.find(call => call.url.includes("hooks.slack.com"))?.body ?? ""};
  } finally {globalThis.fetch = original;}
}

test("the dashboard server passes on the visitor's IPv6 address", async t => {
  const {status, slack, calls} = await send(t, {authorization: token(), "x-fairways-visitor-ip": visitor});
  assert.equal(status, 204);
  assert.match(slack, /IPv6-based estimate/);
  assert.match(slack, /IPv6: `2a02:a420:1::7` \(used for the location\)/);
  assert.match(slack, /IPv4: not reported/);
  assert.match(slack, /Estimated location: The Hague, Netherlands \(within about 10 km\)/);
  assert.ok(!JSON.stringify(calls).includes("8.8.8.8"));
});
test("the server's own location is never shown as the visitor's", async t => {
  const {slack} = await send(t, {authorization: token(), "x-fairways-visitor-ip": "fd00::1"});
  assert.doesNotMatch(slack, /Groningen/);
});
test("forged, expired and foreign tokens are refused before anything is sent", async t => {
  const now = Math.floor(Date.now() / 1000);
  for (const authorization of [token({}, other.privateKey), token({sub: "1"}), token({aud: "https://example.com"}), token({iss: "x"}),
    token({exp: now - 1}), token({exp: now + 90000}), token({}, pair.privateKey, {alg: "none", kid: "k1"}), token({}, pair.privateKey, {alg: "RS256", kid: "k2"}),
    "Bearer x", "Basic x", ""]) {
    const result = await send(t, {authorization, origin: "https://dev.fairways.tech", "x-fairways-visitor-ip": visitor});
    assert.equal(result.status, 403, authorization.slice(0, 20));
    assert.equal(result.slack, "");
  }
});
test("a browser keeps working but cannot supply an address", async t => {
  const {status, slack} = await send(t, {origin: "https://dev.fairways.tech", "x-fairways-visitor-ip": visitor});
  assert.equal(status, 204);
  assert.match(slack, /IPv4: 8\.8\.8\.8/);
  assert.match(slack, /IPv6: not visible - this route is IPv4 only/);
  assert.doesNotMatch(slack, /2a02/);
  assert.equal((await send(t, {origin: "https://example.com"})).status, 403);
});
test("two first visits at the same moment both arrive, and one /64 shares a budget", async t => {
  const modules = new Map();
  const original = globalThis.fetch;
  t.after(() => {globalThis.fetch = original;});
  const relay = load("lib/dashboardRelay", modules);
  let reads = 0;
  globalThis.fetch = async () => {reads++; await new Promise(r => setTimeout(r, 20)); return Response.json({keys: [jwk]});};
  assert.deepEqual(await Promise.all([relay.fromDashboardServer(token()), relay.fromDashboardServer(token())]), [true, true]);
  assert.equal(reads, 1);
  const statuses = [];
  for (let i = 1; i <= 121; i++) statuses.push((await send(t, {authorization: token(), "x-fairways-visitor-ip": "2a02:a420:1::" + i.toString(16)}, payload, modules)).status);
  assert.deepEqual([statuses[119], statuses[120]], [204, 429]);
  assert.equal((await send(t, {authorization: token(), "x-fairways-visitor-ip": "2a02:a420:1:1::1"}, payload, modules)).status, 204);
});
test("a relayed request without a valid address or body is refused", async t => {
  assert.equal((await send(t, {authorization: token()})).status, 503);
  assert.equal((await send(t, {authorization: token(), "x-fairways-visitor-ip": visitor}, {...payload, ip: "1.1.1.1"})).status, 400);
});

test("the location follows IPv6 while the message shows the visitor's own dotted address", async t => {
  const saved = [process.env.VERCEL, process.env.SLACK_WEBHOOK_URL_DEV];
  process.env.VERCEL = "1"; process.env.SLACK_WEBHOOK_URL_DEV = "https://hooks.slack.com/services/T/B/fixture";
  t.after(() => {["VERCEL", "SLACK_WEBHOOK_URL_DEV"].forEach((key, i) => saved[i] === undefined ? delete process.env[key] : process.env[key] = saved[i]);});
  const site = load("lib/corporateVisit"), url = "https://fairways.tech/api/corporate-visit";
  const ask = headers => site.visitorNumber(new Request(url, {headers: {origin: "https://dev.fairways.tech", ...headers}}));
  const address = await ask({"x-vercel-forwarded-for": "203.0.113.9"}).json();
  assert.equal(address.ip, "203.0.113.9");
  assert.equal(ask({"x-vercel-forwarded-for": "2a02::1"}).status, 503);
  assert.equal(ask({origin: "https://example.com", "x-vercel-forwarded-for": "203.0.113.9"}).status, 403);
  const relay = value => send(t, {authorization: token(), "x-fairways-visitor-ip": visitor}, {...payload, address: value});
  const shown = await relay(address);
  assert.equal(shown.status, 204);
  assert.match(shown.slack, /IPv4: 203\.0\.113\.9/);
  assert.match(shown.slack, /IPv6: `2a02:a420:1::7`/);
  assert.match(shown.slack, /The Hague/);
  assert.ok(shown.calls.some(call => call.url.startsWith("https://geolite.info/") && call.url.includes("2a02")));
  assert.match((await relay({...address, ip: "198.51.100.4"})).slack, /IPv4: not reported/);
  const unusable = await relay({ip: "198.51.100.4"});
  assert.equal(unusable.status, 204);
  assert.match(unusable.slack, /IPv4: not reported/);
  process.env.VERCEL = "1"; process.env.SLACK_WEBHOOK_URL_DEV = "https://hooks.slack.com/services/T/B/fixture";
  const check = (body, caller = "192.0.2.1") => {const text = JSON.stringify(body);
    return site.checkNumber(new Request(url, {method: "PUT", headers: {"x-vercel-forwarded-for": caller, "content-length": String(text.length)}, body: text}));};
  assert.equal((await site.checkNumber(new Request(url, {method: "PUT", headers: {"x-vercel-forwarded-for": "192.0.2.1"}, body: "{}"}))).status, 413);
  assert.deepEqual(await (await check(address)).json(), {ip: "203.0.113.9"});
  for (const wrong of [{...address, until: address.until + 1}, {...address, until: 1}, {}, null]) assert.equal((await check(wrong)).status, 400);
});

test("each message names the browser with its version, all languages and a mark that tells two browsers apart", async t => {
  const chrome = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";
  const samsung = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/30.0 Chrome/143.0.0.0 Mobile Safari/537.36";
  const visit = ua => send(t, {authorization: token(), "x-fairways-visitor-ip": "154.163.223.240", "user-agent": ua, "accept-language": "en,en;q=0.9,fr-GH;q=0.8"});
  const [a, b, again] = [await visit(chrome), await visit(samsung), await visit(chrome)];
  assert.match(a.slack, /Android device • Chrome 154/);
  assert.match(b.slack, /Android device • Samsung Internet 30/);
  assert.match(a.slack, /Languages: en, en, fr-GH/);
  const mark = slack => /Browser mark: `([0-9a-f]{6})`/.exec(slack)?.[1];
  assert.ok(mark(a.slack) && mark(b.slack));
  assert.notEqual(mark(a.slack), mark(b.slack));
  assert.equal(mark(a.slack), mark(again.slack));
  assert.match(a.slack, /IPv6: none - this device reached the dashboard over IPv4/);
  assert.match(a.slack, /IPv4: 154\.163\.223\.240/);
  assert.doesNotMatch(a.slack, /accept-language|Mozilla/);
});
test("client hints add the phone model and the real Android version", async t => {
  const chrome = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";
  const base = {authorization: token(), "x-fairways-visitor-ip": "154.163.223.240", "user-agent": chrome};
  const hinted = await send(t, {...base, "sec-ch-ua-model": '"SM-A155F"', "sec-ch-ua-platform-version": '"14.0.0"'});
  assert.match(hinted.slack, /Model: SM-A155F/);
  assert.match(hinted.slack, /Android 14 •/);
  const plain = await send(t, {...base, "sec-ch-ua-platform-version": '"14.0.0; x"'});
  assert.doesNotMatch(plain.slack, /Model:|Android 14/);
});

test("with both addresses, the IPv4 estimate is given for comparison when it differs", async t => {
  const saved = [process.env.VERCEL, process.env.SLACK_WEBHOOK_URL_DEV];
  process.env.VERCEL = "1"; process.env.SLACK_WEBHOOK_URL_DEV = "https://hooks.slack.com/services/T/B/fixture";
  t.after(() => {["VERCEL", "SLACK_WEBHOOK_URL_DEV"].forEach((key, i) => saved[i] === undefined ? delete process.env[key] : process.env[key] = saved[i]);});
  const site = load("lib/corporateVisit");
  const address = await site.visitorNumber(new Request("https://fairways.tech/api/corporate-visit", {headers: {origin: "https://dev.fairways.tech", "x-vercel-forwarded-for": "94.208.108.238"}})).json();
  const original = globalThis.fetch;
  const env = {MAXMIND_ACCOUNT_ID: "fake", MAXMIND_LICENSE_KEY: "fake"}, kept = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {globalThis.fetch = original; for (const k in env) kept[k] === undefined ? delete process.env[k] : process.env[k] = kept[k];});
  const calls = [];
  globalThis.fetch = async (url, options) => {
    url = String(url); calls.push({url, body: options?.body});
    if (url.includes("oauth2/v3/certs")) return Response.json({keys: [jwk]});
    if (url.startsWith("https://geolite.info/")) {
      const ip = decodeURIComponent(url.split("/").at(-1)), six = ip.includes(":");
      return Response.json({traits: {ip_address: ip}, city: {names: {en: six ? "The Hague" : "Amsterdam"}}, country: {names: {en: "Netherlands"}},
        location: {latitude: 52, longitude: 4, accuracy_radius: six ? 10 : 100}});
    }
    return new Response("ok");
  };
  await site.receiveVisit(new Request("https://fairways.tech/api/corporate-visit", {method: "POST",
    headers: {"content-type": "application/json", authorization: token(), "x-fairways-visitor-ip": "2001:1c00:a7a1:7c00::1"},
    body: JSON.stringify({...payload, address})}));
  const slack = calls.find(call => call.url.includes("hooks.slack.com"))?.body ?? "";
  assert.match(slack, /Estimated location: The Hague, Netherlands \(within about 10 km\)/);
  assert.match(slack, /IPv4 estimate for comparison: Amsterdam, Netherlands \(within about 100 km\)/);
  assert.match(slack, /IPv4: 94\.208\.108\.238/);
});

test("the address typed at a sign-in attempt is shown in full, marked unverified", async t => {
  const body = {...payload, events: [{event: "login-attempt", page: "entry", email: "angel.example@gmail.com"}]};
  const result = await send(t, {authorization: token(), "x-fairways-visitor-ip": "154.163.223.240"}, body);
  assert.match(result.slack, /Email entered at step 1 \(unverified\)\\nangel\.example@gmail\.com/);
  const outside = await send(t, {authorization: token(), "x-fairways-visitor-ip": "154.163.223.240"},
    {...payload, events: [{event: "visit", page: "entry", email: "angel.example@gmail.com"}]});
  assert.equal(outside.slack, "");
});
