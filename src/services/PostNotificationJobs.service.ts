import { randomUUID } from "node:crypto";
import { Op, QueryTypes, type Transaction } from "sequelize";
import { sequelize } from "../config/db";
import { NOTIFICATION_ACTIONS, NOTIFICATION_TYPES } from "../constants/notification.constants";
import { OFFICIAL_STORY_DISPLAY_NAME } from "../constants/stories.constants";
import { isFeedPostType } from "../constants/postTypes.constants";
import { Post, Story, User } from "../models";
import { getBlockedUserIds } from "./MatrimonySafety.service";
import { dispatchNotification, type DispatchInput } from "./NotificationPlatform.service";

const POLL_MS = 5_000;
const AUDIENCE_PAGE_SIZE = 50;
const DELIVERY_BATCH_SIZE = 10;
const MAX_JOBS_PER_TICK = 5;
const WAIT_FOR_PUBLICATION_SECONDS = 60;

type Job = { contentId: number; recipientCursor: number; expired: number };
const POST_QUEUE = { table: "post_notification_jobs", id: "post_id" } as const;
const STORY_QUEUE = { table: "official_story_notification_jobs", id: "story_id" } as const;
type Queue = typeof POST_QUEUE | typeof STORY_QUEUE;

export async function enqueueOfficialStoryNotification(story: Story, transaction: Transaction): Promise<void> {
  await sequelize.query(
    `INSERT INTO official_story_notification_jobs (story_id, available_at, expires_at)
     VALUES (:storyId, UTC_TIMESTAMP(3), :expiresAt)`,
    { replacements: { storyId: story.id, expiresAt: story.expiresAt }, transaction }
  );
}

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

async function releaseJob(job: Job, token: string, cursor: number, delay: number, queue: Queue = POST_QUEUE) {
  await sequelize.query(
    `UPDATE ${queue.table}
     SET recipient_cursor = :cursor, available_at = TIMESTAMPADD(SECOND, :delay, UTC_TIMESTAMP(3)), lease_token = NULL
     WHERE ${queue.id} = :postId AND lease_token = :token`,
    { replacements: { cursor, delay, postId: job.contentId, token }, type: QueryTypes.UPDATE }
  );
}

async function finishJob(postId: number, token: string, queue: Queue = POST_QUEUE) {
  await sequelize.query(
    `DELETE FROM ${queue.table} WHERE ${queue.id} = :postId AND lease_token = :token`,
    { replacements: { postId, token }, type: QueryTypes.DELETE }
  );
}

