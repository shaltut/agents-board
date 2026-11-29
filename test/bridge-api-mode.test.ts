// #4934: test/bridge.test.ts again with cb and its relay on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./bridge.test.ts');
