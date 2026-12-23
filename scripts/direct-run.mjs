// Shared module with no CLI: tells a script whether Node started it, or another module imported it.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node resolves symbolic links in import.meta.url but not in process.argv[1]. Comparing the two as
// they are makes a script started through a link do nothing and exit 0, so resolve both.
export function isDirectRun(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    // Under `node -e`, argv[1] is a plain argument and often no path at all.
    return false;
  }
}