async function deliverPage(job: Job, token: string) {
  const post = !job.expired && await Post.findByPk(job.contentId, {
    attributes: ["id", "userId", "postType", "visibility", "originalPostId", "deletedAt", "moderationStatus", "safetyDecision"]
  });
  if (!post || post.deletedAt || !isCommunityFeedPost(post) || post.moderationStatus !== "ACTIVE") {
    await finishJob(job.contentId, token);
    return;
  }
  if (post.safetyDecision !== "SAFE") {
    await releaseJob(job, token, job.recipientCursor, WAIT_FOR_PUBLICATION_SECONDS);
    return;
  }

  const author = await User.findByPk(post.userId, { attributes: ["id", "fullName", "community", "status"] });
  if (!author || author.status !== "APPROVED") {
    await finishJob(job.contentId, token);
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
  await deliverRecipients(job, token, POST_QUEUE, recipients, {
    type: NOTIFICATION_TYPES.POST_PUBLISHED,
    title: "New community post",
    body: `${author.fullName?.trim() || "A community member"} shared a post.`,
    actionType: NOTIFICATION_ACTIONS.OPEN_POST,
    actionTargetId: post.id,
    dedupeKey: `post-published:${post.id}`
  }, blocked);
}

async function deliverOfficialStory(job: Job, token: string) {
  const story = !job.expired && await Story.findByPk(job.contentId, {
    attributes: ["id", "isOfficial", "deletedAt", "expiresAt"]
  });
  if (!story || !story.isOfficial || story.deletedAt || story.expiresAt.getTime() <= Date.now()) {
    await finishJob(job.contentId, token, STORY_QUEUE);
    return;
  }
  const recipients = await User.findAll({
    attributes: ["id"],
    where: { status: "APPROVED", id: { [Op.gt]: job.recipientCursor } },
    order: [["id", "ASC"]],
    limit: AUDIENCE_PAGE_SIZE
  });
  await deliverRecipients(job, token, STORY_QUEUE, recipients, {
    type: NOTIFICATION_TYPES.OFFICIAL_STORY_PUBLISHED,
    title: "New official story",
    body: `${OFFICIAL_STORY_DISPLAY_NAME} shared a story.`,
    actionType: NOTIFICATION_ACTIONS.OPEN_OFFICIAL_STORY,
    actionTargetId: story.id,
    dedupeKey: `official-story:${story.id}`,
    force: true
  });
}

async function deliverRecipients(
  job: Job, token: string, queue: Queue, recipients: User[],
  notification: Omit<DispatchInput, "userId">, blocked?: Set<number>
) {
  let cursor = job.recipientCursor;
  for (let index = 0; index < recipients.length; index += DELIVERY_BATCH_SIZE) {
    const chunk = recipients.slice(index, index + DELIVERY_BATCH_SIZE);
    const results = await Promise.allSettled(chunk.filter((recipient) => !blocked?.has(recipient.id)).map((recipient) =>
      dispatchNotification({ ...notification, userId: recipient.id })
    ));
    if (results.some((result) => result.status === "rejected")) {
      await releaseJob(job, token, cursor, WAIT_FOR_PUBLICATION_SECONDS, queue);
      return;
    }
    cursor = chunk[chunk.length - 1].id;
  }

  if (recipients.length < AUDIENCE_PAGE_SIZE) {
    await finishJob(job.contentId, token, queue);
  } else {
    await releaseJob(job, token, cursor, 0, queue);
  }
}

export async function runPostNotificationJobs(): Promise<void> {
  if (!postNotificationsEnabled()) return;
  await runQueue(POST_QUEUE, deliverPage);
}

export async function runOfficialStoryNotificationJobs(): Promise<void> {
  await runQueue(STORY_QUEUE, deliverOfficialStory);
}

async function runQueue(queue: Queue, deliver: (job: Job, token: string) => Promise<void>) {
  const due = await sequelize.query<Job>(
    `SELECT ${queue.id} AS contentId, recipient_cursor AS recipientCursor, expires_at <= UTC_TIMESTAMP(3) AS expired
     FROM ${queue.table} WHERE available_at <= UTC_TIMESTAMP(3)
     ORDER BY available_at, ${queue.id} LIMIT ${MAX_JOBS_PER_TICK}`,
    { type: QueryTypes.SELECT }
  );
  for (const job of due) {
    const token = randomUUID();
    const [, affected] = await sequelize.query(
      `UPDATE ${queue.table}
       SET lease_token = :token, available_at = UTC_TIMESTAMP(3) + INTERVAL 5 MINUTE
       WHERE ${queue.id} = :postId AND recipient_cursor = :cursor AND available_at <= UTC_TIMESTAMP(3)`,
      { replacements: { token, postId: job.contentId, cursor: job.recipientCursor }, type: QueryTypes.UPDATE }
    );
    if (!affected) continue;
    try {
      await deliver(job, token);
    } catch (error) {
      console.warn("[post-notifications] delivery failed", { queue: queue.table, contentId: job.contentId, error });
      await releaseJob(job, token, job.recipientCursor, WAIT_FOR_PUBLICATION_SECONDS, queue);
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<void> | undefined;

export function startPostNotificationJobs() {
  if (timer) return;
  const tick = () => {
    if (running) return;
    running = Promise.allSettled([runOfficialStoryNotificationJobs(), runPostNotificationJobs()])
      .then((results) => {
        for (const result of results) {
          if (result.status === "rejected") console.warn("[publication-notifications] worker failed", result.reason);
        }
      })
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
