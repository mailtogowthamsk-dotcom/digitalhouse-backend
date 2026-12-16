import { randomBytes } from "node:crypto";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../config/db";
import { Post } from "../../models";
import { isHiddenFromPublic } from "../contentSafety/publicVisibility";
import { getBlockedUserIds } from "../MatrimonySafety.service";
import { ensureCommunityVisible } from "./access";
import { resolveCanonicalPost } from "./canonicalPost";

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

export async function createPostLink(userId: number, postId: number) {
  const wrapper = await Post.findByPk(postId);
  if (!wrapper) throw unavailable();
  assertShareable(wrapper);
  await assertCanOpenSharedPost(wrapper, userId);

  const post = await resolveCanonicalPost(wrapper);
  if (post.id !== wrapper.id) {
    assertShareable(post);
    await assertCanOpenSharedPost(post, userId);
  }

  // The primary key makes concurrent requests converge on one link per post.
  // A random-code collision with a different post leaves no row for this post.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await sequelize.query(
      `INSERT INTO post_share_links (post_id, code) VALUES (:postId, :code)
       ON DUPLICATE KEY UPDATE code = post_share_links.code`,
      { replacements: { postId: post.id, code: randomBytes(12).toString("base64url") } }
    );
    const [link] = await sequelize.query<{ code: string; revoked_at: Date | null }>(
      "SELECT code, revoked_at FROM post_share_links WHERE post_id = :postId",
      { type: QueryTypes.SELECT, replacements: { postId: post.id }, useMaster: true }
    );
    if (link?.revoked_at) throw unavailable();
    if (link) return { url: `${SHARE_ORIGIN}/p/${link.code}` };
  }
  throw Object.assign(new Error("Could not create a post link. Please try again."), { status: 503 });
}

export async function findSharedPost(code: string): Promise<Post> {
  if (!SHARE_CODE.test(code)) throw unavailable();
  const [link] = await sequelize.query<{ post_id: number }>(
    "SELECT post_id FROM post_share_links WHERE code = :code AND revoked_at IS NULL",
    { type: QueryTypes.SELECT, replacements: { code } }
  );
  const post = link && await Post.findByPk(link.post_id, {
    attributes: ["id", "userId", "postType", "visibility", "moderationStatus", "safetyDecision", "marketplaceStatus"]
  });
  if (!post) throw unavailable();
  assertShareable(post);
  return post;
}
