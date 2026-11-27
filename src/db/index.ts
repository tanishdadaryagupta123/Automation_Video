import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { paths } from "../config.js";

/**
 * A small index over the runs directory.
 *
 * Each run's manifest.json remains the source of truth for stage state; this
 * database exists for what a manifest cannot express -- an append-only record of
 * approval decisions over time -- plus a queryable index for the review page and
 * for the scheduling engine that comes later.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  run_id      TEXT PRIMARY KEY,
  topic       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  approval    TEXT NOT NULL DEFAULT 'pending',
  qc_status   TEXT,
  duration    REAL,
  video_path  TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id    TEXT NOT NULL,
  decision  TEXT NOT NULL,
  note      TEXT NOT NULL DEFAULT '',
  decided_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS approvals_run ON approvals(run_id, decided_at DESC);
`;

let db: DatabaseSync | null = null;

function connect(): DatabaseSync {
  if (db) return db;
  mkdirSync(paths.data, { recursive: true });
  db = new DatabaseSync(paths.db);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}

export interface RunRow {
  run_id: string;
  topic: string;
  created_at: string;
  updated_at: string;
  approval: string;
  qc_status: string | null;
  duration: number | null;
  video_path: string | null;
}

export interface UpsertRunInput {
  runId: string;
  topic: string;
  createdAt: string;
  updatedAt: string;
  approval: string;
  qcStatus?: string | null;
  duration?: number | null;
  videoPath?: string | null;
}

export function upsertRun(input: UpsertRunInput): void {
  connect()
    .prepare(
      `INSERT INTO runs (run_id, topic, created_at, updated_at, approval, qc_status, duration, video_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         topic = excluded.topic,
         updated_at = excluded.updated_at,
         approval = excluded.approval,
         qc_status = excluded.qc_status,
         duration = excluded.duration,
         video_path = excluded.video_path`,
    )
    .run(
      input.runId,
      input.topic,
      input.createdAt,
      input.updatedAt,
      input.approval,
      input.qcStatus ?? null,
      input.duration ?? null,
      input.videoPath ?? null,
    );
}

export function recordApproval(runId: string, decision: string, note = ""): void {
  const conn = connect();
  conn
    .prepare("INSERT INTO approvals (run_id, decision, note, decided_at) VALUES (?, ?, ?, ?)")
    .run(runId, decision, note, new Date().toISOString());
  conn.prepare("UPDATE runs SET approval = ?, updated_at = ? WHERE run_id = ?").run(
    decision,
    new Date().toISOString(),
    runId,
  );
}

export interface ApprovalRow {
  decision: string;
  note: string;
  decided_at: string;
}

export function approvalHistory(runId: string): ApprovalRow[] {
  return connect()
    .prepare("SELECT decision, note, decided_at FROM approvals WHERE run_id = ? ORDER BY decided_at DESC")
    .all(runId) as unknown as ApprovalRow[];
}
