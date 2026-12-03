import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Op, QueryTypes, type Transaction } from "sequelize";
import type { Post } from "../../../src/models/Post.model";
import { enqueuePostNotification, isCommunityFeedPost, runOfficialStoryNotificationJobs, runPostNotificationJobs } from "../../../src/services/PostNotificationJobs.service";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  findPost: vi.fn(),
  findStory: vi.fn(),
  findAuthor: vi.fn(),
  findRecipients: vi.fn(),
  getBlockedUserIds: vi.fn(),
  dispatch: vi.fn()
}));
vi.mock("../../../src/config/db", () => ({ sequelize: { query: mocks.query } }));
vi.mock("../../../src/models/Post.model", () => ({ POST_TYPES: [] }));
vi.mock("../../../src/models", () => ({
  Post: { findByPk: mocks.findPost },
  Story: { findByPk: mocks.findStory },
  User: { findByPk: mocks.findAuthor, findAll: mocks.findRecipients }
}));
vi.mock("../../../src/services/MatrimonySafety.service", () => ({ getBlockedUserIds: mocks.getBlockedUserIds }));
vi.mock("../../../src/services/NotificationPlatform.service", () => ({ dispatchNotification: mocks.dispatch }));

const published = {
  id: 11, userId: 9, postType: "ENTERTAINMENT", originalPostId: null, visibility: "PUBLIC",
  moderationStatus: "ACTIVE", safetyDecision: "SAFE", deletedAt: null
} as const;
const job = { contentId: 11, recipientCursor: 0, expired: 0 };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("POST_NOTIFICATION", "true");
  mocks.findPost.mockResolvedValue(published);
  mocks.findAuthor.mockResolvedValue({ id: 9, fullName: "Member", community: "Community", status: "APPROVED" });
  mocks.findRecipients.mockResolvedValue([{ id: 12 }, { id: 14 }]);
  mocks.getBlockedUserIds.mockResolvedValue(new Set([14]));
  mocks.query.mockImplementation((sql: string, options: { type?: QueryTypes }) => {
    if (options.type === QueryTypes.SELECT) return Promise.resolve([job]);
    if (sql.includes("SET lease_token")) return Promise.resolve([undefined, 1]);
    return Promise.resolve([undefined, 0]);
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("new Community Feed post notifications", () => {
  it.each(["N", "false", "", undefined])("does not touch the queue when the flag is %s", async (flag) => {
    vi.stubEnv("POST_NOTIFICATION", flag);
    await runPostNotificationJobs();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("limits enqueue eligibility to original public Feed posts and inserts within the caller's transaction", async () => {
    expect(isCommunityFeedPost(published)).toBe(true);
    expect(isCommunityFeedPost({ ...published, visibility: "CONNECTIONS" })).toBe(false);
    expect(isCommunityFeedPost({ ...published, postType: "JOB" })).toBe(false);
    expect(isCommunityFeedPost({ ...published, originalPostId: 10 })).toBe(false);
    const transaction = {} as Transaction;
    await enqueuePostNotification(published as Post, transaction);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO post_notification_jobs"), {
      replacements: { postId: 11 }, transaction
    });
  });

  it("waits for moderation and rechecks visibility before sending", async () => {
    mocks.findPost.mockResolvedValueOnce({ ...published, safetyDecision: "PROCESSING" })
      .mockResolvedValueOnce({ ...published, visibility: "CONNECTIONS" });
    await runPostNotificationJobs();
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("recipient_cursor = :cursor"), expect.objectContaining({
      replacements: expect.objectContaining({ cursor: 0, delay: 60 })
    }));
    await runPostNotificationJobs();
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("DELETE FROM"), expect.anything());
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("pages approved community members, excludes the author and blocks, and opens the post", async () => {
    await runPostNotificationJobs();
    expect(mocks.findRecipients).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "APPROVED", community: "Community", id: { [Op.gt]: 0, [Op.ne]: 9 } },
      limit: 50
    }));
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      userId: 12, type: "POST_PUBLISHED", actionType: "OPEN_POST", actionTargetId: 11,
      dedupeKey: "post-published:11"
    }));
  });

  it("checkpoints complete chunks and keeps dedupe keys stable when a chunk is retried", async () => {
    const recipients = Array.from({ length: 21 }, (_, i) => ({ id: 20 + i }));
    mocks.findRecipients.mockResolvedValue(recipients);
    mocks.dispatch.mockImplementation(async ({ userId }) => {
      if (userId === 30) throw new Error("transient");
    });
    await runPostNotificationJobs();
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("SET recipient_cursor"), expect.objectContaining({
      replacements: expect.objectContaining({ cursor: 29, delay: 60 })
    }));
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ userId: 30, dedupeKey: "post-published:11" }));
  });

  it("skips a job claimed by another worker", async () => {
    mocks.query.mockResolvedValueOnce([job]).mockResolvedValueOnce([undefined, 0]);
    await runPostNotificationJobs();
    expect(mocks.findPost).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});

describe("official Story notifications", () => {
  it("notifies approved members across communities even when Feed notifications are off", async () => {
    vi.stubEnv("POST_NOTIFICATION", "N");
    mocks.findStory.mockResolvedValue({ id: 11, isOfficial: true, expiresAt: new Date(Date.now() + 100_000) });
    await runOfficialStoryNotificationJobs();
    expect(mocks.findRecipients).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "APPROVED", id: { [Op.gt]: 0 } }
    }));
    expect(mocks.dispatch).toHaveBeenCalledTimes(2);
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "OFFICIAL_STORY_PUBLISHED", actionType: "OPEN_OFFICIAL_STORY",
      actionTargetId: 11, dedupeKey: "official-story:11", force: true
    }));
  });

  it.each([
    { isOfficial: false, expiresAt: new Date(Date.now() + 100_000) },
    { isOfficial: true, expiresAt: new Date(0) }
  ])("skips non-official and expired stories", async (story) => {
    mocks.findStory.mockResolvedValue(story);
    await runOfficialStoryNotificationJobs();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("DELETE FROM official_story_notification_jobs"), expect.anything());
  });
});
