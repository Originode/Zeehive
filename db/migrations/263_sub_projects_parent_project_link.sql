-- SUB-PROJECTS — a project can contain projects: the persisted parent link.
--
-- The console already had a NESTED onboarding path (232): inside a project, "new project" confines
-- the folder to the parent's repo_root and forces a git_behavior choice. But nothing was WRITTEN
-- down about WHICH project the new one belongs to, so after the dialog closed no row knew the child
-- had a parent. This migration adds that link: project.parent_project_id.
--
-- THE MODEL:
--   * parent_project_id NULL      → a top-level project (exactly as before this migration).
--   * parent_project_id = <uuid>  → a sub-project of that project.
--   * nesting is ANY DEPTH (a sub-project may itself have sub-projects).
--   * a project can never be its own parent, and no ancestor chain may loop (trigger below).
--   * the 232 pairing holds: a child MUST say how its repo joins the parent's git
--     (git_behavior IN submodule/subtree/main_repo); a top-level project has no parent git and
--     carries git_behavior NULL. Enforced server-side in createProject/updateProject.
--   * deleting a parent is REFUSED while it has children (ON DELETE RESTRICT; the server refuses
--     first with a sentence). A parent is never deleted out from under its children — re-parent
--     or remove the children explicitly.
--
-- WHY THE PAIRING CONSTRAINT IS "NOT VALID": before this migration a nested-onboarded project
-- carried git_behavior with no parent to point at (there was no column). Such a row is
-- grandfathered — validating the constraint would either fail the whole migration on a real
-- database or force us to discard a recorded choice. NOT VALID still ENFORCES every INSERT and
-- UPDATE from now on; only rows written before this migration are exempt.
--
-- THE ROOT WORK_NODE (191) IS DELIBERATELY NOT RE-GRAFTED: every project — parent or child — keeps
-- its own plan/plan_version whose single parentless root is its own project node. Hanging a child's
-- root under the parent's node is impossible there: work_node belongs to one plan_version, and
-- wn_one_root_per_version (166) plus migration 191's own TOTAL assertion require exactly one
-- parentless project node per version. The relation between projects lives HERE, on the project
-- row; the two workflow trees stay per-project. A project-level rollup across a parent and its
-- children is a separate model change, not a re-parenting.
--
-- FORWARD-ONLY, idempotent, additive.

ALTER TABLE project ADD COLUMN IF NOT EXISTS parent_project_id uuid
  REFERENCES project(id) ON DELETE RESTRICT;

-- A project cannot be its own parent.
ALTER TABLE project DROP CONSTRAINT IF EXISTS project_parent_not_self;
ALTER TABLE project ADD CONSTRAINT project_parent_not_self
  CHECK (parent_project_id IS NULL OR parent_project_id <> id);

-- The 232 pairing (see the header for why NOT VALID).
ALTER TABLE project DROP CONSTRAINT IF EXISTS project_parent_git_behavior_pairing;
ALTER TABLE project ADD CONSTRAINT project_parent_git_behavior_pairing
  CHECK ((parent_project_id IS NULL) = (git_behavior IS NULL)) NOT VALID;

-- NO CYCLES, at any depth. The server walks the chain and refuses with a sentence first; this is
-- the same rule where no API can be bypassed (a direct UPDATE), so a loop can never be stored.
CREATE OR REPLACE FUNCTION project_parent_no_cycle() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_parent uuid := NEW.parent_project_id;
  v_hops   int  := 0;
BEGIN
  WHILE v_parent IS NOT NULL LOOP
    IF v_parent = NEW.id THEN
      RAISE EXCEPTION 'sub-project cycle: project % cannot be its own ancestor', NEW.id;
    END IF;
    v_hops := v_hops + 1;
    -- A pre-existing loop (impossible through the app) must terminate the walk, not spin it.
    IF v_hops > 1000 THEN
      RAISE EXCEPTION 'sub-project chain from % exceeds 1000 hops — refusing', NEW.id;
    END IF;
    SELECT p.parent_project_id INTO v_parent FROM project p WHERE p.id = v_parent;
  END LOOP;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS project_parent_no_cycle ON project;
CREATE TRIGGER project_parent_no_cycle
  BEFORE INSERT OR UPDATE OF parent_project_id ON project
  FOR EACH ROW EXECUTE FUNCTION project_parent_no_cycle();

-- "children of a parent" is the list/selector's read and the delete guard's count.
CREATE INDEX IF NOT EXISTS project_parent_project_id_idx ON project (parent_project_id);
