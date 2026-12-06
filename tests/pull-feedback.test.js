import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatFeedbackSummary,
  isValidFeedbackId,
  resolveSafeChildPath,
  safeFeedbackDirName,
  syncFeedback,
  validateZipEntryPath,
} from "../scripts/pull-feedback.mjs";

describe("pull-feedback security & incremental sync", () => {
  test("validates feedback IDs and rejects path traversal", () => {
    const valid = "2026-12-06/20261206T123045Z-a1b2c3d4";
    expect(isValidFeedbackId(valid)).toBe(true);
    expect(safeFeedbackDirName(valid)).toBe("2026-12-06_20261206T123045Z-a1b2c3d4");

    const unsafeIds = [
      "../secret",
      "2026-12-06/../../evil",
      "2026-12-06\\..\\evil",
      "/etc/passwd",
      "2026-12-06/20261206T123045Z-a1b2c3d4\0.txt",
      "2026-12-06/UPPERCASE-12345678",
      "",
      null,
    ];
    for (const bad of unsafeIds) {
      expect(isValidFeedbackId(bad)).toBe(false);
      expect(() => safeFeedbackDirName(bad)).toThrow();
    }
  });

  test("resolveSafeChildPath and validateZipEntryPath block traversal / Zip Slip", () => {
    const base = path.resolve(os.tmpdir(), "mad-safe-base");
    expect(resolveSafeChildPath(base, "sub_entry")).toBe(path.join(base, "sub_entry"));
    expect(() => resolveSafeChildPath(base, "../escape")).toThrow();
    expect(() => resolveSafeChildPath(base, "a/../../escape")).toThrow();

    expect(validateZipEntryPath("logs/2026-12-06.log")).toBe(true);
    expect(validateZipEntryPath("summary.txt")).toBe(true);
    expect(validateZipEntryPath("../evil.txt")).toBe(false);
    expect(validateZipEntryPath("a/../../evil.txt")).toBe(false);
    expect(validateZipEntryPath("/etc/passwd")).toBe(false);
    expect(validateZipEntryPath("\\Windows\\System32\\cmd.exe")).toBe(false);
    expect(validateZipEntryPath("C:\\evil.exe")).toBe(false);
    expect(validateZipEntryPath("ok\0.txt")).toBe(false);
  });

  test("syncFeedback downloads new items incrementally and skips unsafe IDs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mad-fb-test-"));
    try {
      const id1 = "2026-12-06/20261206T120000Z-1111aaaa";
      const id2 = "2026-12-06/20261206T120500Z-2222bbbb";
      const badId = "../../pwned";
      const zipPayload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x11, 0x22]);

      const requests = [];
      const mockFetch = async (url, init) => {
        requests.push({ url, auth: init?.headers?.Authorization });
        if (url === "https://mad.kalts.it/api/admin/feedback") {
          return new Response(
            JSON.stringify({
              count: 3,
              items: [
                {
                  id: id1,
                  submitted_at: "2026-12-06T12:00:00Z",
                  client_version: "0.17.0",
                  os: "Windows 11",
                  has_diag: true,
                  diag_size: zipPayload.byteLength,
                  contact: "a@example.com",
                  message: "包含诊断包的反馈",
                },
                {
                  id: id2,
                  submitted_at: "2026-12-06T12:05:00Z",
                  client_version: "0.17.0",
                  has_diag: false,
                  diag_size: 0,
                  contact: "",
                  message: "纯文本反馈",
                },
                {
                  id: badId,
                  submitted_at: "2026-12-06T12:06:00Z",
                  has_diag: true,
                  message: "恶意路径",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url === `https://mad.kalts.it/api/admin/feedback/${id1}/diag.zip`) {
          return new Response(zipPayload, { status: 200, headers: { "Content-Type": "application/zip" } });
        }
        return new Response("Not Found", { status: 404 });
      };

      const logs = [];
      const silentLogger = {
        log: (m) => logs.push(m),
        warn: (m) => logs.push(m),
      };

      // First run: downloads both valid metas and 1 diag.zip, rejects badId
      const stats1 = await syncFeedback({
        baseUrl: "https://mad.kalts.it/",
        token: "secret-tok",
        inboxDir: tmpDir,
        fetchImpl: mockFetch,
        logger: silentLogger,
      });
      expect(stats1).toEqual({
        total: 3,
        downloadedMeta: 2,
        downloadedDiag: 1,
        skippedExisting: 0,
        skippedInvalid: 1,
      });
      expect(requests.every((r) => r.auth === "Bearer secret-tok")).toBe(true);

      const dir1 = path.join(tmpDir, safeFeedbackDirName(id1));
      const dir2 = path.join(tmpDir, safeFeedbackDirName(id2));
      expect(JSON.parse(fs.readFileSync(path.join(dir1, "meta.json"), "utf8")).message).toBe("包含诊断包的反馈");
      expect(Array.from(fs.readFileSync(path.join(dir1, "diag.zip")))).toEqual(Array.from(zipPayload));
      expect(fs.existsSync(path.join(dir2, "meta.json"))).toBe(true);
      expect(fs.existsSync(path.join(dir2, "diag.zip"))).toBe(false);

      // Summary formatting check
      const summary = formatFeedbackSummary({ id: id1, submitted_at: "2026-12-06T12:00:00Z", client_version: "0.17.0", os: "Windows 11", has_diag: true, diag_size: 6, contact: "a@example.com", message: "测试" }, 0);
      expect(summary).toContain("0.17.0");
      expect(summary).toContain("Windows 11");
      expect(summary).toContain("a@example.com");

      // Second run: incremental — skips existing meta & diag.zip without re-downloading diag.zip
      requests.length = 0;
      const stats2 = await syncFeedback({
        baseUrl: "https://mad.kalts.it",
        token: "secret-tok",
        inboxDir: tmpDir,
        fetchImpl: mockFetch,
        logger: silentLogger,
      });
      expect(stats2).toEqual({
        total: 3,
        downloadedMeta: 0,
        downloadedDiag: 0,
        skippedExisting: 2,
        skippedInvalid: 1,
      });
      expect(requests.length).toBe(1); // Only list call, no diag.zip re-download
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
