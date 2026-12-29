import { DurableObject } from "cloudflare:workers";

// Click counts. One object per workspace. KV is not used for this because it
// allows only 1,000 writes a day on the free plan. One extra object, "@reports",
// holds the links people have reported.
export class LinkStats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS clicks (code TEXT PRIMARY KEY, n INTEGER NOT NULL, last INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS reports (link TEXT PRIMARY KEY, n INTEGER NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, last INTEGER NOT NULL)");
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
  /** Takes over the counts of a renamed workspace. */
  load(rows) {
    for (const [code, { clicks, last }] of Object.entries(rows))
      this.sql.exec("INSERT OR REPLACE INTO clicks VALUES (?, ?, ?)", code, clicks, last);
  }
  clear() {
    this.sql.exec("DELETE FROM clicks");
  }

  // Reports: one row per link, keeping the latest reason.
  report(link, reason, details) {
    const full = this.reportCount() >= 1000;
    if (full && !this.sql.exec("SELECT 1 FROM reports WHERE link = ?", link).toArray().length) return;
    this.sql.exec(
      `INSERT INTO reports VALUES (?, 1, ?, ?, ?) ON CONFLICT(link) DO UPDATE SET n = n + 1, reason = excluded.reason,
       details = CASE WHEN excluded.details = '' THEN details ELSE excluded.details END, last = excluded.last`,
      link, reason, details, Date.now(),
    );
  }
  reports() {
    return this.sql.exec("SELECT link, n AS count, reason, details, last FROM reports ORDER BY last DESC").toArray();
  }
  reportCount() {
    return this.sql.exec("SELECT COUNT(*) AS n FROM reports").one().n;
  }
  /** Points reports at the new address of a renamed user's links. */
  moveReports(from, to) {
    this.sql.exec("UPDATE OR REPLACE reports SET link = ? || substr(link, ?) WHERE substr(link, 1, ?) = ?", `${to}/`, from.length + 2, from.length + 1, `${from}/`);
  }
  dismiss(link) {
    this.sql.exec("DELETE FROM reports WHERE link = ?", link);
  }
}
