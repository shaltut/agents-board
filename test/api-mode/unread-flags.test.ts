// #4934: test/unread-flags.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('../unread-flags.test.ts');
