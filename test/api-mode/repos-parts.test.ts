// #4934: test/repos-parts.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('../repos-parts.test.ts');
