import { type Database, transaction } from "../src/store.js";

/** Writes about `megabytes` MB of rows, which SQLite's default would checkpoint along the way. */
export function writeMegabytes(db: Database, megabytes: number): void {
  db.exec("CREATE TABLE IF NOT EXISTS ballast (body BLOB NOT NULL)");
  const insert = db.prepare("INSERT INTO ballast (body) VALUES (?)");
  for (let index = 0; index < megabytes * 256; index += 1) {
    transaction(db, () => insert.run(new Uint8Array(4000).fill(index % 251)));
  }
}

export function pragma(db: Database, name: string): unknown {
  return Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
}
