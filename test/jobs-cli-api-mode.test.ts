// #4934: test/jobs-cli.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./jobs-cli.test.ts');
