// #4934: test/for-agent.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./for-agent.test.ts');
