import { DurableObject } from "cloudflare:workers";

// Click counts. One object per workspace. KV is not used for this because it
// allows only 1,000 writes a day on the free plan.
export class LinkStats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS clicks (code TEXT PRIMARY KEY, n INTEGER NOT NULL, last INTEGER NOT NULL)");
  }
  hit(code) {
    this.sql.exec(
      "INSERT INTO clicks VALUES (?, 1, ?) ON CONFLICT(code) DO UPDATE SET n = n + 1, last = excluded.last",
      code, Date.now(),
    );
  }
  all() {
    return Object.fromEntries(
      this.sql.exec("SELECT code, n, last FROM clicks").toArray().map((r) => [r.code, { clicks: r.n, last: r.last }]),
    );
  }
  remove(code) {
    this.sql.exec("DELETE FROM clicks WHERE code = ?", code);
  }
  clear() {
    this.sql.exec("DELETE FROM clicks");
  }
}
