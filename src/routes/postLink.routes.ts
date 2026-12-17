import { Router, type Response } from "express";
import { createHash } from "node:crypto";
import { authMiddleware, type SessionRequest } from "../middlewares/auth.middleware";
import { asyncHandler } from "../middlewares/asyncHandler";
import { routeApiLimiter } from "../middlewares/rateLimit.middleware";
import { error, success } from "../utils/response";
import { assertCanOpenSharedPost, createPostLink, findSharedPost, getPostSharePreference, SHARE_ORIGIN, SHARE_PREVIEW_VERSION } from "../services/post/shareLink.service";
import { renderShareThumbnail, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_WIDTH } from "../services/post/shareThumbnail.service";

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

function sendSharePage(res: Response, code?: string, hasThumbnail = false, userAgent = "", previewVersion?: string, caption?: string | null) {
  const title = code ? "View post in Digital House" : "Post unavailable";
  const description = code
    ? "Open the app and sign in with an account that has access to this post."
    : "This link no longer opens a Digital House post.";
  const previewDescription = caption?.replace(/\s+/g, " ").trim();
  const escapedCaption = previewDescription && Array.from(previewDescription).slice(0, 160).join("")
    .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const previewQuery = previewVersion ? `?preview=${previewVersion}` : "";
  const image = code && hasThumbnail
    ? `${SHARE_ORIGIN}/p/${code}/thumbnail.jpg?preview=${SHARE_PREVIEW_VERSION}`
    : `${SHARE_ORIGIN}/assets/images/og-image.jpg`;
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
<meta name="robots" content="${hasThumbnail ? "noindex, follow" : "noindex, nofollow"}">
<meta name="theme-color" content="#f7f8f2">
<title>${title}</title>
${code ? `<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${escapedCaption || description}">
<meta property="og:image" content="${image}">
<meta property="og:image:secure_url" content="${image}">
<meta property="og:image:type" content="image/jpeg">
${hasThumbnail ? `<meta property="og:image:width" content="${SHARE_IMAGE_WIDTH}">
<meta property="og:image:height" content="${SHARE_IMAGE_HEIGHT}">` : ""}
<meta property="og:url" content="${SHARE_ORIGIN}/p/${code}${previewQuery}">` : ""}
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

postLinkRouter.get("/preview/:code/thumbnail.jpg", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { thumbnail } = await findSharedPost(String(req.params.code), true);
  if (!thumbnail) return res.sendStatus(404);
  try {
    return res.type("image/jpeg").send(await renderShareThumbnail(thumbnail));
  } catch {
    return res.status(502).send("Preview image unavailable");
  }
}));

postLinkRouter.get("/preview/:code", asyncHandler(async (req, res) => {
  const code = String(req.params.code);
  res.set("Cache-Control", "no-store");
  try {
    const version = req.query.preview;
    const previewVersion = version === "1" || version === SHARE_PREVIEW_VERSION ? version : undefined;
    const { post, thumbnail } = await findSharedPost(code, true, true);
    return sendSharePage(res, code, Boolean(thumbnail), req.get("User-Agent"), previewVersion, thumbnail ? post.description : null);
  } catch (cause) {
    if ((cause as { status?: number }).status !== 404) throw cause;
    return sendSharePage(res);
  }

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
