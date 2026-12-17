import sharp from "sharp";

const MAX_BYTES = 8 * 1024 * 1024;
export const SHARE_IMAGE_WIDTH = 1200;
export const SHARE_IMAGE_HEIGHT = 630;

export async function renderShareThumbnail(source: string): Promise<Buffer> {
  // The caller supplies only validated, published images from the configured CDN.
  const response = await fetch(source, {
    redirect: "error",
    signal: AbortSignal.timeout(6000)
  });
  const body = response.body;
  if (!response.ok || !body || Number(response.headers.get("content-length")) > MAX_BYTES) {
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
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        throw new Error("Share thumbnail exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return sharp(Buffer.concat(chunks), { limitInputPixels: 32_000_000, failOn: "truncated" })
    .rotate()
    .resize(SHARE_IMAGE_WIDTH, SHARE_IMAGE_HEIGHT, {
      fit: "contain",
      background: "#132923"
    })
    .flatten({ background: "#132923" })
    .jpeg({ quality: 82, progressive: false })
    .toBuffer();
}
