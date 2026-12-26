import type { AuthorTurn, RoadSeed, WorkshopRelease } from "@gadgets/workshop-shared/dispatch";
import type { GadgetRecord } from "../storage-schema/overseer-storage";
import { buildSnapshotRelease, listReleaseFiles, validateReleaseObjects, type GitObjectMap } from "../blueprint-release";
import { decodeLooseObject, encodeLooseObject, gitObjectOid } from "../git-codec";
import { audience, check, type Scope, type WorkshopContext, type WorkshopDatabase, type WorkshopIntent } from "./contract";

export type Draft = {
  appId: string;
  ownerId: string;
  gadget: GadgetRecord & {commitId: string};
  revision: number;
  widgetId: string | null;
  status: "blank" | AuthorTurn["status"];
  previewAttempt?: string;
  preview?: {revision: number; networkId: string; roadRevision: number; visitId: string; visitRevision: number};
};

export type Publication = {
  release: WorkshopRelease;
  sourceRevision: number;
  sourceCommit: string;
  releaseCommit: string;
};

type Records = {
  draft: Draft;
  publication: Publication;
  road: {seed: RoadSeed; revision: number; ownerId: string};
};

const scopeOf = (ctx: Scope) => JSON.stringify(audience(ctx));

function read<T>(row: unknown): T {
  check(row && typeof row === "object" && "body" in row && typeof row.body === "string", "UNAVAILABLE");
  return JSON.parse(row.body);
}

/**
 * The local Workshop workspace keeps an append-only native history. The sole mutation of an
 * outbox record is a broker acknowledgement. No awaited network call holds a write transaction.
 */
