// #4934: test/squad-timers.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./squad-timers.test.ts');
