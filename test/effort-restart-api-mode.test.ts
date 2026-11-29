// #4934: test/effort-restart.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./effort-restart.test.ts');
