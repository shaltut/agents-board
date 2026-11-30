// #4934: test/update-install.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./update-install.test.ts');
