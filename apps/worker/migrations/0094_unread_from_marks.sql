-- The message someone marked a room unread from (scope "workspace" in src/migrations.ts), kept with their
-- mark so the New line sits above it when they open the room again, though it may be their own, as a new
-- message never is. Reading the room clears it with the mark, and a mark a new message makes leaves it null.
ALTER TABLE memberships ADD COLUMN unread_from TEXT;
