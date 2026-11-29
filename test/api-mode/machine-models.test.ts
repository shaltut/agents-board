// #4934: test/machine-models.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('../machine-models.test.ts');
