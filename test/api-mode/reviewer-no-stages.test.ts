// #4934: test/reviewer-no-stages.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('../reviewer-no-stages.test.ts');