export class WorkshopStore {
  constructor(private db: WorkshopDatabase) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workshop_history (
        seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, family TEXT NOT NULL,
        resource TEXT NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workshop_current ON workshop_history(scope,family,resource,seq DESC);
      CREATE TABLE IF NOT EXISTS workshop_turns (
        scope TEXT NOT NULL, app TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(scope,app,revision)
      );
      CREATE TABLE IF NOT EXISTS workshop_snapshots (
        scope TEXT NOT NULL, app TEXT NOT NULL, oid TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(scope,app,oid)
      );
      CREATE TABLE IF NOT EXISTS workshop_outbox (
        seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, type TEXT NOT NULL,
        resource TEXT NOT NULL, sequence INTEGER NOT NULL, body TEXT NOT NULL, accepted_at TEXT,
        UNIQUE(scope,type,resource,sequence)
      );
      CREATE INDEX IF NOT EXISTS workshop_pending ON workshop_outbox(scope,accepted_at,seq);
    `);
  }

  write<T>(commit: () => T): T {
    if (this.db.transactionSync) return this.db.transactionSync(commit);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = commit();
      check(!(result instanceof Promise), "UNAVAILABLE");
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  latest<T extends keyof Records>(ctx: Scope, family: T, id: string): Records[T] | null {
    const row = this.db.prepare(`SELECT body FROM workshop_history WHERE scope=? AND family=?
      AND resource=? ORDER BY seq DESC LIMIT 1`).get(scopeOf(ctx), family, id);
    return row ? read<Records[T]>(row) : null;
  }

  current<T extends "draft" | "publication">(ctx: Scope, family: T, owner?: string): Records[T][] {
    const sql = `SELECT body FROM workshop_history WHERE seq IN (
      SELECT MAX(seq) FROM workshop_history WHERE scope=? AND family=?
      ${owner ? "AND owner=?" : ""} GROUP BY resource
    ) ORDER BY seq DESC`;
    return this.db.prepare(sql).all(scopeOf(ctx), family, ...(owner ? [owner] : []))
      .map(row => read<Records[T]>(row));
  }

  append<T extends keyof Records>(ctx: WorkshopContext, family: T, id: string, record: Records[T]): void {
    this.db.prepare(`INSERT INTO workshop_history(scope,family,resource,owner,body) VALUES(?,?,?,?,?)`)
      .run(scopeOf(ctx), family, id, ctx.principalId, JSON.stringify(record));
  }

  beginTurn(ctx: Scope, app: string, turn: AuthorTurn): void {
    this.db.prepare("INSERT INTO workshop_turns(scope,app,revision,body) VALUES(?,?,?,?)")
      .run(scopeOf(ctx), app, turn.revision, JSON.stringify(turn));
  }

  finishTurn(ctx: Scope, app: string, revision: number, problem: AuthorTurn["problem"]): void {
    const row = this.db.prepare("SELECT body FROM workshop_turns WHERE scope=? AND app=? AND revision=?")
      .get(scopeOf(ctx), app, revision);
    const turn = read<AuthorTurn>(row);
    check(turn.status === "generating", "CONFLICT");
    turn.status = problem ? "invalid" : "valid";
    turn.problem = problem;
    this.db.prepare("UPDATE workshop_turns SET body=? WHERE scope=? AND app=? AND revision=?")
      .run(JSON.stringify(turn), scopeOf(ctx), app, revision);
  }

  turns(ctx: Scope, app: string): AuthorTurn[] {
    return this.db.prepare(`SELECT body FROM workshop_turns WHERE scope=? AND app=?
      ORDER BY revision DESC LIMIT 40`).all(scopeOf(ctx), app).map(row => read<AuthorTurn>(row)).toReversed();
  }

  /** Store each draft or publication as a separate Workshop Blueprint snapshot without chat. */
  snapshot(ctx: Scope, app: string, files: Map<string, string>): string {
    const {commitId, objects} = buildSnapshotRelease(files);
    validateReleaseObjects(objects, commitId);
    const encoded = [...objects.values()].map(({type, payload}) =>
      Buffer.from(encodeLooseObject(type, payload)).toString("base64"));
    this.db.prepare(`INSERT INTO workshop_snapshots(scope,app,oid,body) VALUES(?,?,?,?)
      ON CONFLICT(scope,app,oid) DO NOTHING`).run(scopeOf(ctx), app, commitId, JSON.stringify(encoded));
    return commitId;
  }

  files(ctx: Scope, app: string, commitId: string): Map<string, string> {
    const row = this.db.prepare("SELECT body FROM workshop_snapshots WHERE scope=? AND app=? AND oid=?")
      .get(scopeOf(ctx), app, commitId);
    const objects: GitObjectMap = new Map();
    for (const encoded of read<string[]>(row)) {
      const object = decodeLooseObject(Buffer.from(encoded, "base64"));
      objects.set(gitObjectOid(object.type, object.payload), object);
    }
    validateReleaseObjects(objects, commitId);
    return listReleaseFiles(objects, commitId);
  }

  intent(ctx: WorkshopContext, type: WorkshopIntent["type"], resourceId: string, revision: number,
    sequence: number, digest: string): void {
    const eventId = crypto.randomUUID();
    const intent: WorkshopIntent = {
      scope: audience(ctx), type, digest,
      ref: {
        eventId, resourceId, revision, sequence, occurredAt: new Date().toISOString(),
        actorId: ctx.principalId, causationId: ctx.parentCallId ?? ctx.turnId, correlationId: ctx.turnId,
      },
    };
    this.db.prepare(`INSERT INTO workshop_outbox(scope,event_id,type,resource,sequence,body)
      VALUES(?,?,?,?,?,?)`).run(scopeOf(ctx), eventId, type, resourceId, sequence, JSON.stringify(intent));
  }

  pending(ctx: Scope): WorkshopIntent[] {
    return this.db.prepare(`SELECT body FROM workshop_outbox WHERE scope=? AND accepted_at IS NULL
      ORDER BY seq LIMIT 128`).all(scopeOf(ctx)).map(row => read<WorkshopIntent>(row));
  }

  delivered(ctx: Scope, eventId: string): void {
    const row = this.db.prepare(`UPDATE workshop_outbox SET accepted_at=COALESCE(accepted_at,?)
      WHERE scope=? AND event_id=? RETURNING event_id`).get(new Date().toISOString(), scopeOf(ctx), eventId);
    check(row, "NOT_FOUND");
  }
}
