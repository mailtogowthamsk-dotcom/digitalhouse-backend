import { randomUUID } from "node:crypto";
import { Op, QueryTypes, type Transaction } from "sequelize";
import { sequelize } from "../config/db";
import { NOTIFICATION_ACTIONS, NOTIFICATION_TYPES } from "../constants/notification.constants";
import { isFeedPostType } from "../constants/postTypes.constants";
import { Post, User } from "../models";
import { getBlockedUserIds } from "./MatrimonySafety.service";
import { dispatchNotification } from "./NotificationPlatform.service";

const POLL_MS = 5_000;
const AUDIENCE_PAGE_SIZE = 50;
const DELIVERY_BATCH_SIZE = 10;
const MAX_JOBS_PER_TICK = 5;
const WAIT_FOR_PUBLICATION_SECONDS = 60;

type Job = { postId: number; recipientCursor: number; expired: number };

export function postNotificationsEnabled(): boolean {
  return process.env.POST_NOTIFICATION?.trim().toLowerCase() === "true";
}

export function isCommunityFeedPost(post: Pick<Post, "postType" | "visibility"> & { originalPostId?: number | null }) {
  return post.visibility === "PUBLIC" && post.originalPostId == null && isFeedPostType(post.postType);
}

/** Register a candidate atomically with creation; the worker waits for publication. */
export async function enqueuePostNotification(post: Post, transaction: Transaction): Promise<void> {
  await sequelize.query(
    `INSERT INTO post_notification_jobs (post_id, available_at, expires_at)
     VALUES (:postId, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3) + INTERVAL 7 DAY)`,
    { replacements: { postId: post.id }, transaction }
  );
}

async function releaseJob(job: Job, token: string, cursor: number, delay: number) {
  await sequelize.query(
    `UPDATE post_notification_jobs
     SET recipient_cursor = :cursor, available_at = TIMESTAMPADD(SECOND, :delay, UTC_TIMESTAMP(3)), lease_token = NULL
     WHERE post_id = :postId AND lease_token = :token`,
    { replacements: { cursor, delay, postId: job.postId, token }, type: QueryTypes.UPDATE }
  );
}

async function finishJob(postId: number, token: string) {
  await sequelize.query(
    "DELETE FROM post_notification_jobs WHERE post_id = :postId AND lease_token = :token",
    { replacements: { postId, token }, type: QueryTypes.DELETE }
  );
}

async function deliverPage(job: Job, token: string) {
  const post = !job.expired && await Post.findByPk(job.postId, {
    attributes: ["id", "userId", "postType", "visibility", "originalPostId", "deletedAt", "moderationStatus", "safetyDecision"]
  });
  if (!post || post.deletedAt || !isCommunityFeedPost(post) || post.moderationStatus !== "ACTIVE") {
    await finishJob(job.postId, token);
    return;
  }
  if (post.safetyDecision !== "SAFE") {
    await releaseJob(job, token, job.recipientCursor, WAIT_FOR_PUBLICATION_SECONDS);
    return;
  }

  const author = await User.findByPk(post.userId, { attributes: ["id", "fullName", "community", "status"] });
  if (!author || author.status !== "APPROVED") {
    await finishJob(job.postId, token);
    return;
  }
  const blocked = await getBlockedUserIds(author.id);
  const recipients = await User.findAll({
    attributes: ["id"],
    where: {
      status: "APPROVED",
      community: author.community ?? null,
      id: { [Op.gt]: job.recipientCursor, [Op.ne]: author.id }
    },
    order: [["id", "ASC"]],
    limit: AUDIENCE_PAGE_SIZE
  });
  let cursor = job.recipientCursor;
  for (let index = 0; index < recipients.length; index += DELIVERY_BATCH_SIZE) {
    const chunk = recipients.slice(index, index + DELIVERY_BATCH_SIZE);
    const results = await Promise.allSettled(chunk.filter((recipient) => !blocked.has(recipient.id)).map((recipient) =>
      dispatchNotification({
        userId: recipient.id,
        type: NOTIFICATION_TYPES.POST_PUBLISHED,
        title: "New community post",
        body: `${author.fullName?.trim() || "A community member"} shared a post.`,
        actionType: NOTIFICATION_ACTIONS.OPEN_POST,
        actionTargetId: post.id,
        dedupeKey: `post-published:${post.id}`
      })
    ));
    if (results.some((result) => result.status === "rejected")) {
      await releaseJob(job, token, cursor, WAIT_FOR_PUBLICATION_SECONDS);
      return;
    }
    cursor = chunk[chunk.length - 1].id;
  }

  if (recipients.length < AUDIENCE_PAGE_SIZE) {
    await finishJob(job.postId, token);
  } else {
    await releaseJob(job, token, cursor, 0);
  }
}

export async function runPostNotificationJobs(): Promise<void> {
  if (!postNotificationsEnabled()) return;
  const due = await sequelize.query<Job>(
    `SELECT post_id AS postId, recipient_cursor AS recipientCursor, expires_at <= UTC_TIMESTAMP(3) AS expired
     FROM post_notification_jobs WHERE available_at <= UTC_TIMESTAMP(3)
     ORDER BY available_at, post_id LIMIT ${MAX_JOBS_PER_TICK}`,
    { type: QueryTypes.SELECT }
  );
  for (const job of due) {
    const token = randomUUID();
    const [, affected] = await sequelize.query(
      `UPDATE post_notification_jobs
       SET lease_token = :token, available_at = UTC_TIMESTAMP(3) + INTERVAL 5 MINUTE
       WHERE post_id = :postId AND recipient_cursor = :cursor AND available_at <= UTC_TIMESTAMP(3)`,
      { replacements: { token, postId: job.postId, cursor: job.recipientCursor }, type: QueryTypes.UPDATE }
    );
    if (!affected) continue;
    try {
      await deliverPage(job, token);
    } catch (error) {
      console.warn("[post-notifications] delivery failed", { postId: job.postId, error });
      await releaseJob(job, token, job.recipientCursor, WAIT_FOR_PUBLICATION_SECONDS);
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<void> | undefined;

export function startPostNotificationJobs() {
  if (timer || !postNotificationsEnabled()) return;
  const tick = () => {
    if (running) return;
    running = runPostNotificationJobs()
      .catch((error) => console.warn("[post-notifications] worker failed", error))
      .finally(() => { running = undefined; });
  };
  timer = setInterval(tick, POLL_MS);
  tick();
}

export async function stopPostNotificationJobs() {
  if (timer) clearInterval(timer);
  timer = undefined;
  await running;
}
