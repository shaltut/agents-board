// #4934: test/tick-squad.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('../tick-squad.test.ts');
