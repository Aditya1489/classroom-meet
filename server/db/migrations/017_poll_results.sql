-- Migration 017: keep each class poll's result after it ends.
-- The class poll runs on the media server. When one ends, the tutor's app saves its result into
-- polls / poll_options / poll_votes so the tutor can read it again, in the class and after it.
--   * polls.client_poll_id: the poll's id in the class; saving the same poll again updates it.
--   * poll_votes.voter_name: the name the person had in the class (guests have no users row).
--   * poll_votes.vote_order: the order the votes came in, as the class server listed them.
-- Additive only: existing rows keep NULL in both columns, and NULLs never collide in the unique index.

ALTER TABLE polls ADD COLUMN IF NOT EXISTS client_poll_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_polls_room_client_poll ON polls(room_code, client_poll_id);

ALTER TABLE poll_votes ADD COLUMN IF NOT EXISTS voter_name TEXT;
ALTER TABLE poll_votes ADD COLUMN IF NOT EXISTS vote_order INT;
