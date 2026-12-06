#!/usr/bin/env bun
/**
 * Maintainer local tool to list and incrementally download feedback & diag.zip
 * from /api/admin/feedback into .feedback-inbox/.
 *
 * Usage:
 *   MAD_ADMIN_TOKEN=<token> bun run feedback
 *   (optional) MAD_SITE_URL=https://mad.kalts.it
 */

import fs from "node:fs";
import path from "node:path";

const FEEDBACK_ID_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

export function isValidFeedbackId(id) {
  return typeof id === "string" && FEEDBACK_ID_RE.test(id);
}

export function safeFeedbackDirName(id) {
  if (!isValidFeedbackId(id)) {
    throw new Error(`Unsafe feedback id rejected: ${String(id)}`);
  }
  return id.replace("/", "_");
}

export function resolveSafeChildPath(baseDir, childName) {
  if (typeof childName !== "string" || !childName || childName.includes("\0")) {
    throw new Error("Invalid child path");
  }
  const base = path.resolve(baseDir);
  const target = path.resolve(base, childName);
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: ${childName}`);
  }
  return target;
}

export function validateZipEntryPath(entryName) {
  if (typeof entryName !== "string" || !entryName || entryName.includes("\0")) {
    return false;
  }
  if (entryName.startsWith("/") || entryName.startsWith("\\") || /^[a-zA-Z]:/.test(entryName)) {
    return false;
  }
  const segments = entryName.replace(/\\/g, "/").split("/");
  return !segments.some((seg) => seg === "..");
}

export function formatFeedbackSummary(item, index) {
  const time = item.submitted_at || "-";
  const version = item.client_version || "-";
  const osInfo = item.os || item.platform || "-";
  const diag = item.has_diag ? `有 (${item.diag_size || 0} B)` : "无";
  const contact = item.contact || "-";
  const msg = String(item.message || "").replace(/\r?\n/g, " ");
  return [
    `[${index + 1}] ${item.id || "-"}`,
    `    时间: ${time} | 版本: ${version} | 系统: ${osInfo} | 诊断包: ${diag}`,
    `    联系: ${contact}`,
    `    正文: ${msg}`,
  ].join("\n");
}

export async function syncFeedback({
  baseUrl = "https://mad.kalts.it",
  token,
  inboxDir = path.resolve(process.cwd(), ".feedback-inbox"),
  fetchImpl = fetch,
  logger = console,
} = {}) {
  if (!token || !String(token).trim()) {
    throw new Error("Missing MAD_ADMIN_TOKEN");
  }
  const normalizedBase = String(baseUrl).replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${String(token).trim()}` };

  const listRes = await fetchImpl(`${normalizedBase}/api/admin/feedback`, { headers });
  if (!listRes.ok) {
    const body = await listRes.text().catch(() => "");
    throw new Error(`GET /api/admin/feedback failed (${listRes.status}): ${body.slice(0, 200)}`);
  }
  const data = await listRes.json();
  const items = Array.isArray(data && data.items) ? data.items : [];

  fs.mkdirSync(inboxDir, { recursive: true });

  const stats = {
    total: items.length,
    downloadedMeta: 0,
    downloadedDiag: 0,
    skippedExisting: 0,
    skippedInvalid: 0,
  };

  if (items.length === 0) {
    logger.log("当前没有收到任何反馈。");
    return stats;
  }

  logger.log(`共获取到 ${items.length} 条反馈：\n`);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    logger.log(formatFeedbackSummary(item, i));

    let dirName;
    try {
      dirName = safeFeedbackDirName(item && item.id);
    } catch (err) {
      stats.skippedInvalid++;
      logger.warn(`    [跳过] ${err.message}`);
      continue;
    }

    const entryDir = resolveSafeChildPath(inboxDir, dirName);
    const metaPath = resolveSafeChildPath(entryDir, "meta.json");
    const diagPath = resolveSafeChildPath(entryDir, "diag.zip");

    let changed = false;
    if (!fs.existsSync(metaPath)) {
      fs.mkdirSync(entryDir, { recursive: true });
      fs.writeFileSync(metaPath, JSON.stringify(item, null, 2) + "\n", "utf8");
      stats.downloadedMeta++;
      changed = true;
    }

    if (item.has_diag === true && !fs.existsSync(diagPath)) {
      const diagRes = await fetchImpl(`${normalizedBase}/api/admin/feedback/${item.id}/diag.zip`, { headers });
      if (!diagRes.ok) {
        logger.warn(`    [警告] 下载 diag.zip 失败 (${diagRes.status})：${item.id}`);
      } else {
        fs.mkdirSync(entryDir, { recursive: true });
        const buf = new Uint8Array(await diagRes.arrayBuffer());
        fs.writeFileSync(diagPath, buf);
        stats.downloadedDiag++;
        changed = true;
      }
    }

    if (!changed) {
      stats.skippedExisting++;
    }
  }

  logger.log(
    `\n同步完成：总计 ${stats.total} 条，新增 meta ${stats.downloadedMeta} 份，新增 diag.zip ${stats.downloadedDiag} 份，已存在跳过 ${stats.skippedExisting} 条` +
      (stats.skippedInvalid ? `，拦截非法 ID ${stats.skippedInvalid} 条` : "") +
      `。`
  );
  return stats;
}

if (import.meta.main) {
  const token = (process.env.MAD_ADMIN_TOKEN || "").trim();
  if (!token) {
    console.error("错误：未检测到环境变量 MAD_ADMIN_TOKEN。\n");
    console.error("用法示例：");
    console.error('  PowerShell: $env:MAD_ADMIN_TOKEN="你的Token"; bun run feedback');
    console.error('  Bash/Zsh:   MAD_ADMIN_TOKEN="你的Token" bun run feedback');
    console.error("  可选环境变量：MAD_SITE_URL（默认 https://mad.kalts.it）");
    process.exit(1);
  }
  const baseUrl = process.env.MAD_SITE_URL || "https://mad.kalts.it";
  try {
    await syncFeedback({ baseUrl, token });
  } catch (err) {
    console.error(`拉取反馈失败：${err.message}`);
    process.exit(1);
  }
}
