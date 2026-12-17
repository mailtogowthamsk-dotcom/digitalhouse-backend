import { Router, type Response } from "express";
import { createHash } from "node:crypto";
import { authMiddleware, type SessionRequest } from "../middlewares/auth.middleware";
import { asyncHandler } from "../middlewares/asyncHandler";
import { routeApiLimiter } from "../middlewares/rateLimit.middleware";
import { noteSharePreviewFailure, updateSharePreviewTrace } from "../middlewares/sharePreviewDebug.middleware";
import { error, success } from "../utils/response";
import { assertCanOpenSharedPost, createPostLink, findSharedPost, getPostSharePreference, SHARE_ORIGIN } from "../services/post/shareLink.service";
import {
  escapePreviewText, previewExcerpt, renderShareThumbnail, shareImageVersion, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_WIDTH,
  type SharePreviewMedia
} from "../services/post/shareThumbnail.service";

export const postLinkRouter = Router();
postLinkRouter.use(routeApiLimiter(90));

const sharePageStyles = `
  :root { color-scheme: light; font-family: system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; min-height: 100svh; padding: 32px 20px;
    display: grid; place-items: center; color: #132923;
    background: radial-gradient(ellipse at 50% 0%, #dcebe2, #f7f8f2 68%);
  }
  main {
    width: min(100%, 460px); padding: clamp(24px, 7vw, 48px);
    border: 1px solid #dbe6de; border-radius: 28px; background: #fff;
    box-shadow: 0 20px 60px #193a2914; text-align: center;
  }
  .brand { display: block; margin: 0 auto 24px; border-radius: 22px; object-fit: contain; }
  h1 { margin: 0; font-size: clamp(28px, 6vw, 38px); line-height: 1.12; letter-spacing: -.035em; }
  p { margin: 14px 0 0; color: #4a6258; line-height: 1.6; }
  .actions { display: grid; gap: 12px; margin-top: 28px; }
  .button {
    display: grid; place-items: center; min-height: 50px; padding: 12px 16px;
    border: 1px solid #cbdcd2; border-radius: 13px; color: #194b3c;
    font-weight: 650; text-decoration: none;
  }
  .button:hover { background: #edf5f0; }
  .primary { background: #175540; border-color: #175540; color: #fff; }
  .primary:hover { background: #0d4131; }
  .button:focus-visible { outline: 3px solid #23785d; outline-offset: 3px; }
`;
const shareStyleHash = createHash("sha256").update(sharePageStyles).digest("base64");
const playStoreUrl = "https://play.google.com/store/apps/details?id=com.thisisgowtham.digitalhouse&pcampaignid=web_share";
const iosStoreFallbackScript = `
  const openApp = document.getElementById("open-app");
  const getApp = document.getElementById("get-app");
  openApp.addEventListener("click", () => {
    const controller = new AbortController();
    const stop = () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    const timer = window.setTimeout(() => {
      stop();
      if (document.visibilityState === "visible") window.location.assign(getApp.href);
    }, 1800);
    window.addEventListener("pagehide", stop, { once: true, signal: controller.signal });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stop();
    }, { signal: controller.signal });
  });
`;
const iosScriptHash = createHash("sha256").update(iosStoreFallbackScript).digest("base64");

