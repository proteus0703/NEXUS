// Not a test: a start of the demonstration that ends itself, as a crash would, just before it writes the record of a
// named project. Arguments: the data folder, that project's id, and "execution" for local execution.
import { DatabaseSync } from "node:sqlite";
import { createDemoEnv } from "../../src/ui/demo-env.ts";

const [dir = "", point = "", execution = ""] = process.argv.slice(2);
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
  const statement = prepare.call(this, sql);
  if (sql.startsWith("INSERT INTO projects")) {
    const run = statement.run.bind(statement) as (...values: unknown[]) => ReturnType<typeof statement.run>;
    statement.run = ((...values: unknown[]) => {
      if (values[0] === point) process.kill(process.pid, "SIGKILL");
      return run(...values);
    }) as typeof statement.run;
  }
  return statement;
};
await createDemoEnv({ dir, delayMs: 0, execution: execution === "execution" });
console.log("FINISHED");
