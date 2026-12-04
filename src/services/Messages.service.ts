import { Op, QueryTypes } from "sequelize";
import { sequelize } from "../config/db";
import { Message, MessageThreadPreference, Post, User } from "../models";
import { getPost } from "./Post.service";
import { toPublicUrlIfR2 } from "../utils/r2Client";
import { isOnline } from "../realtime/presence";
import { revealPresenceBatch } from "./LastSeen.service";
import {
  emitMessageEvents,
  emitMessageRead,
  emitMessageDeleted,
  emitConversationDeleted
} from "../realtime/messageEvents";
import { scheduleMessagePush, cancelMessagePush } from "../realtime/messagePushQueue";
import { getBlockedUserIds } from "./MatrimonySafety.service";
import {
  assertCanSendMessage,
  assertCanViewHistory,
  getMessageAccess,
  getMessageAccessMap,
  type ChatLane,
  type MessageAccessDto
} from "./MessagePermission.service";
import {
  getArchivedThreadUserIds,
  getLeftThreadUserIds,
  getThreadPreferencesMap
} from "./ThreadPreference.service";

export type ThreadDto = {
  otherUser: { id: number; name: string; profileImage: string | null; online: boolean };
  chatLanes: ChatLane[];
  primaryLane: ChatLane | null;
  /**
   * Whether new messages may be sent. `chatLanes` cannot answer this: a
   * read-only matrimony thread still reports a "matrimony" lane so history
   * stays visible.
   */
  canSend: boolean;
  muted: boolean;
  archived: boolean;
  left: boolean;
  lastMessage: {
    id: number;
    senderId: number;
    recipientId: number;
    body: string;
    createdAt: string;
    deliveredAt: string | null;
    readAt: string | null;
  } | null;
  unreadCount: number;
};

export type SharedPostPreviewDto = {
  id: number;
  title: string;
  postType: string;
  jobCompany: string | null;
  jobLocation: string | null;
  marketplaceIntent: string | null;
  marketplacePrice: number | null;
  marketplaceNegotiable: boolean | null;
  marketplaceCategory: string | null;
  marketplaceDistrict: string | null;
  helpCategory: string | null;
  helpUrgency: string | null;
  helpLocation: string | null;
};

export type MessageDto = {
  id: number;
  senderId: number;
  recipientId: number;
  body: string;
  sharedPostId: number | null;
  sharedStoryId: number | null;
  sharedPost?: SharedPostPreviewDto | null;
  clientId: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  createdAt: string;
};

export type MessageDeleteScope = "everyone" | "me";

export type MessageDeleteResult = {
  messageId: number;
  conversationPeerId: number;
  deleteScope: MessageDeleteScope;
  deletedAt: string;
};

export type ConversationDeleteResult = {
  otherUserId: number;
  deletedMessageCount: number;
  deletedPreferenceCount: number;
  deletedAt: string;
};

function httpErr(message: string, status: number, code?: string): Error {
  return Object.assign(new Error(message), { status, code });
}

/** SQL fragment: message still visible to :me */
const VISIBLE_TO_ME_SQL = `
  deleted_for_everyone_at IS NULL
  AND NOT (senderId = :me AND deleted_for_sender_at IS NOT NULL)
  AND NOT (recipientId = :me AND deleted_for_recipient_at IS NOT NULL)
`;

const SHARED_POST_FALLBACK_BODY = "Shared a post with you";

function toMessageDto(m: Message): MessageDto {
  return {
    id: m.id,
    senderId: m.senderId,
    recipientId: m.recipientId,
    body: m.body,
    sharedPostId: (m as any).sharedPostId ?? null,
    sharedStoryId: (m as any).sharedStoryId ?? null,
    clientId: (m as any).clientId ?? null,
    deliveredAt: (m as any).deliveredAt ? (m as any).deliveredAt.toISOString() : null,
    readAt: m.readAt ? m.readAt.toISOString() : null,
    createdAt: m.createdAt.toISOString()
  };
}

function toSharedPostPreview(post: Post): SharedPostPreviewDto {
  return {
    id: post.id,
    title: post.title,
    postType: String(post.postType),
    jobCompany: post.jobCompany ?? null,
    jobLocation: post.jobLocation ?? null,
    marketplaceIntent: post.marketplaceIntent ?? null,
    marketplacePrice: post.marketplacePrice ?? null,
    marketplaceNegotiable: post.marketplaceNegotiable ?? null,
    marketplaceCategory: post.marketplaceCategory ?? null,
    marketplaceDistrict: post.marketplaceDistrict ?? null,
    helpCategory: post.helpCategory ?? null,
    helpUrgency: post.helpUrgency ?? null,
    helpLocation: post.helpLocation ?? null
  };
}

