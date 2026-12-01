import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ChangeStore, capturePendingBaseline } from "../core/src/change-store";
import { workspaceKey } from "../core/src/store-backend";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rh-submit-"));

function pendingFiles(baseDir: string, ws: string): string[] {
  const dir = path.join(baseDir, "workspaces", workspaceKey(ws), "pending-baselines");
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

test("Copy-on-Write submitReview works without git: modify, add/delete lines, create, delete, and cleanup", async () => {
  const ws = tmp();
  const baseDir = tmp();
  fs.writeFileSync(path.join(ws, "a.txt"), "line 1\nline 2\nline 3\nline 4\n");
  fs.writeFileSync(path.join(ws, "obsolete.txt"), "bye\n");
  fs.writeFileSync(path.join(ws, "untouched.txt"), "human edit from yesterday\n");

  const store = new ChangeStore({ baseDir, mcpOnly: true });
  try {
    // Capture once before first edit; repeated captures before subsequent edits are no-ops.
    assert.equal(capturePendingBaseline(baseDir, ws, "a.txt"), true);
    fs.writeFileSync(path.join(ws, "a.txt"), "line 1\nline 2b\nline 2c\nline 3\nline 4\n");
    assert.equal(capturePendingBaseline(baseDir, ws, "a.txt"), false);
    fs.writeFileSync(path.join(ws, "a.txt"), "line 1\nline 2b\nline 2c\nline 3\nline 5\n");

    assert.equal(store.capturePendingBaseline(ws, "new.txt"), true);
    fs.writeFileSync(path.join(ws, "new.txt"), "hello\n");

    assert.equal(store.capturePendingBaseline(ws, "obsolete.txt"), true);
    fs.unlinkSync(path.join(ws, "obsolete.txt"));

    const sets = await store.submitReview(ws);
    assert.deepEqual(sets.map((s) => s.path).sort(), ["a.txt", "new.txt", "obsolete.txt"]);
    assert.equal(store.listChanges(ws).length, 3);

    // Resubmitting is idempotent: one row per file.
    await store.submitReview(ws);
    assert.equal(store.listChanges(ws).length, 3);

    // Rejecting modified file restores original pre-edit lines; rejecting new file deletes it;
    // rejecting deleted file restores it.
    store.reject(store.findChangeByPath(ws, "a.txt")!.id);
    assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "line 1\nline 2\nline 3\nline 4\n");

    store.reject(store.findChangeByPath(ws, "new.txt")!.id);
    assert.equal(fs.existsSync(path.join(ws, "new.txt")), false);

    store.reject(store.findChangeByPath(ws, "obsolete.txt")!.id);
    assert.equal(fs.readFileSync(path.join(ws, "obsolete.txt"), "utf8"), "bye\n");

    // All temporary baselines are deleted once resolved: zero leftover disk bloat.
    assert.deepEqual(pendingFiles(baseDir, ws), []);
  } finally {
    store.dispose();
  }
});

test("multi-turn agents with partial accept/reject never resurrect accepted files and diff against accepted state", async () => {
  const ws = tmp();
  const baseDir = tmp();
  fs.writeFileSync(path.join(ws, "app.ts"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
  fs.writeFileSync(path.join(ws, "other.ts"), "orig\n");

  const store = new ChangeStore({ baseDir, mcpOnly: true });
  try {
    // Turn 1: Agent 1 modifies two separate regions of app.ts (2 hunks).
    store.capturePendingBaseline(ws, "app.ts");
    fs.writeFileSync(path.join(ws, "app.ts"), "1\nTWO\n3\n4\n5\n6\n7\n8\nNINE\n10\n");
    const turn1 = await store.submitReview(ws);
    assert.equal(turn1.length, 1);
    assert.equal(turn1[0].hunks.length, 2);

    // User accepts Hunk 1, rejects Hunk 2.
    store.accept(turn1[0].id, [turn1[0].hunks[0].id]);
    store.reject(turn1[0].id, [turn1[0].hunks[1].id]);
    const afterTurn1 = "1\nTWO\n3\n4\n5\n6\n7\n8\n9\n10\n";
    assert.equal(fs.readFileSync(path.join(ws, "app.ts"), "utf8"), afterTurn1);
    assert.deepEqual(pendingFiles(baseDir, ws), []);

    // Turn 2: Agent 2 edits only other.ts -> app.ts must NOT reappear.
    store.capturePendingBaseline(ws, "other.ts");
    fs.writeFileSync(path.join(ws, "other.ts"), "updated\n");
    const turn2 = await store.submitReview(ws);
    assert.deepEqual(turn2.map((s) => s.path), ["other.ts"]);
    store.accept(turn2[0].id);

    // Turn 3: Agent 3 edits app.ts again -> diff is only against afterTurn1; reject restores afterTurn1.
    store.capturePendingBaseline(ws, "app.ts");
    fs.writeFileSync(path.join(ws, "app.ts"), `${afterTurn1}11\n`);
    const turn3 = await store.submitReview(ws);
    assert.equal(turn3.length, 1);
    assert.equal(turn3[0].hunks.length, 1);
    assert.deepEqual(turn3[0].hunks[0].newLines, ["11"]);

    store.reject(turn3[0].id);
    assert.equal(fs.readFileSync(path.join(ws, "app.ts"), "utf8"), afterTurn1);
    assert.deepEqual(pendingFiles(baseDir, ws), []);
  } finally {
    store.dispose();
  }
});

test("self-reverted edits drop pending baseline cleanly on submitReview", async () => {
  const ws = tmp();
  const baseDir = tmp();
  fs.writeFileSync(path.join(ws, "a.txt"), "same\n");
  const store = new ChangeStore({ baseDir, mcpOnly: true });
  try {
    store.capturePendingBaseline(ws, "a.txt");
    fs.writeFileSync(path.join(ws, "a.txt"), "temp\n");
    fs.writeFileSync(path.join(ws, "a.txt"), "same\n");
    const sets = await store.submitReview(ws);
    assert.deepEqual(sets, []);
    assert.deepEqual(pendingFiles(baseDir, ws), []);
  } finally {
    store.dispose();
  }
});
