CREATE TABLE IF NOT EXISTS official_story_notification_jobs (
  story_id INT UNSIGNED PRIMARY KEY,
  recipient_cursor INT UNSIGNED NOT NULL DEFAULT 0,
  available_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  lease_token CHAR(36) NULL,
  INDEX idx_story_notification_jobs_available (available_at, story_id)
) ENGINE=InnoDB;