async function resolveShareablePostId(viewerId: number, postId: number): Promise<number> {
  try {
    await getPost(viewerId, postId);
  } catch {
    throw httpErr("You cannot share this post", 403, "POST_NOT_SHAREABLE");
  }
  const post = await Post.findByPk(postId, { attributes: ["id", "originalPostId"] });
  if (!post) throw httpErr("Post not found", 404, "POST_NOT_FOUND");
  return post.originalPostId ?? post.id;
}

async function withSharedPostPreviews(messages: MessageDto[]): Promise<MessageDto[]> {
  const ids = [
    ...new Set(
      messages
        .map((m) => (m.sharedPostId != null ? Number(m.sharedPostId) : 0))
        .filter((id) => id > 0)
    )
  ];
  if (ids.length === 0) return messages;
  const posts = await Post.findAll({
    where: { id: ids },
    attributes: [
      "id",
      "title",
      "postType",
      "jobCompany",
      "jobLocation",
      "marketplaceIntent",
      "marketplacePrice",
      "marketplaceNegotiable",
      "marketplaceCategory",
      "marketplaceDistrict",
      "helpCategory",
      "helpUrgency",
      "helpLocation"
    ]
  });
  const byId = new Map(posts.map((p) => [p.id, p]));
  return messages.map((m) => {
    if (m.sharedPostId == null) return m;
    const post = byId.get(Number(m.sharedPostId));
    if (!post) return m;
    return { ...m, sharedPost: toSharedPostPreview(post) };
  });
}

