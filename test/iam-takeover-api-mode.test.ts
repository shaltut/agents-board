// #5858: test/iam-takeover.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./iam-takeover.test.ts');
