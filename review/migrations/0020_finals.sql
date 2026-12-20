-- Final selects: one shared list per project that every signed-in reviewer (and
-- the owner) adds to and takes from. Separate from hearts, which are per person.
-- added_by records who put a frame in; the frame stays if that person is removed.
CREATE TABLE finals (
  image_id   TEXT PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  added_by   TEXT REFERENCES reviewers(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_finals_project ON finals(project_id);
