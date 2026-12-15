-- Archived projects drop off the main project list into an Archive view.
-- Their links keep working; it's only where the owner finds them.
ALTER TABLE projects ADD COLUMN archived_at INTEGER;
