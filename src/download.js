const MIME_BY_EXT = {
  ".exe": "application/vnd.microsoft.portable-executable",
  ".zip": "application/zip",
  ".json": "application/json; charset=utf-8",
  ".sha256": "text/plain; charset=utf-8",
};

export function sanitizeDlPath(rawPathname) {
  if (!rawPathname || !rawPathname.startsWith("/dl/")) {
    return null;
  }
  const tail = rawPathname.slice(4);
  if (!tail || tail.includes("\\") || tail.includes("\0")) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(tail);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/")) {
    return null;
  }
  // Reject control characters
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("..")) {
      return null;
    }
  }
  // Explicitly guarantee the key always stays strictly inside public/dl/
  return `public/dl/${segments.join("/")}`;
}

function guessContentType(key, httpMetadata) {
  if (httpMetadata && httpMetadata.contentType) {
    return httpMetadata.contentType;
  }
  const lower = key.toLowerCase();
  for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
    if (lower.endsWith(ext)) return mime;
  }
  return "application/octet-stream";
}

function parseSingleRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=")) {
    return { valid: false };
  }
  const spec = rangeHeader.slice(6).trim();
  // Reject multi-range requests cleanly
  if (!spec || spec.includes(",")) {
    return { valid: false };
  }
  const dash = spec.indexOf("-");
  if (dash < 0) return { valid: false };
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  let start;
  let end;
  if (startStr === "") {
    // Suffix range: bytes=-N
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return { valid: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? totalSize - 1 : Number(endStr);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return { valid: false };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { valid: true, start, end, length: end - start + 1 };
}

export async function handleDownload(request, env, url) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const key = sanitizeDlPath(url.pathname);
  if (!key) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!env || !env.MAD_BUCKET) {
    return new Response("Storage Not Configured", { status: 503 });
  }

  const filename = key.split("/").pop();
  const baseHeaders = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `attachment; filename="${filename}"`,
  };

  if (method === "HEAD") {
    const head = await env.MAD_BUCKET.head(key);
    if (!head) return new Response("Not Found", { status: 404 });
    const headers = new Headers(baseHeaders);
    headers.set("Content-Type", guessContentType(key, head.httpMetadata));
    headers.set("Content-Length", String(head.size));
    if (head.httpEtag) headers.set("ETag", head.httpEtag);
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    const head = await env.MAD_BUCKET.head(key);
    if (!head) return new Response("Not Found", { status: 404 });
    const parsed = parseSingleRange(rangeHeader, head.size);
    if (!parsed.valid) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${head.size}` },
      });
    }
    const partial = await env.MAD_BUCKET.get(key, {
      range: { offset: parsed.start, length: parsed.length },
    });
    if (!partial) return new Response("Not Found", { status: 404 });
    const headers = new Headers(baseHeaders);
    headers.set("Content-Type", guessContentType(key, partial.httpMetadata));
    headers.set("Content-Length", String(parsed.length));
    headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${head.size}`);
    if (partial.httpEtag) headers.set("ETag", partial.httpEtag);
    return new Response(partial.body, { status: 206, headers });
  }

  const obj = await env.MAD_BUCKET.get(key);
  if (!obj) return new Response("Not Found", { status: 404 });
  const headers = new Headers(baseHeaders);
  headers.set("Content-Type", guessContentType(key, obj.httpMetadata));
  headers.set("Content-Length", String(obj.size));
  if (obj.httpEtag) headers.set("ETag", obj.httpEtag);
  return new Response(obj.body, { status: 200, headers });
}
