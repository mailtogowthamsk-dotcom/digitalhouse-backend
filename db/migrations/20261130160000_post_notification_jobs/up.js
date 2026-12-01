"use strict";

async function up(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS post_notification_jobs (
      post_id INT UNSIGNED PRIMARY KEY,
      recipient_cursor INT UNSIGNED NOT NULL DEFAULT 0,
      available_at DATETIME(3) NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      lease_token CHAR(36) NULL,
      INDEX idx_post_notification_jobs_available (available_at, post_id)
    ) ENGINE=InnoDB
  `);
  const [columns] = await conn.query(
    "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='notifications' AND COLUMN_NAME='dedupe_key'"
  );
  if (!columns.length) {
    await conn.query("ALTER TABLE notifications ADD COLUMN dedupe_key VARCHAR(128) NULL");
  }
  const [indexes] = await conn.query(
    "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='notifications' AND INDEX_NAME='uq_notifications_user_dedupe'"
  );
  if (!indexes.length) {
    await conn.query("ALTER TABLE notifications ADD UNIQUE INDEX uq_notifications_user_dedupe (userId, dedupe_key), ALGORITHM=INPLACE, LOCK=NONE");
  }
}

module.exports = { up };
