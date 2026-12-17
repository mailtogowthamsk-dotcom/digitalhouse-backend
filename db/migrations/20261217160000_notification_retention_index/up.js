"use strict";

async function up(conn) {
  const [indexes] = await conn.query(
    "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND INDEX_NAME = 'idx_notifications_user_id'"
  );
  if (!indexes.length) {
    await conn.query(
      "ALTER TABLE notifications ADD INDEX idx_notifications_user_id (userId, id), ALGORITHM=INPLACE, LOCK=NONE"
    );
  }
}

module.exports = { up };