export async function listThreads(
  userId: number,
  opts?: {
    includeArchived?: boolean;
    archivedOnly?: boolean;
    /** Page size (default 25, max 50). */
    limit?: number;
    /** Exclusive: return threads whose last message id is older than this. */
    cursorId?: number;
  }
): Promise<{ threads: ThreadDto[]; nextCursorId: number | null }> {
  const pageSize = Math.min(Math.max(Number(opts?.limit) || 25, 10), 50);
  const includeArchived = opts?.includeArchived === true;
  const archivedOnly = opts?.archivedOnly === true;

  const [blockedIds, leftIds, archivedIds] = await Promise.all([
    getBlockedUserIds(userId),
    getLeftThreadUserIds(userId),
    getArchivedThreadUserIds(userId)
  ]);
  const excludedIds = new Set([userId, ...blockedIds]);
  if (!archivedOnly && !includeArchived) {
    for (const id of [...leftIds, ...archivedIds]) excludedIds.add(id);
  }
  const archivedFilter = archivedOnly
    ? "AND IF(senderId = :me, recipientId, senderId) IN (:archivedIds)"
    : "";
  const out: ThreadDto[] = [];
  let cursorId =
    opts?.cursorId != null && Number.isFinite(opts.cursorId) && opts.cursorId > 0
      ? Number(opts.cursorId)
      : null;
  let nextCursorId: number | null = null;
  let guard = 0;

  // Filter hidden peers before paging so the cursor covers all visible chats.
  while (out.length < pageSize && guard < 4) {
    guard += 1;
    const fetchSize = pageSize - out.length + 1;
    const rows = await sequelize.query<
      { otherUserId: number; lastMessageId: number; unreadCount: number }
    >(
      `
      SELECT
        IF(senderId = :me, recipientId, senderId) AS otherUserId,
        MAX(id) AS lastMessageId,
        SUM(CASE
          WHEN recipientId = :me AND readAt IS NULL
            AND deleted_for_everyone_at IS NULL
            AND deleted_for_recipient_at IS NULL
          THEN 1 ELSE 0 END) AS unreadCount
      FROM messages
      WHERE (senderId = :me OR recipientId = :me)
        AND (${VISIBLE_TO_ME_SQL.replace(/\n/g, " ")})
        AND IF(senderId = :me, recipientId, senderId) NOT IN (:excludedIds)
        ${archivedFilter}
      GROUP BY otherUserId
      HAVING (:cursorId IS NULL OR MAX(id) < :cursorId)
      ORDER BY MAX(id) DESC
      LIMIT ${fetchSize}
      `,
      {
        type: QueryTypes.SELECT,
        replacements: {
          me: userId,
          cursorId,
          excludedIds: [...excludedIds],
          ...(archivedOnly ? { archivedIds: [0, ...archivedIds] } : {})
        }
      }
    );

    if (rows.length === 0) {
      nextCursorId = null;
      break;
    }

    const batchLastId = Number(rows[rows.length - 1].lastMessageId);
    const otherUserIds = rows.map((row) => Number(row.otherUserId));
    const lastMessageIds = rows.map((row) => Number(row.lastMessageId));

    const [users, lastMessages] = await Promise.all([
      User.findAll({
        where: { id: { [Op.in]: otherUserIds } },
        attributes: ["id", "fullName", "profilePhoto"]
      }),
      Message.findAll({ where: { id: { [Op.in]: lastMessageIds } } })
    ]);

    const usersById = new Map<number, User>(users.map((u) => [u.id, u]));
    const lastById = new Map<number, Message>(lastMessages.map((m) => [m.id, m]));
    const accessMap = await getMessageAccessMap(userId, otherUserIds);
    const prefMap = await getThreadPreferencesMap(userId, otherUserIds);

    const publicProfilePhotos = new Map<number, string | null>();
    await Promise.all(
      users.map(async (u) => {
        if (!u.profilePhoto) {
          publicProfilePhotos.set(u.id, null);
          return;
        }
        publicProfilePhotos.set(u.id, await toPublicUrlIfR2(u.profilePhoto));
      })
    );

    for (const r of rows) {
      if (out.length >= pageSize) break;
      const otherUserId = Number(r.otherUserId);
      if (leftIds.has(otherUserId) && !archivedOnly && !includeArchived) continue;
      const pref = prefMap.get(otherUserId);
      const isArchived = pref?.archived ?? archivedIds.has(otherUserId);
      if (archivedOnly) {
        if (!isArchived) continue;
      } else if (isArchived && !includeArchived) {
        continue;
      }
      const unreadCount = Number(r.unreadCount ?? 0);
      const u = usersById.get(otherUserId);
      const lm = lastById.get(Number(r.lastMessageId)) ?? null;
      const access = accessMap.get(otherUserId);
      const profileImage = publicProfilePhotos.get(otherUserId) ?? null;

      out.push({
        otherUser: {
          id: otherUserId,
          name: u?.fullName ?? "Unknown",
          profileImage,
          online: false // filled below via batch presence
        },
        chatLanes: access?.chatLanes ?? [],
        primaryLane: access?.primaryLane ?? null,
        canSend: access?.allowed ?? false,
        muted: pref?.muted ?? false,
        archived: isArchived,
        left: leftIds.has(otherUserId),
        lastMessage: lm
          ? {
              id: lm.id,
              senderId: lm.senderId,
              recipientId: lm.recipientId,
              body: lm.body,
              createdAt: lm.createdAt.toISOString(),
              deliveredAt: (lm as any).deliveredAt ? (lm as any).deliveredAt.toISOString() : null,
              readAt: lm.readAt ? lm.readAt.toISOString() : null
            }
          : null,
        unreadCount
      });
    }

    if (out.length >= pageSize) {
      const last = out[out.length - 1]!;
      const lastId = last.lastMessage?.id ?? batchLastId;
      nextCursorId = rows.length < fetchSize && lastId === batchLastId ? null : lastId;
      break;
    }

    if (rows.length < fetchSize) {
      nextCursorId = null;
      break;
    }
    cursorId = batchLastId;
    nextCursorId = cursorId;
  }

  if (out.length > 0) {
    const presenceByUser = await revealPresenceBatch(
      userId,
      out.map((t) => t.otherUser.id)
    );
    for (const t of out) {
      t.otherUser.online = presenceByUser[String(t.otherUser.id)]?.online === true;
    }
  }

  return { threads: out, nextCursorId };
}

