import { Op, type Transaction } from "sequelize";
import { describe, expect, it, vi } from "vitest";
import { Notification } from "../../../src/models";
import { trimNotificationHistory } from "../../../src/services/NotificationRetention.service";

vi.mock("../../../src/models", () => ({
  Notification: { findOne: vi.fn(), destroy: vi.fn() },
  User: { findAll: vi.fn() }
}));

describe("notification storage cap", () => {
  it.each([100, 101, 130])("keeps the newest 100 out of %i rows", async (total) => {
    const transaction = { LOCK: { UPDATE: "UPDATE" } } as Transaction;
    const findOne = vi.mocked(Notification.findOne);
    const destroy = vi.mocked(Notification.destroy);
    destroy.mockClear();
    findOne.mockResolvedValue(total > 100 ? ({ id: total - 100 } as Notification) : null);

    await trimNotificationHistory(7, transaction);

    expect(findOne).toHaveBeenLastCalledWith({
      attributes: ["id"], where: { userId: 7 }, order: [["id", "DESC"]],
      offset: 100, lock: "UPDATE", transaction
    });
    if (total === 100) {
      expect(destroy).not.toHaveBeenCalled();
    } else {
      expect(destroy).toHaveBeenCalledWith({
        where: { userId: 7, id: { [Op.lte]: total - 100 } }, force: true, transaction
      });
    }
  });
});
