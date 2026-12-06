export const DEFAULT_GITHUB_REPO = "https://github.com/JohnSmith-dink/MaaAutomatesDailies";
const MANIFEST_KEY = "public/manifest.json";

let cachedManifest = null;
let cachedAt = 0;

export function resetManifestCache() {
  cachedManifest = null;
  cachedAt = 0;
}

export function fallbackReleaseInfo(env) {
  const version = (env && env.DEFAULT_VERSION) || "0.17.0";
  const repo = (env && env.GITHUB_REPO) || DEFAULT_GITHUB_REPO;
  return {
    fromManifest: false,
    version,
    installerUrl: `${repo}/releases/latest/download/MaaAutomatesDailies-windows-x64.exe`,
    installerSize: null,
    installerSha256: "",
    portableUrl: `${repo}/releases/latest`,
    portableSize: null,
    portableSha256: "",
    generatedAt: "",
    repo,
  };
}

export async function readManifestRaw(env, { bypassCache = false } = {}) {
  if (!env || !env.MAD_BUCKET) {
    return null;
  }
  const now = Date.now();
  if (!bypassCache && cachedManifest && now - cachedAt < 60_000) {
    return cachedManifest;
  }
  const obj = await env.MAD_BUCKET.get(MANIFEST_KEY);
  if (!obj) {
    cachedManifest = null;
    cachedAt = 0;
    return null;
  }
  const text = await obj.text();
  try {
    const parsed = JSON.parse(text);
    const entry = { text, parsed, etag: obj.httpEtag || "" };
    cachedManifest = entry;
    cachedAt = now;
    return entry;
  } catch {
    return null;
  }
}

export async function getReleaseInfo(env, options) {
  const fallback = fallbackReleaseInfo(env);
  const raw = await readManifestRaw(env, options);
  if (!raw || !raw.parsed || !raw.parsed.payload || !raw.parsed.payload.launcher) {
    return fallback;
  }
  const payload = raw.parsed.payload;
  const launcher = payload.launcher;
  return {
    fromManifest: true,
    version: String(launcher.version || fallback.version),
    installerUrl: String(launcher.installer_url || fallback.installerUrl),
    installerSize: typeof launcher.installer_size === "number" ? launcher.installer_size : null,
    installerSha256: String(launcher.installer_sha256 || ""),
    portableUrl: String(launcher.portable_url || fallback.portableUrl),
    portableSize: typeof launcher.portable_size === "number" ? launcher.portable_size : null,
    portableSha256: String(launcher.portable_sha256 || ""),
    generatedAt: String(payload.generated_at || ""),
    repo: fallback.repo,
  };
}

export function formatSizeMB(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "约 12 MB";
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
