import express, { type ErrorRequestHandler } from "express";
import { createHash } from "node:crypto";
import request from "supertest";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { query, findByPk, ensureVisible, blockedUsers } = vi.hoisted(() => ({
  query: vi.fn(),
  findByPk: vi.fn(),
  ensureVisible: vi.fn(),
  blockedUsers: vi.fn()
}));
vi.mock("../../src/config/db", () => ({ sequelize: { query } }));
vi.mock("../../src/models", () => ({ Post: { findByPk } }));
vi.mock("../../src/services/post/access", () => ({ ensureCommunityVisible: ensureVisible }));
vi.mock("../../src/services/MatrimonySafety.service", () => ({ getBlockedUserIds: blockedUsers }));
vi.mock("../../src/utils/r2Client", () => ({ toClientPublicMediaUrl: (url?: string) => url ?? null }));
vi.mock("../../src/middlewares/rateLimit.middleware", () => ({
  routeApiLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next()
}));
vi.mock("../../src/middlewares/auth.middleware", () => ({
  authMiddleware: (req: { user?: { id: number }; headers: Record<string, string> }, res: express.Response, next: () => void) => {
    if (req.headers.authorization !== "Bearer approved") return res.sendStatus(401);
    req.user = { id: 7 };
    next();
  }
}));

vi.mock("../../src/services/post/shareThumbnail.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/services/post/shareThumbnail.service")>(),
  warmShareThumbnail: vi.fn()
}));

import { authMiddleware } from "../../src/middlewares/auth.middleware";
import { asyncHandler } from "../../src/middlewares/asyncHandler";
import { sharePreviewDebug } from "../../src/middlewares/sharePreviewDebug.middleware";
import { createShareLink, postLinkRouter, readShareLinkPreference } from "../../src/routes/postLink.routes";

const code = "A7bn2K_xR9sD6Bzq";
const post = {
  id: 19,
  userId: 3,
  moderationStatus: "ACTIVE",
  safetyDecision: "SAFE",
  visibility: "CONNECTIONS",
  description: "private caption",
  mediaUrl: "https://private.example/media.mp4"
};

const app = express();
app.use(express.json());
app.use("/api", sharePreviewDebug);
app.use("/api/post-links", postLinkRouter);
app.post("/api/posts/:postId/share-link", authMiddleware, asyncHandler(createShareLink));
app.get("/api/posts/:postId/share-link", authMiddleware, asyncHandler(readShareLinkPreference));
const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  res.sendStatus(error.status ?? 500);
};
app.use(handleError);

beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue([{ post_id: post.id, code, revoked_at: null }]);
  findByPk.mockResolvedValue(post);
  ensureVisible.mockResolvedValue(undefined);
  blockedUsers.mockResolvedValue(new Set());
});

