import express, { type ErrorRequestHandler } from "express";
import { createHash } from "node:crypto";
import request from "supertest";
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

import { authMiddleware } from "../../src/middlewares/auth.middleware";
import { asyncHandler } from "../../src/middlewares/asyncHandler";
import { createShareLink, postLinkRouter } from "../../src/routes/postLink.routes";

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
app.use("/api/post-links", postLinkRouter);
app.post("/api/posts/:postId/share-link", authMiddleware, asyncHandler(createShareLink));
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
  it("serves a generic preview at the short URL without exposing post details", async () => {
    const result = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.text).toContain(`https://konguvettuvagounder.com/p/${code}`);
    expect(result.text).toContain(`digitalhouse://p/${code}`);
    expect(result.text).toContain("/assets/images/app/app-logo.png");
    expect(result.text).toContain("/app.html");
    const styles = result.text.match(/<style>([\s\S]+)<\/style>/)?.[1] ?? "";
    expect(styles).toContain(".primary");
    expect(result.headers["content-security-policy"]).toContain(
      `'sha256-${createHash("sha256").update(styles).digest("base64")}'`
    );
    expect(result.text).not.toContain(post.description);
    expect(result.text).not.toContain(post.mediaUrl);
    expect(result.text).not.toContain("/post/19");
  });

  it("returns the existing share URL after checking access", async () => {
    const result = await request(app).post("/api/posts/19/share-link")
      .set("Authorization", "Bearer approved").expect(200);
    expect(ensureVisible).toHaveBeenCalledWith(post, 7);
    expect(result.body).toEqual({ ok: true, url: `https://konguvettuvagounder.com/p/${code}` });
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
      .send({ externalThumbnail: true }).expect(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET external_thumbnail_enabled"),
      { replacements: { postId: 19, enabled: 1 } });
    findByPk.mockResolvedValueOnce({ ...imagePost, userId: 7 });
    await request(app).post("/api/posts/19/share-link").set("Authorization", "Bearer approved")
      .send({ externalThumbnail: false }).expect(200);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET external_thumbnail_enabled"),
      { replacements: { postId: 19, enabled: 0 } });
  });

  it("uses an opted-in video poster and falls back when the audience becomes restricted", async () => {
    const thumbnailUrl = `${process.env.R2_CDN_PUBLIC_URL}/poster.jpg`;
    query.mockResolvedValue([{ post_id: post.id, external_thumbnail_enabled: 1 }]);
    findByPk.mockResolvedValueOnce({ ...post, visibility: "PUBLIC", mediaType: "video", thumbnailUrl });
    const preview = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
    expect(preview.text).toContain(`property="og:image" content="${thumbnailUrl}"`);
    expect(preview.text).not.toContain(post.mediaUrl);
    findByPk.mockResolvedValueOnce({ ...post, mediaType: "video", thumbnailUrl });
    const restricted = await request(app).get(`/api/post-links/preview/${code}`).expect(200);
    expect(restricted.text).not.toContain(thumbnailUrl);
    expect(restricted.text).toContain("/assets/images/og-image.jpg");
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
