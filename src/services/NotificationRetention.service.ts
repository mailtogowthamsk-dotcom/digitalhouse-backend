import { Op, type Transaction } from "sequelize";
import { Notification, User } from "../models";

export const MAX_NOTIFICATIONS_PER_USER = 100;

// All inbox writers lock recipients before touching notification rows.
export async function lockNotificationRecipients(userIds: number[], transaction: Transaction) {
  return User.findAll({
    attributes: ["id"],
    where: { id: { [Op.in]: userIds } },
    order: [["id", "ASC"]],
    lock: transaction.LOCK.UPDATE,
    transaction
  });
}

/** Retain the newest inserts, including read and soft-deleted rows in the storage cap. */
export async function trimNotificationHistory(userId: number, transaction: Transaction) {
  const cutoff = await Notification.findOne({
    attributes: ["id"],
    where: { userId },
    order: [["id", "DESC"]],
    offset: MAX_NOTIFICATIONS_PER_USER,
    lock: transaction.LOCK.UPDATE,
    transaction
  });
  if (cutoff) {
    await Notification.destroy({
      where: { userId, id: { [Op.lte]: cutoff.id } },
      force: true,
      transaction
    });
  }
}
