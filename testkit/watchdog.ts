// Loaded into every test process (see package.json). A test that leaves a server, socket or pipe open would otherwise keep
// the whole run waiting for ever: after a generous limit the file is ended and counts as failed. The timer itself keeps
// nothing running. Ending the process also ends what its process supervisors started (src/execution/process.ts).
// No test may start the real container engine because of what is set in the window the tests are run from (NEXUS-07).
delete process.env.NEXUS_CONTAINER_BACKEND;
delete process.env.NEXUS_CONTAINER_CONFIG;
const limit = Number(process.env.NEXUS_TEST_FILE_LIMIT_MS) || 10 * 60_000;
if (process.env.NODE_TEST_CONTEXT) {
  setTimeout(() => {
    process.stderr.write(`\n${process.argv[1]} is still running after ${limit} ms and is ended. Still open: ${process.getActiveResourcesInfo().join(", ")}\n`);
    process.exit(1);
  }, limit).unref();
}