export async function getHistory(
  me: number,
  otherUserId: number,
  limit: number,
  cursorId?: number
): Promise<{ messages: MessageDto[]; nextCursorId: number | null }> {
  await assertCanViewHistory(me, otherUserId);

  const where: any = {
    deletedForEveryoneAt: null,
    [Op.or]: [
      { senderId: me, recipientId: otherUserId, deletedForSenderAt: null },
      { senderId: otherUserId, recipientId: me, deletedForRecipientAt: null }
    ]
  };

  if (cursorId) where.id = { [Op.lt]: cursorId };

  const rows = await Message.findAll({
    where,
    order: [["id", "DESC"]],
    limit
  });

  // Capture oldest id BEFORE reverse — that is the cursor for the next older page.
  const nextCursorId = rows.length === limit ? Number(rows[rows.length - 1]!.id) : null;
  const messages = await withSharedPostPreviews(
    rows.slice().reverse().map(toMessageDto)
  );
  return { messages, nextCursorId };
}

/**
 * WhatsApp-style delete.
 * Sender → delete for everyone (server decides; client cannot override).
 * Non-sender participant → delete for me only.
 */
export async function deleteMessage(
  me: number,
  messageId: number
): Promise<MessageDeleteResult> {
  const msg = await Message.findByPk(messageId);
  if (!msg) throw httpErr("Message not found", 404, "MESSAGE_NOT_FOUND");

  const isSender = msg.senderId === me;
  const isRecipient = msg.recipientId === me;
  if (!isSender && !isRecipient) {
    throw httpErr("Not a participant in this conversation", 403, "NOT_PARTICIPANT");
  }

  const peerId = isSender ? msg.recipientId : msg.senderId;
  const now = new Date();
  const deletedAt = now.toISOString();

  // Already gone for everyone — idempotent success for both parties.
  if (msg.deletedForEveryoneAt) {
    return {
      messageId: msg.id,
      conversationPeerId: peerId,
      deleteScope: "everyone",
      deletedAt: msg.deletedForEveryoneAt.toISOString()
    };
  }

  if (isSender) {
    // Delete for everyone — never trust a client flag.
    await msg.update({
      deletedForEveryoneAt: now,
      deletedBy: me
    } as any);
    cancelMessagePush(msg.id);
    const result: MessageDeleteResult = {
      messageId: msg.id,
      conversationPeerId: peerId,
      deleteScope: "everyone",
      deletedAt
    };
    emitMessageDeleted({
      messageId: msg.id,
      senderId: msg.senderId,
      recipientId: msg.recipientId,
      deleteScope: "everyone",
      deletedAt
    });
    return result;
  }

  // Receiver: delete for me only
  if (msg.deletedForRecipientAt) {
    return {
      messageId: msg.id,
      conversationPeerId: peerId,
      deleteScope: "me",
      deletedAt: msg.deletedForRecipientAt.toISOString()
    };
  }

  await msg.update({ deletedForRecipientAt: now } as any);
  const result: MessageDeleteResult = {
    messageId: msg.id,
    conversationPeerId: peerId,
    deleteScope: "me",
    deletedAt
  };
  emitMessageDeleted({
    messageId: msg.id,
    senderId: msg.senderId,
    recipientId: msg.recipientId,
    deleteScope: "me",
    deletedForUserId: me,
    deletedAt
  });
  return result;
}

export async function sendMessage(
  senderId: number,
  recipientId: number,
  body: string,
  clientId?: string,
  sharedPostId?: number | null
): Promise<MessageDto> {
  const recipient = await User.findByPk(recipientId, { attributes: ["id", "status"] });
  if (!recipient || recipient.status !== "APPROVED") throw new Error("Recipient not found");
  if (recipientId === senderId) throw new Error("Invalid recipient");

  await assertCanSendMessage(senderId, recipientId);

  const requestedShareId =
    sharedPostId != null && Number.isFinite(Number(sharedPostId)) && Number(sharedPostId) > 0
      ? Number(sharedPostId)
      : null;
  const resolvedShareId = requestedShareId
    ? await resolveShareablePostId(senderId, requestedShareId)
    : null;

  const trimmed = (body ?? "").trim();
  const persistedBody = trimmed || (resolvedShareId ? SHARED_POST_FALLBACK_BODY : "");
  if (!persistedBody) throw httpErr("Message cannot be empty", 400);

  // deliveredAt stays null until the recipient device acks `message:new`.
  // Stamping it from `isOnline` reported "delivered" for sockets that were
  // already dead, which is exactly when the message needed a push instead.
  const msg = await Message.create({
    senderId,
    recipientId,
    body: persistedBody,
    sharedPostId: resolvedShareId,
    clientId: (clientId ?? "").trim() || null,
    deliveredAt: null,
    readAt: null
  } as any);

  const [dto] = await withSharedPostPreviews([toMessageDto(msg)]);
  emitMessageEvents(dto);

  scheduleMessagePush({
    messageId: msg.id,
    recipientId,
    senderId,
    body: persistedBody
  });

  return dto;
}

