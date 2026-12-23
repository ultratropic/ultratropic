-- When access was last cut off: someone let in before this has to come in again.
-- Set when a password is set or changed, or a link is replaced. Null: never.
-- On a project it covers people let into the whole project; on an album, people
-- let into that album.
ALTER TABLE projects ADD COLUMN access_from INTEGER;
ALTER TABLE albums ADD COLUMN access_from INTEGER;