function sendSharePage(res: Response, code?: string, userAgent = "", preview?: {
  media: SharePreviewMedia;
  title?: string | null;
  description?: string | null;
}) {
  const title = code ? "View post in Digital House" : "Post unavailable";
  const description = code
    ? "Open the app and sign in with an account that has access to this post."
    : "This link no longer opens a Digital House post.";
  const storedTitle = previewExcerpt(preview?.title ?? "", 100);
  const captionTitle = previewExcerpt(preview?.description ?? "", 100);
  const mediaTitle = preview?.media.kind === "image" ? "Photo in Digital House"
    : preview?.media.kind === "video" ? "Video in Digital House" : title;
  const previewTitle = escapePreviewText(
    storedTitle && !/^post$/i.test(storedTitle) ? storedTitle : captionTitle || mediaTitle
  );
  const previewDescription = escapePreviewText(previewExcerpt(preview?.description ?? "", 175) || description);
  const canonical = `${SHARE_ORIGIN}/p/${code}`;
  const image = preview
    ? `${canonical}/thumbnail.jpg?v=${shareImageVersion(preview.media)}`
    : `${SHARE_ORIGIN}/assets/images/og-image.jpg`;
  const imageAlt = preview?.media.kind === "video" ? `Video preview for ${previewTitle}`
    : preview ? previewTitle : "Vettuva Gounder Digital House";
  const isAndroid = /Android/i.test(userAgent);
  const isIOS = /iPhone|iPad|iPod/i.test(userAgent);
  const configuredAppStore = process.env.POST_LINK_IOS_APP_STORE_URL?.trim() ?? "";
  const appStoreUrl = /^https:\/\/apps\.apple\.com\/(?:[a-z]{2}\/)?app\/(?:[a-z0-9-]+\/)?id\d+$/i.test(configuredAppStore)
    ? configuredAppStore
    : null;
  const storeUrl = isIOS && appStoreUrl ? appStoreUrl : playStoreUrl;
  const getAppUrl = storeUrl.replace(/&/g, "&amp;");
  const appUrl = isAndroid
    ? `intent://p/${code}#Intent;scheme=digitalhouse;package=com.thisisgowtham.digitalhouse;S.browser_fallback_url=${encodeURIComponent(playStoreUrl)};end`
    : `digitalhouse://p/${code}`;
  const useIOSFallback = Boolean(code && isIOS && appStoreUrl);
  // Keep the API's restrictive default policy and allow only these styles and brand images here.
  res.vary("User-Agent");
  res.set("Content-Security-Policy", `default-src 'none'; style-src 'sha256-${shareStyleHash}'; img-src ${SHARE_ORIGIN}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'${useIOSFallback ? `; script-src 'sha256-${iosScriptHash}'` : ""}`);
  return res.status(code ? 200 : 404).type("html").send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${preview ? "noindex, follow" : "noindex, nofollow"}">
<meta name="theme-color" content="#f7f8f2">
<title>${previewTitle}</title>
${code ? `<meta property="og:type" content="website">
<meta name="description" content="${previewDescription}">
<link rel="canonical" href="${canonical}">
<meta property="og:site_name" content="Vettuva Gounder">
<meta property="og:title" content="${previewTitle}">
<meta property="og:description" content="${previewDescription}">
<meta property="og:image" content="${image}">
<meta property="og:image:secure_url" content="${image}">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="${preview ? SHARE_IMAGE_WIDTH : 1024}">
<meta property="og:image:height" content="${preview ? SHARE_IMAGE_HEIGHT : 1024}">
<meta property="og:image:alt" content="${imageAlt}">
<meta property="og:url" content="${canonical}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${previewTitle}">
<meta name="twitter:description" content="${previewDescription}">
<meta name="twitter:image" content="${image}">
<meta name="twitter:image:alt" content="${imageAlt}">` : ""}
<style>${sharePageStyles}</style>
</head>
<body>
<main aria-labelledby="page-title">
<img class="brand" src="${SHARE_ORIGIN}/assets/images/app/app-logo.png" width="88" height="88" alt="Digital House">
<h1 id="page-title">${title}</h1>
<p>${description}</p>
${code ? `<div class="actions">
<a id="open-app" class="button primary" href="${appUrl}">Open in Digital House</a>
<a id="get-app" class="button" href="${getAppUrl}">Get the app</a>
</div>` : ""}
</main>
${useIOSFallback ? `<script>${iosStoreFallbackScript}</script>` : ""}
</body>
</html>`);
}

export async function readShareLinkPreference(req: SessionRequest, res: Response) {
  const postId = Number(req.params.postId);
  if (!Number.isSafeInteger(postId) || postId <= 0 || postId > 0xffffffff) {
    return error(res, "Invalid post ID.", 400);
  }
  res.set("Cache-Control", "private, no-store");
  return success(res, await getPostSharePreference(req.user!.id, postId));
}

export async function createShareLink(req: SessionRequest, res: Response) {
  const postId = Number(req.params.postId);
  if (!Number.isSafeInteger(postId) || postId <= 0 || postId > 0xffffffff) {
    return error(res, "Invalid post ID.", 400);
  }
  const externalThumbnail: unknown = req.body?.externalThumbnail;
  if (externalThumbnail !== undefined && typeof externalThumbnail !== "boolean") {
    return error(res, "Invalid thumbnail setting.", 400);
  }
  return success(res, await createPostLink(req.user!.id, postId, externalThumbnail));
}

async function readPreview(code: string, res: Response) {
  try {
    const preview = await findSharedPost(code, true);
    updateSharePreviewTrace(res, {
      visibility: preview.post.visibility === "PUBLIC" ? "public" : "restricted",
      previewEnabled: preview.previewEnabled,
      thumbnailAvailable: Boolean(preview.thumbnail)
    });
    return preview;
  } catch (cause) {
    if ((cause as { status?: number }).status !== 404) {
      noteSharePreviewFailure(res, "database", cause);
      throw cause;
    }
    updateSharePreviewTrace(res, { visibility: "unavailable", thumbnailAvailable: false });
    return null;
  }
}

postLinkRouter.get("/preview/:code/thumbnail.jpg", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const thumbnail = (await readPreview(String(req.params.code), res))?.thumbnail;
  if (!thumbnail) return res.sendStatus(404);
  try {
    const image = await renderShareThumbnail(thumbnail, res.locals.sharePreviewTrace ? (event) => {
      if (event === "redis-read" || event === "r2-read") noteSharePreviewFailure(res, event);
      else updateSharePreviewTrace(res, { cache: event });
    } : undefined);
    return res.type("image/jpeg").send(image);
  } catch (cause) {
    noteSharePreviewFailure(res, "renderer", cause);
    return res.status(502).send("Preview image unavailable");
  }
}));

postLinkRouter.get("/preview/:code", asyncHandler(async (req, res) => {
  const code = String(req.params.code);
  res.set("Cache-Control", "no-store");
  const preview = await readPreview(code, res);
  if (!preview) return sendSharePage(res);
  const { post, thumbnail } = preview;
  return sendSharePage(res, code, req.get("User-Agent"), thumbnail
    ? { media: thumbnail, title: post.title, description: post.description }
    : undefined);
}));

postLinkRouter.get("/associations/assetlinks.json", (_req, res) => {
  const fingerprints = (process.env.POST_LINK_ANDROID_SHA256 ?? "").split(",")
    .map((value) => value.trim().toUpperCase())
    .filter((value) => /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));
  if (fingerprints.length === 0) return error(res, "Android App Links are not configured.", 404);
  return res.json([{
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "com.thisisgowtham.digitalhouse",
      sha256_cert_fingerprints: [...new Set(fingerprints)]
    }
  }]);
});

postLinkRouter.get("/associations/apple-app-site-association", (_req, res) => {
  const teamId = process.env.POST_LINK_APPLE_TEAM_ID?.trim();
  if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) {
    return error(res, "iOS Universal Links are not configured.", 404);
  }
  return res.json({
    applinks: {
      apps: [],
      details: [{ appID: `${teamId}.com.anonymous.digital-house`, paths: ["/p/*"] }]
    }
  });
});

postLinkRouter.get("/:code", authMiddleware, asyncHandler(async (req: SessionRequest, res) => {
  res.set("Cache-Control", "private, no-store");
  const { post } = await findSharedPost(String(req.params.code));
  await assertCanOpenSharedPost(post, req.user!.id);
  return success(res, { postId: post.id });
}));
