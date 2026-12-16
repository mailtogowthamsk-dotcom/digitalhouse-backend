CREATE TABLE IF NOT EXISTS post_share_links (
  post_id INT UNSIGNED NOT NULL PRIMARY KEY,
  code CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  UNIQUE KEY uq_post_share_links_code (code),
  CONSTRAINT fk_post_share_links_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
) ENGINE=InnoDB;
