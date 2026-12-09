import { resolve, join } from "node:path";
import { envValue } from "./legacy-names";

// Like the app's other data paths, relative overrides are relative to cwd.
// The default is tied to the installed app, not the caller's working directory.
export function appDataDirectory(env: Record<string, string | undefined> = process.env): string {
  return resolve(envValue("EMBERVY_APP_DATA_DIR", env) || join(import.meta.dir, "../../Claude/app/data"));
}
export function keyFieldDirectory(env: Record<string, string | undefined> = process.env): string {
  return join(appDataDirectory(env), "key-field");
}
