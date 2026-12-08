const MAX_DIAG_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_PER_HOUR = 3;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  const maxLen = Math.max(ba.length, bb.length, 1);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ba[i % ba.length] || 0) ^ (bb[i % bb.length] || 0);
  }
  return diff === 0 && ba.length > 0;
}

export function isAuthorizedAdmin(request, env) {
  const secret = env && typeof env.ADMIN_TOKEN === "string" ? env.ADMIN_TOKEN.trim() : "";
  if (!secret) return false;
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7).trim();
  return constantTimeEqual(token, secret);
}

export async function hashClientIp(ip, dayStr, env) {
  const salt = (env && env.RATE_LIMIT_SALT) || (env && env.ADMIN_TOKEN) || "mad-default-salt";
  const data = new TextEncoder().encode(`${dayStr}:${salt}:${ip || "unknown"}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function randomHex8() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hasZipMagic(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

export async function handleFeedbackSubmit(request, env) {
  if (request.method.toUpperCase() !== "POST") {
    return jsonResponse({ error: "仅支持 POST 请求。" }, 405);
  }
  if (!env || !env.MAD_BUCKET) {
    return jsonResponse({ error: "反馈存储服务暂不可用，请稍后再试。" }, 503);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse({ error: "请求格式不正确，请重新提交。" }, 400);
  }

  const rawMessage = form.get("message");
  const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
  if (message.length < 1 || message.length > 1000) {
    return jsonResponse({ error: "请填写问题描述（1 到 1000 字）。" }, 400);
  }

  const rawContact = form.get("contact");
  const contact = typeof rawContact === "string" ? rawContact.trim() : "";
  if (contact.length > 100) {
    return jsonResponse({ error: "联系方式请控制在 100 字以内。" }, 400);
  }

  const rawVersion = form.get("version");
  const clientVersion = typeof rawVersion === "string" ? rawVersion.trim().slice(0, 32) : "";

  const diagEntry = form.get("diag");
  let diagBytes = null;
  if (diagEntry && typeof diagEntry !== "string" && diagEntry.size > 0) {
    if (diagEntry.size > MAX_DIAG_BYTES) {
      return jsonResponse({ error: "诊断包超过 5 MB 上限，请确认上传的是软件导出的诊断包。" }, 400);
    }
    const buf = await diagEntry.arrayBuffer();
    if (buf.byteLength > MAX_DIAG_BYTES) {
      return jsonResponse({ error: "诊断包超过 5 MB 上限，请确认上传的是软件导出的诊断包。" }, 400);
    }
    const bytes = new Uint8Array(buf);
    if (!hasZipMagic(bytes)) {
      return jsonResponse({ error: "附件不是有效的 ZIP 压缩包，请上传软件导出的 .zip 诊断包。" }, 400);
    }
    diagBytes = bytes;
  }

  // Privacy-preserving hourly rate limit (never store plaintext IP)
  const now = new Date();
  const dayStr = now.toISOString().slice(0, 10);
  const hourBucket = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  const ipHash = await hashClientIp(clientIp, dayStr, env);
  const rlKey = `private/ratelimit/${hourBucket}/${ipHash}.json`;

  let count = 0;
  const existingRl = await env.MAD_BUCKET.get(rlKey);
  if (existingRl) {
    try {
      const parsed = JSON.parse(await existingRl.text());
      if (typeof parsed.count === "number") count = parsed.count;
    } catch {
      count = 0;
    }
  }
  if (count >= MAX_PER_HOUR) {
    return jsonResponse({ error: "提交过于频繁，每小时最多提交 3 次反馈，请稍后再试。" }, 429);
  }

  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const folderName = `${stamp}-${randomHex8()}`;
  const id = `${dayStr}/${folderName}`;
  const baseKey = `private/feedback/${id}`;

  const meta = {
    id,
    submitted_at: now.toISOString(),
    message,
    contact,
    client_version: clientVersion,
    has_diag: diagBytes !== null,
    diag_size: diagBytes ? diagBytes.byteLength : 0,
  };

  await env.MAD_BUCKET.put(`${baseKey}/meta.json`, JSON.stringify(meta, null, 2), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  if (diagBytes) {
    await env.MAD_BUCKET.put(`${baseKey}/diag.zip`, diagBytes, {
      httpMetadata: { contentType: "application/zip" },
    });
  }
  await env.MAD_BUCKET.put(rlKey, JSON.stringify({ count: count + 1, updated_at: now.toISOString() }), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  return jsonResponse({ ok: true, id, message: "反馈已收到，感谢提交。" }, 201);
}

export async function handleAdminFeedbackList(request, env) {
  if (!isAuthorizedAdmin(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (!env || !env.MAD_BUCKET) {
    return jsonResponse({ error: "Storage not configured" }, 503);
  }

  const listed = await env.MAD_BUCKET.list({ prefix: "private/feedback/", limit: 500 });
  const metaKeys = (listed.objects || [])
    .map((o) => o.key)
    .filter((k) => k.endsWith("/meta.json"))
    .sort()
    .reverse();

  const items = [];
  for (const key of metaKeys.slice(0, 100)) {
    const obj = await env.MAD_BUCKET.get(key);
    if (!obj) continue;
    try {
      items.push(JSON.parse(await obj.text()));
    } catch {
      // Skip malformed entry
    }
  }
  return jsonResponse({ count: items.length, items });
}

export async function handleAdminFeedbackDiag(request, env, rawId) {
  if (!isAuthorizedAdmin(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (!env || !env.MAD_BUCKET) {
    return jsonResponse({ error: "Storage not configured" }, 503);
  }
  // Expected format: YYYY-MM-DD/YYYYMMDDTHHMMSSZ-xxxxxxxx
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/.test(rawId)) {
    return jsonResponse({ error: "Invalid feedback id" }, 400);
  }
  const key = `private/feedback/${rawId}/diag.zip`;
  const obj = await env.MAD_BUCKET.get(key);
  if (!obj) {
    return jsonResponse({ error: "Diagnostic archive not found" }, 404);
  }
  const safeName = rawId.replace("/", "-") + "-diag.zip";
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(obj.size),
      "Content-Disposition": `attachment; filename="${safeName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
