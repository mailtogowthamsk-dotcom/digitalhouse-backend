"use strict";

async function up(conn) {
  const [columns] = await conn.query(
    "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'post_share_links' AND COLUMN_NAME = 'external_thumbnail_enabled'"
  );
  if (columns.length === 0) {
    await conn.query("ALTER TABLE post_share_links ADD COLUMN external_thumbnail_enabled TINYINT(1) NOT NULL DEFAULT 0");
  }
}

module.exports = { up };
