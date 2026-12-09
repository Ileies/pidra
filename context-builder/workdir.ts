// Where the running Context Builder keeps its progress and error files: one directory per account,
// chosen once by `runContextBuilder`. A process runs one build at a time, so a module variable is enough.
import { CONTEXT_BUILDER_DIR, contextBuilderDirFor } from "../src/config/data-dir";
import type { TenantId } from "../src/db/tenant-id";

let current = CONTEXT_BUILDER_DIR;

export function useWorkDir(user: TenantId): void {
  current = contextBuilderDirFor(user);
}

export function workDir(): string {
  return current;
}
