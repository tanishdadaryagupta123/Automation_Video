import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { paths } from "../config.js";
import { listRuns, loadRun, type Manifest } from "../pipeline/runner.js";
import { approvalHistory, recordApproval, upsertRun } from "../db/index.js";
import { writeJson } from "../util/fs.js";
import { logger } from "../util/log.js";
import type { AssembleResult, QcResult } from "../types.js";

const log = logger("review");
const here = dirname(fileURLToPath(import.meta.url));

/**
 * Run ids are generated as <date>-<time>-<slug>. Validating against that shape
 * keeps a crafted id from escaping the runs directory when it is joined onto a
 * path.
 */
const RUN_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,60}$/;

const app = express();
app.use(express.json({ limit: "256kb" }));

// Generated media. express.static resolves within this root and rejects
// traversal, so run files are safe to expose directly.
app.use("/files", express.static(paths.runs, { index: false, dotfiles: "deny" }));
app.use(express.static(join(here, "public")));

app.get("/api/runs", async (_req, res) => {
  const runs = await listRuns(50);
  res.json(
    runs.map((m) => ({
      runId: m.runId,
      topic: m.topic,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      approval: m.approval,
      stages: Object.fromEntries(
        Object.entries(m.stages).map(([name, rec]) => [name, rec.status]),
      ),
      failed: Object.entries(m.stages)
        .filter(([, rec]) => rec.status === "failed")
        .map(([name]) => name),
    })),
  );
});

app.get("/api/runs/:id", async (req, res) => {
  const id = req.params.id;
  if (!RUN_ID.test(id)) {
    res.status(400).json({ error: "invalid run id" });
    return;
  }

  try {
    const { manifest, bag } = await loadRun(id);
    syncIndex(manifest, bag);
    res.json({ manifest, stages: bag, approvals: approvalHistory(id) });
  } catch (err) {
    log.warn(`could not load ${id}: ${describe(err)}`);
    res.status(404).json({ error: "run not found" });
  }
});

app.post("/api/runs/:id/approval", async (req, res) => {
  const id = req.params.id;
  if (!RUN_ID.test(id)) {
    res.status(400).json({ error: "invalid run id" });
    return;
  }

  const decision = String((req.body as { decision?: unknown }).decision ?? "");
  const note = String((req.body as { note?: unknown }).note ?? "").slice(0, 500);

  if (decision !== "approved" && decision !== "rejected" && decision !== "pending") {
    res.status(400).json({ error: "decision must be approved, rejected or pending" });
    return;
  }

  try {
    const { manifest, bag } = await loadRun(id);
    manifest.approval = decision;
    manifest.updatedAt = new Date().toISOString();

    // The manifest stays the source of truth; the database keeps the history.
    await writeJson(join(paths.runs, id, "manifest.json"), manifest);
    syncIndex(manifest, bag);
    recordApproval(id, decision, note);

    log.info(`${id} -> ${decision}`);
    res.json({ ok: true, approval: decision, approvals: approvalHistory(id) });
  } catch (err) {
    log.error(`approval failed for ${id}: ${describe(err)}`);
    res.status(500).json({ error: describe(err) });
  }
});

/** Keep the SQLite index in step with whatever the manifest now says. */
function syncIndex(manifest: Manifest, bag: Record<string, unknown>): void {
  const render = bag["render"] as AssembleResult | undefined;
  const qc = bag["qc"] as QcResult | undefined;
  upsertRun({
    runId: manifest.runId,
    topic: manifest.topic,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
    approval: manifest.approval,
    qcStatus: qc?.status ?? null,
    duration: render?.durationSeconds ?? null,
    videoPath: render?.file ?? null,
  });
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const port = Number(process.env.PORT ?? 4321);
app.listen(port, () => {
  log.info(`review page ready at http://localhost:${port}`);
});