describe("post share links", () => {
  it("traces public preview requests only when enabled and omits arbitrary request data", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const path = `/api/post-links/preview/${code}`;
    try {
      vi.stubEnv("SHARE_PREVIEW_DEBUG", "false");
      await request(app).get(path).expect(200);
      expect(log).not.toHaveBeenCalled();
      vi.stubEnv("SHARE_PREVIEW_DEBUG", "true");
      const result = await request(app).get(`${path}?preview=2&token=secret`)
        .set("User-Agent", "WhatsApp/2.26.1.1 N private-user-data")
        .set("CF-Ray", "1234567890abcdef-MAA")
        .set("Cookie", "session=secret")
        .expect(200);
      expect(log).toHaveBeenCalledTimes(1);
      const record = log.mock.calls[0][1];
      expect(JSON.parse(record)).toMatchObject({
        requestId: result.headers["x-request-id"], rayId: "1234567890abcdef-MAA",
        url: `/p/${code}?preview=2`, userAgent: "WhatsApp/2.26.1.1 N",
        status: 200, visibility: "restricted", thumbnailAvailable: false
      });
      expect(record).not.toMatch(/secret|private-user-data|private caption/);
      query.mockRejectedValueOnce(new Error("credential in DB error"));
      await request(app).get(path).expect(500);
      expect(JSON.parse(log.mock.calls[1][1])).toMatchObject({ failures: ["database"], status: 500 });
      expect(log.mock.calls[1][1]).not.toContain("credential");
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("uses an escaped caption for a generic public title", async () => {
    query.mockResolvedValue([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    findByPk.mockResolvedValue({ ...post, visibility: "PUBLIC", title: "Post", description: "தமிழ் & English" });
    const result = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
    expect(result.text).toContain('<meta property="og:title" content="தமிழ் &amp; English">');
  });
  it("serves a generic preview at the short URL without exposing post details", async () => {
    const result = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.text).toContain(`https://konguvettuvagounder.com/p/${code}`);
    expect(result.text).toContain(`digitalhouse://p/${code}`);
    expect(result.text).toContain("/assets/images/app/app-logo.png");
    expect(result.text).toContain("https://play.google.com/store/apps/details?id=com.thisisgowtham.digitalhouse");
    const styles = result.text.match(/<style>([\s\S]+)<\/style>/)?.[1] ?? "";
    expect(styles).toContain(".primary");
    expect(result.headers["content-security-policy"]).toContain(
      `'sha256-${createHash("sha256").update(styles).digest("base64")}'`
    );
    expect(result.text).not.toContain(post.description);
    expect(result.text).not.toContain(post.mediaUrl);
    expect(result.text).not.toContain("/post/19");
  });

  it("keeps the post code in the Android intent and falls back to the Play listing", async () => {
    const playStore = "https://play.google.com/store/apps/details?id=com.thisisgowtham.digitalhouse&pcampaignid=web_share";
    const result = await request(app).get(`/api/post-links/preview/${code}`)
      .set("User-Agent", "Mozilla/5.0 (Linux; Android 15)").expect(200);
    expect(result.text).toContain(
      `intent://p/${code}#Intent;scheme=digitalhouse;package=com.thisisgowtham.digitalhouse;S.browser_fallback_url=${encodeURIComponent(playStore)};end`
    );
    expect(result.text).toContain(playStore.replace("&", "&amp;"));
    expect(result.headers.vary).toContain("User-Agent");
  });

  it("uses the configured iOS listing only for Apple devices", async () => {
    const storeUrl = "https://apps.apple.com/in/app/digital-house/id123456789";
    vi.stubEnv("POST_LINK_IOS_APP_STORE_URL", storeUrl);
    try {
      const result = await request(app).get(`/api/post-links/preview/${code}`)
        .set("User-Agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)").expect(200);
      expect(result.text).toContain(`digitalhouse://p/${code}`);
      expect(result.text).toContain(storeUrl);
      expect(result.text).toContain('openApp.addEventListener("click"');
      const script = result.text.match(/<script>([\s\S]+)<\/script>/)?.[1] ?? "";
      expect(result.headers["content-security-policy"]).toContain(
        `'sha256-${createHash("sha256").update(script).digest("base64")}'`
      );
      const desktop = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
      expect(desktop.text).toContain("https://play.google.com/store/apps/details?id=com.thisisgowtham.digitalhouse");
      expect(desktop.text).not.toContain(storeUrl);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the existing share URL after checking access", async () => {
    const result = await request(app).post("/api/posts/19/share-link")
      .set("Authorization", "Bearer approved").expect(200);
    expect(ensureVisible).toHaveBeenCalledWith(post, 7);
    expect(result.body).toEqual({ ok: true, url: `https://konguvettuvagounder.com/p/${code}` });
  });

  it("defaults the switch to on, honors saved settings, and hides it for restricted posts", async () => {
    const route = "/api/posts/19/share-link";
    const authorPost = {
      ...post, userId: 7, visibility: "PUBLIC", mediaType: "image",
      mediaUrl: `${process.env.R2_CDN_PUBLIC_URL}/image.jpg`
    };
    await request(app).get(route).expect(401);
    await request(app).get(route).set("Authorization", "Bearer approved").expect(404);

    findByPk.mockResolvedValue(authorPost);
    query.mockResolvedValueOnce([]);
    await request(app).get(route).set("Authorization", "Bearer approved")
      .expect(200, { ok: true, eligible: true, enabled: true });
    query.mockResolvedValueOnce([{ external_thumbnail_enabled: 0, revoked_at: null }]);
    await request(app).get(route).set("Authorization", "Bearer approved")
      .expect(200, { ok: true, eligible: true, enabled: false });
    query.mockResolvedValueOnce([{ external_thumbnail_enabled: 1, revoked_at: null }]);
    await request(app).get(route).set("Authorization", "Bearer approved")
      .expect(200, { ok: true, eligible: true, enabled: true });
    findByPk.mockResolvedValue({ ...authorPost, visibility: "CONNECTIONS" });
    await request(app).get(route).set("Authorization", "Bearer approved")
      .expect(200, { ok: true, eligible: false, enabled: false });
  });

  it("creates an eligible link with its thumbnail enabled on the first copy", async () => {
    findByPk.mockResolvedValue({
      ...post, userId: 7, visibility: "PUBLIC", mediaType: "image",
      mediaUrl: `${process.env.R2_CDN_PUBLIC_URL}/image.jpg`
    });
    query.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ code, revoked_at: null, external_thumbnail_enabled: 1 }]);
    await request(app).post("/api/posts/19/share-link").set("Authorization", "Bearer approved")
      .expect(200, { ok: true, url: `https://konguvettuvagounder.com/p/${code}` });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO post_share_links"), {
      replacements: { postId: 19, code: expect.any(String), initialThumbnailEnabled: 1 }
    });

    query.mockResolvedValueOnce([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    const preview = await request(app).get(`/api/post-links/preview/${code}?preview=2`).expect(200);
    expect(preview.text).toContain(`property="og:image" content="https://konguvettuvagounder.com/p/${code}/thumbnail.jpg?v=`);
    expect(preview.text).toContain(`property="og:description" content="${post.description}"`);
  });

  it("lets only the original author enable a supported Community thumbnail", async () => {
    const cdnUrl = process.env.R2_CDN_PUBLIC_URL;
    const imagePost = {
      ...post, visibility: "PUBLIC", mediaType: "image", mediaUrl: `${cdnUrl}/image.jpg`
    };
    findByPk.mockResolvedValueOnce(imagePost);
    await request(app).post("/api/posts/19/share-link").set("Authorization", "Bearer approved")
      .send({ externalThumbnail: true }).expect(403);
    findByPk.mockResolvedValueOnce({ ...imagePost, userId: 7 });
    await request(app).post("/api/posts/19/share-link").set("Authorization", "Bearer approved")
      .send({ externalThumbnail: true })
      .expect(200, { ok: true, url: `https://konguvettuvagounder.com/p/${code}` });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET external_thumbnail_enabled"),
      { replacements: { postId: 19, enabled: 1 } });
    findByPk.mockResolvedValueOnce(imagePost);
    query.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ code, revoked_at: null, external_thumbnail_enabled: 1 }]);
    await request(app).post("/api/posts/19/share-link").set("Authorization", "Bearer approved")
      .expect(200, { ok: true, url: `https://konguvettuvagounder.com/p/${code}` });
    findByPk.mockResolvedValueOnce({ ...imagePost, userId: 7 });
    await request(app).post("/api/posts/19/share-link").set("Authorization", "Bearer approved")
      .send({ externalThumbnail: false }).expect(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET external_thumbnail_enabled"),
      { replacements: { postId: 19, enabled: 0 } });
  });

  it("uses an opted-in video poster and falls back when the audience becomes restricted", async () => {
    const thumbnailUrl = `${process.env.R2_CDN_PUBLIC_URL}/poster.jpg`;
    query.mockResolvedValue([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    findByPk.mockResolvedValueOnce({ ...post, visibility: "PUBLIC", mediaType: "video", thumbnailUrl, title: "தமிழ் & Video", description: 'Video "caption" & <clip>' });
    const preview = await request(app).get(`/api/post-links/preview/${code}?preview=2`).expect(200);
    expect(preview.text).toContain(`property="og:image" content="https://konguvettuvagounder.com/p/${code}/thumbnail.jpg?v=`);
    expect(preview.text).toContain(`property="og:url" content="https://konguvettuvagounder.com/p/${code}"`);
    expect(preview.text).toContain('<title>தமிழ் &amp; Video</title>');
    expect(preview.text).toContain('name="twitter:card" content="summary_large_image"');
    expect(preview.text).toContain('property="og:image:alt" content="Video preview for தமிழ் &amp; Video"');
    expect(preview.text).toContain('property="og:description" content="Video &quot;caption&quot; &amp; &lt;clip&gt;"');
    expect(preview.text).not.toContain(post.mediaUrl);
    findByPk.mockResolvedValueOnce({ ...post, mediaType: "video", thumbnailUrl });
    const restricted = await request(app).get(`/api/post-links/preview/${code}?preview=2`).expect(200);
    expect(restricted.text).not.toContain(thumbnailUrl);
    expect(restricted.text).not.toContain(post.description);
    expect(restricted.text).toContain("/assets/images/og-image.jpg");
  });

  it("serves an opted-in WebP poster as a JPEG and denies the image after opt-out", async () => {
    const thumbnailUrl = `${process.env.R2_CDN_PUBLIC_URL}/poster.webp`;
    const image = await sharp({
      create: { width: 120, height: 120, channels: 3, background: "#175540" }
    }).webp().toBuffer();
    query.mockResolvedValueOnce([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    findByPk.mockResolvedValueOnce({ ...post, visibility: "PUBLIC", mediaType: "video", thumbnailUrl });
    const fetchImage = vi.fn().mockResolvedValue(new Response(new Uint8Array(image)));
    vi.stubGlobal("fetch", fetchImage);
    try {
      const result = await request(app).get(`/api/post-links/preview/${code}/thumbnail.jpg`)
        .expect("Content-Type", /image\/jpeg/).expect(200);
      expect(fetchImage).toHaveBeenCalledWith(thumbnailUrl, expect.objectContaining({ redirect: "error" }));
      expect(await sharp(result.body).metadata()).toMatchObject({ format: "jpeg", width: 1200, height: 630, isProgressive: false });
      await request(app).get(`/api/post-links/preview/${code}/thumbnail.jpg`).expect(404);
      expect(fetchImage).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the first eligible attachment and caches its social image without bypassing visibility", async () => {
    const cdn = process.env.R2_CDN_PUBLIC_URL;
    const mixed = {
      ...post, visibility: "PUBLIC", title: "Mixed media",
      mediaAttachments: [
        { mediaType: "image", url: "https://untrusted.example/photo.jpg" },
        { mediaType: "video", thumbnailUrl: `${cdn}/mixed-poster.webp` },
        { mediaType: "image", url: `${cdn}/second-image.jpg` }
      ]
    };
    query.mockResolvedValue([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    findByPk.mockResolvedValue(mixed);
    const pixels = await sharp({ create: { width: 120, height: 120, channels: 3, background: "#175540" } })
      .webp().toBuffer();
    const fetchMedia = vi.fn().mockResolvedValue(new Response(new Uint8Array(pixels)));
    vi.stubGlobal("fetch", fetchMedia);
    try {
      const route = `/api/post-links/preview/${code}/thumbnail.jpg`;
      const [first, second] = await Promise.all([request(app).get(route).expect(200), request(app).get(route).expect(200)]);
      expect(first.body).toEqual(second.body);
      expect(fetchMedia).toHaveBeenCalledExactlyOnceWith(`${cdn}/mixed-poster.webp`, expect.any(Object));
      const center = await sharp(first.body).extract({ left: 598, top: 314, width: 1, height: 1 }).raw().toBuffer();
      expect(center[0]).toBeGreaterThan(220);
      findByPk.mockResolvedValue({ ...mixed, visibility: "CONNECTIONS" });
      await request(app).get(route).expect(404);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders a text-only branded JPEG and escapes the metadata", async () => {
    query.mockResolvedValue([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    findByPk.mockResolvedValue({
      ...post, visibility: "PUBLIC", mediaType: "none", mediaUrl: null,
      title: 'தமிழ் <Post>', description: 'வணக்கம் & hello'
    });
    const logo = await sharp({ create: { width: 50, height: 50, channels: 3, background: "#175540" } })
      .png().toBuffer();
    const fetchMedia = vi.fn().mockResolvedValue(new Response(new Uint8Array(logo)));
    vi.stubGlobal("fetch", fetchMedia);
    try {
      const page = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
      expect(page.text).toContain("<title>தமிழ் &lt;Post&gt;</title>");
      expect(page.text).toContain('name="description" content="வணக்கம் &amp; hello"');
      const image = await request(app).get(`/api/post-links/preview/${code}/thumbnail.jpg`).expect(200);
      expect(await sharp(image.body).metadata()).toMatchObject({ format: "jpeg", width: 1200, height: 630 });
      expect(fetchMedia).toHaveBeenCalledExactlyOnceWith(
        "https://konguvettuvagounder.com/assets/images/app/app-logo.png", expect.any(Object)
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves an approved viewer's link and requires authentication", async () => {
    await request(app).get(`/api/post-links/${code}`).expect(401);
    await request(app).get(`/api/post-links/${code}`)
      .set("Authorization", "Bearer approved").expect(200, { ok: true, postId: 19 });
  });

  it("rejects viewers without audience access or with a block", async () => {
    ensureVisible.mockRejectedValueOnce(Object.assign(new Error(), { status: 404 }));
    await request(app).get(`/api/post-links/${code}`).set("Authorization", "Bearer approved").expect(404);
    blockedUsers.mockResolvedValueOnce(new Set([post.userId]));
    await request(app).get(`/api/post-links/${code}`).set("Authorization", "Bearer approved").expect(404);
  });

  it("rejects hidden posts, revoked links, and malformed codes", async () => {
    findByPk.mockResolvedValueOnce({ ...post, moderationStatus: "HIDDEN" });
    await request(app).get(`/api/post-links/preview/${code}`).expect(404);
    query.mockResolvedValueOnce([]);
    await request(app).get(`/api/post-links/preview/${code}`).expect(404);
    query.mockClear();
    await request(app).get("/api/post-links/preview/invalid").expect(404);
    expect(query).not.toHaveBeenCalled();
  });

  it("serves domain association files for configured release identities", async () => {
    const fingerprint = Array.from({ length: 32 }, () => "A1").join(":");
    vi.stubEnv("POST_LINK_ANDROID_SHA256", fingerprint);
    vi.stubEnv("POST_LINK_APPLE_TEAM_ID", "ABCDE12345");
    try {
      const android = await request(app).get("/api/post-links/associations/assetlinks.json").expect(200);
      expect(android.body[0].target.sha256_cert_fingerprints).toEqual([fingerprint]);
      const ios = await request(app)
        .get("/api/post-links/associations/apple-app-site-association").expect(200);
      expect(ios.body.applinks.details).toEqual([
        { appID: "ABCDE12345.com.anonymous.digital-house", paths: ["/p/*"] }
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
