-- Pictures inside a conversation, from either side.
--
-- Sending one is two steps: the image is uploaded first under a key the sender chooses
-- (`upload_key`), then the message names those keys. Until a message claims it a row has
-- no message_id — an upload whose message never came. Those go when the feedback does.
--
-- Separate from `attachments`, which are the screenshots of the feedback itself and are
-- numbered 0..n-1 per feedback.
CREATE TABLE message_attachments (
  id            TEXT PRIMARY KEY,
  feedback_id   TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  message_id    TEXT REFERENCES feedback_messages(id) ON DELETE CASCADE,
  -- Who uploaded it: user | admin. A message can only claim its own side's uploads.
  author        TEXT NOT NULL,
  -- Client-chosen and unique per thread, so a retried upload replaces rather than adds.
  upload_key    TEXT NOT NULL,
  -- Position inside its message.
  idx           INTEGER NOT NULL DEFAULT 0,
  r2_key        TEXT NOT NULL,
  content_type  TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_message_attachments_upload ON message_attachments(feedback_id, author, upload_key);
CREATE INDEX idx_message_attachments_message ON message_attachments(message_id, idx);
