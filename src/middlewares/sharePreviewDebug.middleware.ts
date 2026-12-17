import { randomUUID } from "node:crypto";
import type { RequestHandler, Response } from "express";

type PreviewTrace = {
  visibility?: "public" | "restricted" | "unavailable";
  previewEnabled?: boolean;
  thumbnailAvailable?: boolean;
  cache?: "memory" | "redis" | "r2" | "miss" | "in-flight";
  failures?: string[];
};

export function updateSharePreviewTrace(res: Response, fields: PreviewTrace): void {
  if (res.locals.sharePreviewTrace) Object.assign(res.locals.sharePreviewTrace, fields);
}

export function noteSharePreviewFailure(
  res: Response,
  stage: "database" | "renderer" | "redis-read" | "r2-read",
  cause?: unknown
): void {
  const trace = res.locals.sharePreviewTrace as PreviewTrace | undefined;
  if (!trace) return;
  const error = cause as { message?: string; code?: string; parent?: { message?: string; code?: string } } | undefined;
  const code = error?.parent?.code ?? error?.code;
  const message = error?.parent?.message ?? error?.message;
  const reason = code === "PROTOCOL_CONNECTION_LOST" || /connection is in closed state/i.test(message ?? "")
    ? "connection-closed" : code === "ETIMEDOUT" || error?.constructor?.name === "SequelizeConnectionAcquireTimeoutError"
      ? "timeout" : undefined;
  (trace.failures ??= []).push(reason ? `${stage}:${reason}` : stage);
}

function safeHeader(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" ? value.match(pattern)?.[0] : undefined;
}

export const sharePreviewDebug: RequestHandler = (req, res, next) => {
  if (process.env.SHARE_PREVIEW_DEBUG !== "true" || !["GET", "HEAD"].includes(req.method)) return next();
  const match = req.path.match(/^\/post-links\/preview\/([A-Za-z0-9_-]{16})(\/thumbnail\.jpg)?\/?$/i);
  if (!match) return next();

  const start = performance.now();
  const timestamp = new Date().toISOString();
  const trace: PreviewTrace = {};
  res.locals.sharePreviewTrace = trace;
  const rayId = safeHeader(req.get("cf-ray"), /^[a-f0-9]{16,32}(?:-[A-Z]{3})?$/i);
  const requestId = safeHeader(res.getHeader("x-request-id"), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
    ?? randomUUID();
  res.setHeader("X-Request-Id", requestId);
  const agent = safeHeader(req.get("user-agent"),
    /\b(?:WhatsApp|facebookexternalhit|Facebot|meta-externalfetcher|TelegramBot|Twitterbot|Chrome|Safari|Firefox|curl)(?:\/[\d.]{1,24})?(?: [AIN](?=\s|$))?/i) ?? "other";
  // Reconstruct the public path and keep only recognized, non-sensitive preview parameters.
  const query = new URLSearchParams();
  for (const [name, pattern] of [["preview", /^(?:1|2)$/], ["v", /^[a-f0-9]{20}$/]] as const) {
    const value = safeHeader(req.query[name], pattern);
    if (value) query.set(name, value);
  }
  const path = `/p/${match[1]}${match[2] ?? ""}`;
  const queryString = query.toString();
  const log = () => {
    const location = res.getHeader("location");
    const redirect = typeof location === "string"
      ? location.match(/^(?:https:\/\/konguvettuvagounder\.com)?(\/p\/[A-Za-z0-9_-]{16}(?:\/thumbnail\.jpg)?)(?:[?#]|$)/)?.[1] ?? "redacted"
      : undefined;
    console.info("[share-preview]", JSON.stringify({
      timestamp, requestId, rayId, method: req.method, path,
      url: queryString ? `${path}?${queryString}` : path,
      userAgent: agent, status: res.headersSent ? res.statusCode : null,
      contentType: res.getHeader("content-type") ?? null,
      contentLength: res.getHeader("content-length") ?? null,
      durationMs: Math.round(performance.now() - start),
      completed: res.writableFinished, redirect, cache: "not-applicable", ...trace
    }));
  };
  res.once("close", log);
  next();
};
