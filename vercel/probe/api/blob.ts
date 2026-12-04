import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { del, head, issueSignedToken, presignUrl } from "@vercel/blob";
import { isAuthorized } from "../shared/protocol.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/**
 * M12 probe: mints short-lived presigned PUT and GET URLs against a private Vercel Blob
 * store, inspects metadata with `head`, and cleans up with `del`.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthorized(req.headers.authorization, req.url)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  const parsed = new URL(req.url ?? "/api/blob", "http://localhost");
  const op = parsed.searchParams.get("op");

  try {
    if (op === "presign-put") {
      const pathname = `phase0-probe/${randomUUID()}.bin`;
      const validUntil = Date.now() + 5 * 60 * 1_000;
      const maxBytes = Number(parsed.searchParams.get("maxBytes") ?? 20 * 1024 * 1024);
      const token = await issueSignedToken({
        pathname,
        operations: ["put"],
        validUntil,
        maximumSizeInBytes: maxBytes,
      });
      const signed = await presignUrl(token, {
        operation: "put",
        pathname,
        access: "private",
        validUntil,
        addRandomSuffix: false,
        allowOverwrite: false,
        maximumSizeInBytes: maxBytes,
      });
      return sendJson(res, 200, { ok: true, pathname, presignedUrl: signed.presignedUrl, validUntil });
    }

    if (op === "presign-get") {
      const pathname = parsed.searchParams.get("pathname");
      if (!pathname || !pathname.startsWith("phase0-probe/")) {
        return sendJson(res, 400, { error: "Invalid pathname" });
      }
      const validUntil = Date.now() + 5 * 60 * 1_000;
      const token = await issueSignedToken({
        pathname,
        operations: ["get", "head"],
        validUntil,
      });
      const signedGet = await presignUrl(token, {
        operation: "get",
        pathname,
        access: "private",
        validUntil,
      });
      const signedHead = await presignUrl(token, {
        operation: "head",
        pathname,
        access: "private",
        validUntil,
      });
      return sendJson(res, 200, {
        ok: true,
        pathname,
        getUrl: signedGet.presignedUrl,
        headUrl: signedHead.presignedUrl,
        validUntil,
      });
    }

    if (op === "head") {
      const urlOrPath = parsed.searchParams.get("url");
      if (!urlOrPath) return sendJson(res, 400, { error: "Missing url" });
      const info = await head(urlOrPath);
      return sendJson(res, 200, {
        ok: true,
        size: info.size,
        contentType: info.contentType,
        pathname: info.pathname,
        etag: info.etag,
        uploadedAt: info.uploadedAt,
      });
    }

    if (op === "delete") {
      const urlOrPath = parsed.searchParams.get("url");
      if (!urlOrPath) return sendJson(res, 400, { error: "Missing url" });
      await del(urlOrPath);
      return sendJson(res, 200, { ok: true, deleted: true });
    }

    return sendJson(res, 400, { error: "Use op=presign-put | presign-get | head | delete" });
  } catch (error) {
    return sendJson(res, 500, { error: error instanceof Error ? error.message : "Blob probe failed" });
  }
}
