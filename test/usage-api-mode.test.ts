// #4934: test/usage.test.ts again with the hook and cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./usage.test.ts');
