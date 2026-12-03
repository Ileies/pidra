// One bounded workload, always against a newly created throwaway cluster. Reports only aggregate
// measurements. No argument, service connection string, production keys or external dependencies.
import { startTestPostgres } from "../lib/test-postgres";

if (Bun.argv.length !== 2) throw new Error("No options: this is the fixed 100-account, four-worker local rehearsal.");

const pg = await startTestPostgres();
const root = new URL("../../",import.meta.url).pathname;
const child = Bun.spawn([process.execPath,"--no-env-file","test","./tests-db/tenant-beta-load.test.ts"],{
  cwd:root,stdout:"inherit",stderr:"inherit",
  env:{PATH:process.env.PATH ?? "",PIDRA_TEST_DATABASE_URL:pg.adminUrl,PIDRA_TENANT_BETA_LOAD:"1"},
});
let stopping: Promise<void> | undefined;
const close = () => stopping ??= pg.stop();
for (const signal of ["SIGINT","SIGTERM"] as const) {
  process.once(signal,() => {
    child.kill("SIGKILL");
    void child.exited.then(close).finally(() => process.exit(130));
  });
}
try { process.exitCode = await child.exited; }
finally { await close(); }
