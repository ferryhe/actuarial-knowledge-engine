import { lstatSync, openSync, closeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDay } from "../../domains/climate/src/archive.ts";

export const dailyLimit = 500_000_000;
export const outputTokens = 256;
// Reserve the entire under-100K tier. The only submitted content is a single short text request.
export const reservation = 99_999 * 100 + outputTokens * 500;
const validCost = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= dailyLimit;

export function openBudget(path: string, initial?: number, now = Date.now) {
  const today = () => new Date(now()).toISOString().slice(0, 10);
  if (initial !== undefined) {
    if (!validCost(initial)) throw new Error("Invalid initial spend");
    closeSync(openSync(path, "wx", 0o600));
  }
  if (!lstatSync(path).isFile()) throw new Error("Budget file is unavailable");

  const db = new DatabaseSync(path, { timeout: 2000 });
  function transaction<T>(run: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  try {
    const journal = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (journal !== "delete") throw new Error("Unexpected budget journal");
    db.exec("PRAGMA synchronous = EXTRA");
    if (initial !== undefined)
      transaction(() => {
        db.exec(
          "CREATE TABLE state (id INTEGER PRIMARY KEY CHECK (id = 1), day TEXT NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0,1))) STRICT;" +
            "CREATE TABLE spend (day TEXT PRIMARY KEY, cost INTEGER NOT NULL CHECK(cost BETWEEN 0 AND 500000000)) STRICT;" +
            "CREATE TABLE pending (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL) STRICT;",
        );
        db.prepare("INSERT INTO state VALUES (1, ?, 0)").run(today());
        db.prepare("INSERT INTO spend VALUES (?, ?)").run(today(), initial);
      });

    if (db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok") {
      throw new Error("Budget integrity check failed");
    }
    const readState = db.prepare("SELECT day, blocked FROM state WHERE id = 1");
    const readSpend = db.prepare("SELECT cost FROM spend WHERE day = ?");
    const expireUnknown = db.prepare("DELETE FROM pending WHERE day < ?");
    const readPending = db.prepare("SELECT count(*) AS count, max(day) AS latest FROM pending");
    const advance = db.prepare("UPDATE state SET day = ? WHERE id = 1");
    const reserveRow = db.prepare("INSERT INTO pending(day) VALUES (?)");
    const readReservation = db.prepare("SELECT day FROM pending WHERE id = ?");
    const removeReservation = db.prepare("DELETE FROM pending WHERE id = ?");
    const spend = db.prepare(
      "INSERT INTO spend VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET cost = cost + excluded.cost",
    );
    function checkDay() {
      const day = today();
      const state = readState.get();
      if (!state || !isDay(state.day) || day < state.day || state.blocked !== 0) {
        throw new Error("Budget is blocked or clock moved backwards");
      }
      return day;
    }
    checkDay();

    return {
      ready() {
        try {
          checkDay();
          return true;
        } catch {
          return false;
        }
      },
      reserve() {
        return transaction(() => {
          const day = checkDay();
          const spent = readSpend.get(day)?.cost ?? 0;
          // A failed or interrupted turn can still be charged on its day or immediately after midnight.
          const priorDay = new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10);
          expireUnknown.run(priorDay);
          const pending = readPending.get();
          const outstanding = pending?.count;
          if (
            !validCost(spent) ||
            typeof outstanding !== "number" ||
            !Number.isSafeInteger(outstanding) ||
            outstanding < 0 ||
            (outstanding && (!isDay(pending?.latest) || pending.latest > day))
          ) {
            throw new Error("Invalid budget accounting");
          }
          advance.run(day);
          if (spent + (outstanding + 1) * reservation > dailyLimit) return null;
          return reserveRow.run(day).lastInsertRowid;
        });
      },
      settle(id: number | bigint, cost: number) {
        if (!validCost(cost) || cost > reservation) {
          transaction(() => db.exec("UPDATE state SET blocked = 1 WHERE id = 1"));
          throw new Error("Unexpected provider cost");
        }
        transaction(() => {
          const chargedDay = checkDay();
          const pending = readReservation.get(id);
          if (!isDay(pending?.day) || pending.day > chargedDay) throw new Error("Missing budget reservation");
          // A completed turn that spans midnight consumes allowance on both UTC days.
          spend.run(pending.day, cost);
          if (chargedDay !== pending.day) spend.run(chargedDay, cost);
          removeReservation.run(id);
          advance.run(chargedDay);
        });
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
