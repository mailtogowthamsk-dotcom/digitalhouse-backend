import { Router, type Response } from "express";
import { authMiddleware, type SessionRequest } from "../middlewares/auth.middleware";
import { asyncHandler } from "../middlewares/asyncHandler";
import { routeApiLimiter } from "../middlewares/rateLimit.middleware";
import { error, success } from "../utils/response";
import { assertCanOpenSharedPost, createPostLink, findSharedPost, SHARE_ORIGIN } from "../services/post/shareLink.service";

export const postLinkRouter = Router();
postLinkRouter.use(routeApiLimiter(90));

export async function createShareLink(req: SessionRequest, res: Response) {
  const postId = Number(req.params.postId);
  if (!Number.isSafeInteger(postId) || postId <= 0 || postId > 0xffffffff) {
    return error(res, "Invalid post ID.", 400);
  }
  return success(res, await createPostLink(req.user!.id, postId));
}

postLinkRouter.get("/preview/:code", asyncHandler(async (req, res) => {
  const code = String(req.params.code);
  res.set("Cache-Control", "no-store");
  try {
    await findSharedPost(code);
  } catch (cause) {
    if ((cause as { status?: number }).status !== 404) throw cause;
    return res.status(404).type("html").send(
      '<!doctype html><html lang="en"><meta charset="utf-8"><title>Post unavailable</title><h1>Post unavailable</h1><p>This link no longer opens a Digital House post.</p></html>'
    );
  }

  const shareUrl = `${SHARE_ORIGIN}/p/${code}`;
  // The public response contains branding only, regardless of post audience.
  return res.type("html").send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>View post in Digital House</title>
<meta property="og:type" content="website">
<meta property="og:title" content="View post in Digital House">
<meta property="og:description" content="Sign in to Digital House to view this shared post.">
<meta property="og:image" content="${SHARE_ORIGIN}/assets/images/og-image.jpg">
<meta property="og:url" content="${shareUrl}">
</head>
<body>
<main>
<h1>View post in Digital House</h1>
<p>Sign in with an account that has access to the post.</p>
<p><a href="digitalhouse://p/${code}">Open in Digital House</a></p>
<p><a href="${SHARE_ORIGIN}/app.html">Get the app</a></p>
</main>
</body>
</html>`);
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
  const post = await findSharedPost(String(req.params.code));
  await assertCanOpenSharedPost(post, req.user!.id);
  return success(res, { postId: post.id });
}));
