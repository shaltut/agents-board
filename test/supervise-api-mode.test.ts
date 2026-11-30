// #4958: test/supervise.test.ts again, with the supervisor on its key over the worker API instead of the database, and
// the tests there that only that can run (the process itself: its lease, a missing or wrong key).
process.env.CB_TEST_SUPERVISE_MODE = 'api';
await import('./supervise.test.ts');
