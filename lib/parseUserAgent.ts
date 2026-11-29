export type ParsedUserAgent = {
  browser: string;
  device: string;
  os: string;
  model: string;
  isBot: boolean;
};

/**
 * Best-effort browser detection from the User-Agent string.
 * Reliable for DuckDuckGo, Chrome/Firefox/Edge (incl. iOS variants), and Safari.
 */
export function parseUserAgent(ua: string | null, modelHint?: string | null): ParsedUserAgent {
  const raw = ua || "";
  const lower = raw.toLowerCase();

  const browser = detectBrowser(lower);
  const device = lower.includes("ipad")
    ? "iPad"
    : lower.includes("iphone")
      ? "iPhone"
      : lower.includes("android")
        ? "Android device"
        : /macintosh|windows nt|linux/.test(lower)
          ? "Desktop/Laptop"
          : "Unknown";
  const os = /ipad|iphone/.test(lower)
    ? "iOS"
    : lower.includes("android")
      ? "Android"
      : /mac os x|macintosh/.test(lower)
        ? "macOS"
        : lower.includes("windows nt")
          ? "Windows"
          : lower.includes("linux")
            ? "Linux"
            : "Other";
  const isBot = /bot|crawler|spider|slurp|headless|lighthouse|vercel-screenshot/i.test(raw);

  return { browser, device, os, isBot, model: readDeviceModel(raw, modelHint) };
}

function readDeviceModel(ua: string, hint?: string | null) {
  const reported = typeof hint === "string" ? /^"([^"\\]{1,80})"$/.exec(hint)?.[1] : undefined;
  const android = /\bAndroid [\d.]+;\s*(?:[a-z]{2}(?:[-_][a-z]{2})?;\s*)?([^;)]+?)\s+Build\/[^\s;)]+(?=[\s;)])/i.exec(ua)?.[1];
  return cleanModel(reported) || cleanModel(android);
}

function cleanModel(value?: string) {
  const model = value?.trim();
  if (!model || !/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{1,79}$/.test(model)) return "";
  if (/^(?:android(?: device)?|iphone|ipad|linux|mobile|tablet|unknown|generic|[a-z]{2}(?:[-_][a-z]{2})?)$/i.test(model)) return "";
  if (/^(?:aarch64|amd64|arm64(?:-v8a)?|armeabi(?:-v7a)?|armv[5-8]l?|i[3-6]86|x64|x86(?:[_-]64)?)$/i.test(model)) return "";
  return model;
}

function detectBrowser(lower: string): string {
  if (/duckduckgo\/|(?:^|\s)ddg\//.test(lower)) return "DuckDuckGo";
  if (lower.includes("crios/")) return "Chrome";
  if (lower.includes("fxios/")) return "Firefox";
  if (lower.includes("edgios/")) return "Edge";
  if (lower.includes("edg/")) return "Edge";
  if (lower.includes("chrome/")) return "Chrome";
  if (lower.includes("firefox/")) return "Firefox";
  if (lower.includes("safari/")) return "Safari";
  return "Other";
}
