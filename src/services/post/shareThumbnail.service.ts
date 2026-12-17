/// <reference lib="es2022.intl" />
import sharp from "sharp";
import { createHash } from "node:crypto";
import { getRedis, redisKey } from "../../config/redis";
import { POST_VIDEO_MAX_BYTES } from "../../constants/postMedia.constants";
import { extractVideoFrameJpeg } from "../../utils/videoProcessor";
import { getR2ObjectBuffer, putR2ObjectBuffer } from "../../utils/r2Client";

const MAX_BYTES = 8 * 1024 * 1024;
export const SHARE_IMAGE_WIDTH = 1200;
export const SHARE_IMAGE_HEIGHT = 630;
export const SHARE_BRAND_IMAGE = "/assets/images/app/app-logo.png";
const BRAND_ORIGIN = "https://konguvettuvagounder.com";
const CACHE_SECONDS = 3600;
const CACHE_ENTRIES = 64;
const MAX_CONCURRENT_RENDERS = 8;
const cache = new Map<string, { image: Buffer; expiresAt: number }>();
const pending = new Map<string, Promise<Buffer>>();
let frameExtractions = 0;

export type SharePreviewMedia =
  | { kind: "image"; source: string }
  | { kind: "video"; source: string; extractFrame?: boolean }
  | { kind: "text"; excerpt: string };

export function shareImageVersion(media: SharePreviewMedia): string {
  return createHash("sha256").update("social-jpeg-1:").update(JSON.stringify(media)).digest("hex").slice(0, 20);
}

export function previewExcerpt(text: string, limit: number): string {
  const normalized = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(normalized);
  let result = "";
  let count = 0;
  for (const { segment } of segments) {
    if (count++ === limit) return result.trimEnd() + "…";
    result += segment;
  }
  return result;
}

export function escapePreviewText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function fetchMedia(source: string, maxBytes = MAX_BYTES, timeout = 6000): Promise<Buffer> {
  const response = await fetch(source, {
    redirect: "error",
    signal: AbortSignal.timeout(timeout)
  });
  const body = response.body;
  if (!response.ok || !body || Number(response.headers.get("content-length")) > maxBytes) {
    await body?.cancel();
    throw new Error("Share thumbnail unavailable");
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error("Share thumbnail exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

const playIcon = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">
  <circle cx="48" cy="48" r="43" fill="#132923" fill-opacity=".78" stroke="white" stroke-opacity=".8" stroke-width="2"/>
  <path fill="white" d="M39 29l30 19-30 19z"/>
</svg>`);

async function extractSocialFrame(source: string): Promise<Buffer> {
  if (frameExtractions >= 2) throw new Error("Video preview renderer is busy");
  frameExtractions += 1;
  try {
    return await extractVideoFrameJpeg(await fetchMedia(source, POST_VIDEO_MAX_BYTES, 12_000), 0, "social-preview");
  } finally {
    frameExtractions -= 1;
  }
}

async function createImage(media: SharePreviewMedia): Promise<Buffer> {
  const background = "#132923";
  if (media.kind === "text") {
    const logo = await sharp(await fetchMedia(BRAND_ORIGIN + SHARE_BRAND_IMAGE))
      .resize(88, 88, { fit: "contain", background: "#00000000" }).png().toBuffer();
    return sharp({ create: { width: SHARE_IMAGE_WIDTH, height: SHARE_IMAGE_HEIGHT, channels: 3, background } })
      .composite([
        { input: logo, top: 74, left: 100 },
        { input: { text: {
          text: `<span foreground="#ffffff">${escapePreviewText(previewExcerpt(media.excerpt, 140))}</span>`,
          font: "sans 42", width: 1000, height: 330, rgba: true
        } }, top: 210, left: 100 }
      ])
      .jpeg({ quality: 82 }).toBuffer();
  }
  const frame = media.kind === "video" && media.extractFrame
    ? await extractSocialFrame(media.source)
    : await fetchMedia(media.source);
  const canvas = await sharp(frame, { limitInputPixels: 32_000_000, failOn: "truncated" })
    .rotate()
    .resize(SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT, { fit: "contain", background })
    .flatten({ background }).toColourspace("srgb").raw().toBuffer();
  const image = sharp(canvas, { raw: { width: SHARE_IMAGE_WIDTH, height: SHARE_IMAGE_HEIGHT, channels: 3 } });
  if (media.kind === "video") image.composite([{ input: playIcon, gravity: "centre" }]);
  const jpeg = await image.jpeg({ quality: 82 }).toBuffer();
  return jpeg.length <= 300_000 ? jpeg : image.jpeg({ quality: 68 }).toBuffer();
}

type ThumbnailEvent = "memory" | "redis" | "r2" | "miss" | "in-flight" | "redis-read" | "r2-read";

async function getOrCreateImage(version: string, media: SharePreviewMedia, observe?: (event: ThumbnailEvent) => void): Promise<Buffer> {
  const redis = getRedis();
  const key = redisKey(["social-image", version]);
  const r2Key = process.env.POST_LINK_PRIVATE_R2_CACHE === "true"
    ? `digital-house/private/social-previews/${version}.jpg`
    : null;
  const shared = redis?.status === "ready" ? await redis.getBuffer(key).catch(() => {
    observe?.("redis-read");
    return null;
  }) : null;
  const stored = shared ?? (r2Key ? await getR2ObjectBuffer(r2Key, 600_000).catch((cause: unknown) => {
    if ((cause as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 404) {
      observe?.("r2-read");
    }
    return null;
  }) : null);
  observe?.(shared ? "redis" : stored ? "r2" : "miss");
  const image = stored ?? await createImage(media);
  if (!shared && redis?.status === "ready") {
    void redis.set(key, image, "EX", CACHE_SECONDS).catch(() => {});
  }
  if (!stored && r2Key) {
    void putR2ObjectBuffer(r2Key, image, "image/jpeg", { cacheControl: "private, no-store" }).catch(() => {});
  }
  if (cache.size >= CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(version, { image, expiresAt: Date.now() + CACHE_SECONDS * 1000 });
  return image;
}

export async function renderShareThumbnail(media: SharePreviewMedia, observe?: (event: ThumbnailEvent) => void): Promise<Buffer> {
  const version = shareImageVersion(media);
  const stored = cache.get(version);
  if (stored && stored.expiresAt > Date.now()) {
    observe?.("memory");
    return stored.image;
  }
  cache.delete(version);
  const running = pending.get(version);
  if (running) {
    observe?.("in-flight");
    return running;
  }
  if (pending.size >= MAX_CONCURRENT_RENDERS) throw new Error("Preview renderer is busy");
  const work = getOrCreateImage(version, media, observe).finally(() => pending.delete(version));
  pending.set(version, work);
  return work;
}

export function warmShareThumbnail(media: SharePreviewMedia): void {
  void renderShareThumbnail(media).catch(() => {});
}
