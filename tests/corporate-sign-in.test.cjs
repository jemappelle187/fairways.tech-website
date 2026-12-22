const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const ts = require("typescript");
const root = path.resolve(__dirname, "..");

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
const jwk = {...pair.publicKey.export({format: "jwk"}), kid: "k1", alg: "RS256", use: "sig"};
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(change = {}) {
  const now = Date.UTC(2026, 11, 20, 22, 31) / 1000;
  const body = encode({alg: "RS256", kid: "k1"}) + "." + encode({iss: "https://accounts.google.com", aud: "https://fairways.tech/api/corporate-sign-in",
    sub: "101563679955453789690", iat: now, exp: now + 3600, ...change});
  return "Bearer " + body + "." + crypto.sign("RSA-SHA256", Buffer.from(body), pair.privateKey).toString("base64url");
}
const notice = (change = {}) => ({outcome: "SIGNED_IN", client: "MOBILE_APP", platform: "ANDROID", deviceType: "PHONE",
  account: "s***@fairways.tech", at: Date.UTC(2026, 11, 20, 22, 30), ip: "94.208.108.238", ...change});

async function send(t, headers, body = notice()) {
  const env = {VERCEL: "1", MAXMIND_ACCOUNT_ID: "fake", MAXMIND_LICENSE_KEY: "fake", SLACK_WEBHOOK_URL_DEV: "https://hooks.slack.com/services/T/B/fixture"};
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {for (const key in env) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];});
  const calls = [], original = globalThis.fetch, realNow = Date.now;
  Date.now = () => Date.UTC(2026, 11, 20, 22, 31);
  globalThis.fetch = async (url, options) => {
    url = String(url);
    calls.push({url, body: options?.body});
    if (url.includes("oauth2/v3/certs")) return Response.json({keys: [jwk]});
    if (url.startsWith("https://geolite.info/")) return Response.json({traits: {ip_address: decodeURIComponent(url.split("/").at(-1))},
      city: {names: {en: "The Hague"}}, country: {names: {en: "Netherlands"}}, location: {latitude: 52.08, longitude: 4.31, accuracy_radius: 10}});
    return new Response("ok");
  };
  try {
    const response = await load("lib/corporateSignIn").receiveSignIn(new Request("https://fairways.tech/api/corporate-sign-in", {
      method: "POST", headers: {"content-type": "application/json", ...headers}, body: typeof body === "string" ? body : JSON.stringify(body)}));
    return {status: response.status, slack: calls.find(call => call.url.includes("hooks.slack.com"))?.body ?? ""};
  } finally {globalThis.fetch = original; Date.now = realNow;}
}

test("a sign-in reported by the identity server reaches Slack with place and time", async t => {
  const {status, slack} = await send(t, {authorization: token()});
  assert.equal(status, 204);
  for (const part of ["✅ Signed in", "📱 App - Android", "20 December 2026 at 22:30 UTC", "Account: s***@fairways.tech",
    "Estimated location: The Hague, Netherlands (within about 10 km)", "IPv4: 94.208.108.238", "sign-in-activity"]) assert.ok(slack.includes(part), part);
  assert.doesNotMatch(slack, /[\u2013\u2014]/);
});
test("a failed dashboard attempt without an address says where to find it", async t => {
  const {slack} = await send(t, {authorization: token()}, notice({outcome: "WRONG_DETAILS", client: "WEB_BROWSER", platform: "MACOS", deviceType: "DESKTOP", ip: null}));
  assert.match(slack, /wrong email or password/);
  assert.match(slack, /Dashboard - macOS/);
  assert.match(slack, /appear in Sign-in activity after about 10 minutes/);
  assert.doesNotMatch(slack, /geolite/);
});
test("other identities, browsers and malformed notices are refused before Slack", async t => {
  for (const authorization of [token({sub: "100946841038554723102"}), token({aud: "https://fairways.tech/api/corporate-visit"}), ""]) {
    const result = await send(t, {authorization, origin: "https://dev.fairways.tech"});
    assert.equal(result.status, 403);
    assert.equal(result.slack, "");
  }
  for (const body of [notice({account: "no address"}), notice({account: "<a@b.c>"}), notice({outcome: "OTHER"}), notice({ip: "evil"}), notice({at: 0}),
    {...notice(), extra: 1}, notice({platform: "<script>"}), notice({browser: "<b>Chrome</b> 1"}), notice({browser: 154}), notice({model: "<i>x</i>"}), notice({osVersion: "14 beta"}), "not json"]) {
    const result = await send(t, {authorization: token()}, body);
    assert.equal(result.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(result.slack, "");
  }
});

test("the browser named by the identity server is shown, and older notices without it still arrive", async t => {
  const named = await send(t, {authorization: token()}, notice({client: "WEB_BROWSER", platform: "ANDROID", browser: "Samsung Internet 30"}));
  assert.equal(named.status, 204);
  assert.match(named.slack, /Browser: Samsung Internet 30/);
  const none = await send(t, {authorization: token()}, notice({browser: null}));
  assert.equal(none.status, 204);
  assert.doesNotMatch(none.slack, /Browser:/);
  assert.match((await send(t, {authorization: token()}, notice({ip: "2a02:a420:1::7"}))).slack, /IPv6: 2a02:a420:1::7/);
});

test("the full typed address, phone model and Android version are shown", async t => {
  const full = await send(t, {authorization: token()}, notice({client: "WEB_BROWSER", platform: "ANDROID", account: "angel.example@gmail.com",
    browser: "Chrome 154", model: "SM-A155F", osVersion: "14.0.0"}));
  assert.equal(full.status, 204);
  assert.match(full.slack, /Account: angel\.example@gmail\.com/);
  assert.match(full.slack, /Phone model: SM-A155F\\nSystem: Android 14\\nBrowser: Chrome 154/);
  const masked = await send(t, {authorization: token()}, notice({model: null, osVersion: null}));
  assert.equal(masked.status, 204);
  assert.match(masked.slack, /Account: s\*\*\*@fairways\.tech/);
  assert.doesNotMatch(masked.slack, /Phone model|System:/);
  assert.equal((await send(t, {authorization: token()}, notice({account: "a`b." + "x".repeat(70) + "@example.test"}))).status, 204);
});

test("an IPv6 address gives the location and the checked dotted address is shown beside it", async t => {
  const both = await send(t, {authorization: token()}, notice({client: "WEB_BROWSER", platform: "IOS", ip: "2001:1c00:a7a1:7c00::5", ipv4: "94.208.108.238"}));
  assert.equal(both.status, 204);
  assert.match(both.slack, /IPv6: 2001:1c00:a7a1:7c00::5 \(used for the location\)\\nIPv4: 94\.208\.108\.238/);
  assert.match(both.slack, /Estimated location: The Hague/);
  const lookups = [];
  // The comparison address must be dotted and accompany an IPv6 location only.
  for (const change of [{ipv4: "2001:db8::1", ip: "2001:db8::2"}, {ipv4: "94.208.108.238"}, {ipv4: "not an ip", ip: "2001:db8::2"}]) {
    const result = await send(t, {authorization: token()}, notice(change));
    lookups.push(result.status);
  }
  assert.deepEqual(lookups, [400, 400, 400]);
  assert.equal((await send(t, {authorization: token()}, notice({ip: "2001:db8::2", ipv4: null}))).status, 204);
});
