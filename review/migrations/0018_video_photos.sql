-- The Videos block can hold a still too (e.g. a current photo of someone's hair),
-- shown next to that person's clips, with an optional caption.
ALTER TABLE videos ADD COLUMN kind TEXT NOT NULL DEFAULT 'video';
ALTER TABLE videos ADD COLUMN caption TEXT;
