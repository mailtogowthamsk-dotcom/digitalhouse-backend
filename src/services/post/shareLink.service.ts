import { randomBytes } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../config/db";
import { Post } from "../../models";
import { isHiddenFromPublic } from "../contentSafety/publicVisibility";
import { getBlockedUserIds } from "../MatrimonySafety.service";
import { ensureCommunityVisible } from "./access";
import { resolveCanonicalPost } from "./canonicalPost";
import { toClientPublicMediaUrl } from "../../utils/r2Client";
import { warmShareThumbnail, type SharePreviewMedia } from "./shareThumbnail.service";

export const SHARE_ORIGIN = "https://konguvettuvagounder.com";
export const SHARE_CODE = /^[A-Za-z0-9_-]{16}$/;

function unavailable() {
  return Object.assign(new Error("This post link is unavailable."), { status: 404 });
}

function assertShareable(post: Post) {
  if (post.moderationStatus !== "ACTIVE" || isHiddenFromPublic(post) ||
      (post.postType === "MARKETPLACE" && post.marketplaceStatus !== "LIVE")) {
    throw unavailable();
  }
}

export async function assertCanOpenSharedPost(post: Post, userId: number) {
  await ensureCommunityVisible(post, userId);
  if ((await getBlockedUserIds(userId)).has(post.userId)) throw unavailable();
}

function publicThumbnail(post: Post): SharePreviewMedia | null {
  if (post.visibility !== "PUBLIC") return null;
  const cdn = process.env.R2_CDN_PUBLIC_URL?.replace(/\/$/, "");

  const attachments = Array.isArray(post.mediaAttachments) ? post.mediaAttachments : [];
  const candidates = [
    ...attachments.map((attachment) => ({
      kind: attachment.mediaType,
      source: attachment.mediaType === "image" ? attachment.url : attachment.thumbnailUrl,
      video: attachment.url
    })),
    { kind: post.mediaType, source: post.mediaType === "image" ? post.mediaUrl : post.thumbnailUrl, video: post.mediaUrl }
  ];
  for (const candidate of candidates) {
    if (!cdn?.startsWith("https://") || (candidate.kind !== "image" && candidate.kind !== "video")) continue;
    const url = toClientPublicMediaUrl(candidate.source);
    if (url?.startsWith(`${cdn}/`) && !/[?#]/.test(url) && /\.(?:jpe?g|png|webp)$/i.test(url)) {
      return { kind: candidate.kind, source: url };
    }
    if (candidate.kind === "video") {
      const video = toClientPublicMediaUrl(candidate.video);
      if (video?.startsWith(`${cdn}/`) && !/[?#]/.test(video) && /\.mp4$/i.test(video)) {
        return { kind: "video", source: video, extractFrame: true };
      }
    }
  }
  const excerpt = post.description?.trim() || post.title?.trim();
  return excerpt ? { kind: "text", excerpt } : null;
}

export async function getPostSharePreference(userId: number, postId: number) {
  const post = await Post.findByPk(postId);
  if (!post || post.userId !== userId || post.originalPostId) throw unavailable();
  assertShareable(post);
  if (!publicThumbnail(post)) return { eligible: false, enabled: false };

  const [link] = await sequelize.query<{ external_thumbnail_enabled: number; revoked_at: Date | null }>(
    "SELECT external_thumbnail_enabled, revoked_at FROM post_share_links WHERE post_id = :postId",
    { type: QueryTypes.SELECT, replacements: { postId }, useMaster: true }
  );
  if (link?.revoked_at) throw unavailable();
  return { eligible: true, enabled: !link || link.external_thumbnail_enabled === 1 };
}

export async function createPostLink(userId: number, postId: number, externalThumbnail?: boolean) {
  const wrapper = await Post.findByPk(postId);
  if (!wrapper) throw unavailable();
  assertShareable(wrapper);
  await assertCanOpenSharedPost(wrapper, userId);

  const post = await resolveCanonicalPost(wrapper);
  if (post.id !== wrapper.id) {
    assertShareable(post);
    await assertCanOpenSharedPost(post, userId);
  }
  if (externalThumbnail !== undefined && post.userId !== userId) {
    throw Object.assign(new Error("Only the original author can change the public thumbnail."), { status: 403 });
  }
  const thumbnail = publicThumbnail(post);
  if (externalThumbnail && !thumbnail) {
    throw Object.assign(new Error("A public preview is available only for eligible Community posts."), { status: 400 });
  }
  const initialThumbnailEnabled = externalThumbnail ?? Boolean(thumbnail);

  // The primary key makes concurrent requests converge on one link per post.
  // A random-code collision with a different post leaves no row for this post.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await sequelize.query(
      `INSERT INTO post_share_links (post_id, code, external_thumbnail_enabled)
       VALUES (:postId, :code, :initialThumbnailEnabled)
       ON DUPLICATE KEY UPDATE code = post_share_links.code`,
      { replacements: { postId: post.id, code: randomBytes(12).toString("base64url"), initialThumbnailEnabled: initialThumbnailEnabled ? 1 : 0 } }
    );
    const [link] = await sequelize.query<{ code: string; revoked_at: Date | null; external_thumbnail_enabled: number }>(
      "SELECT code, revoked_at, external_thumbnail_enabled FROM post_share_links WHERE post_id = :postId",
      { type: QueryTypes.SELECT, replacements: { postId: post.id }, useMaster: true }
    );
    if (link?.revoked_at) throw unavailable();
    if (link) {
      if (externalThumbnail !== undefined) {
        await sequelize.query(
          "UPDATE post_share_links SET external_thumbnail_enabled = :enabled WHERE post_id = :postId AND revoked_at IS NULL",
          { replacements: { postId: post.id, enabled: externalThumbnail ? 1 : 0 } }
        );
      }
      const enabled = externalThumbnail ?? (link.external_thumbnail_enabled === 1);
      if (enabled && thumbnail) warmShareThumbnail(thumbnail);
      return { url: `${SHARE_ORIGIN}/p/${link.code}` };
    }
  }
  throw Object.assign(new Error("Could not create a post link. Please try again."), { status: 503 });
}

export async function findSharedPost(code: string, includeThumbnail = false) {
  if (!SHARE_CODE.test(code)) throw unavailable();
  const [link] = await sequelize.query<{ post_id: number; external_thumbnail_enabled: number }>(
    "SELECT post_id, external_thumbnail_enabled FROM post_share_links WHERE code = :code AND revoked_at IS NULL",
    { type: QueryTypes.SELECT, replacements: { code }, useMaster: includeThumbnail }
  );
  const showThumbnail = includeThumbnail && link?.external_thumbnail_enabled === 1;
  const post = link && await Post.findByPk(link.post_id, {
    attributes: [
      "id", "userId", "postType", "visibility", "moderationStatus", "safetyDecision", "marketplaceStatus",
      ...(showThumbnail ? ["mediaAttachments", "mediaType", "mediaUrl", "thumbnailUrl", "title", "description"] : [])
    ],
    useMaster: includeThumbnail
  });
  if (!post) throw unavailable();
  assertShareable(post);
  return { post, previewEnabled: showThumbnail, thumbnail: showThumbnail ? publicThumbnail(post) : null };
}
