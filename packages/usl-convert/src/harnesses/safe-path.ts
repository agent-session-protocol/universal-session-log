import { lstatSync, realpathSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { HarnessPathSecurityError } from "./types.js";

/** Follow no user symlinks, including dangling destinations, even on dry-run. */
export function checkedPath(path: string): string {
  const absolute = resolve(path);
  let cursor = parse(absolute).root;
  for (const component of absolute.slice(cursor.length).split(sep)) {
    cursor = join(cursor, component);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() && !(process.platform === "darwin" && ["/tmp", "/var"].includes(cursor))) {
      throw new HarnessPathSecurityError(path, "symbolic links are forbidden in writeback paths");
    }
    cursor = realpathSync.native(cursor);
  }
  return cursor;
}