export async function markRead(me: number, otherUserId: number): Promise<{ readAt: string }> {
  const now = new Date();
  // A read message is necessarily delivered; backfill it so the sender can
  // never see a blue tick on a message still marked undelivered.
  const [updated] = await Message.update(
    { readAt: now, deliveredAt: sequelize.fn("COALESCE", sequelize.col("deliveredAt"), now) } as any,
    {
      where: {
        senderId: otherUserId,
        recipientId: me,
        readAt: null,
        deletedForEveryoneAt: null,
        deletedForRecipientAt: null
      }
    }
  );
  const readAt = now.toISOString();
  // Always emit, including on a no-op re-read: a sender that missed the first
  // event (reconnect, backgrounded app) has no other way to correct its ticks.
  emitMessageRead(me, otherUserId, readAt);
  return { readAt };
}

export async function unreadCount(me: number): Promise<number> {
  return Message.count({
    distinct: true,
    col: "senderId",
    where: {
      recipientId: me,
      readAt: null,
      deletedForEveryoneAt: null,
      deletedForRecipientAt: null
    }
  });
}

export async function messageAccess(
  me: number,
  otherUserId: number
): Promise<MessageAccessDto> {
  return getMessageAccess(me, otherUserId);
}

export async function updateThreadPreference(
  me: number,
  otherUserId: number,
  patch: { muted?: boolean; archived?: boolean; left?: boolean }
) {
  const { updateThreadPreference: updatePref } = await import("./ThreadPreference.service");
  return updatePref(me, otherUserId, patch);
}

/** Peer-scoped preference — Chat uses this instead of loading the full inbox. */
export async function getThreadPreference(me: number, otherUserId: number) {
  const { getThreadPreference: getPref } = await import("./ThreadPreference.service");
  const pref = await getPref(me, otherUserId);
  return (
    pref ?? {
      otherUserId,
      muted: false,
      archived: false,
      leftAt: null as string | null
    }
  );
}

/**
 * Permanently delete the conversation between `me` and `otherUserId` from the DB.
 *
 * Hard-deletes shared `messages` for this pair and both users' thread preferences.
 * Does NOT touch connections, blocks, profiles, or matrimony relationship tables.
 */
export async function deleteConversation(
  me: number,
  otherUserId: number
): Promise<ConversationDeleteResult> {
  if (!Number.isFinite(otherUserId) || otherUserId < 1 || otherUserId === me) {
    throw httpErr("Invalid user", 400, "INVALID_USER");
  }

  const deletedAt = new Date();
  const pairWhere = {
    [Op.or]: [
      { senderId: me, recipientId: otherUserId },
      { senderId: otherUserId, recipientId: me }
    ]
  };

  const result = await sequelize.transaction(async (transaction) => {
    const messageIds = (
      await Message.findAll({
        where: pairWhere,
        attributes: ["id"],
        transaction
      })
    ).map((m) => m.id);

    for (const id of messageIds) {
      cancelMessagePush(id);
    }

    const deletedMessageCount = await Message.destroy({
      where: pairWhere,
      transaction
    });

    // Chat metadata only for this pair — not connections.
    const deletedPreferenceCount = await MessageThreadPreference.destroy({
      where: {
        [Op.or]: [
          { userId: me, otherUserId },
          { userId: otherUserId, otherUserId: me }
        ]
      },
      transaction
    });

    return { deletedMessageCount, deletedPreferenceCount };
  });

  emitConversationDeleted({
    deletedByUserId: me,
    otherUserId,
    deletedAt: deletedAt.toISOString()
  });

  return {
    otherUserId,
    deletedMessageCount: result.deletedMessageCount,
    deletedPreferenceCount: result.deletedPreferenceCount,
    deletedAt: deletedAt.toISOString()
  };
}

export const messagesService = {
  listThreads,
  getHistory,
  sendMessage,
  deleteMessage,
  deleteConversation,
  markRead,
  unreadCount,
  messageAccess,
  updateThreadPreference,
  getThreadPreference
};

