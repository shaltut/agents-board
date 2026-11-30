// #4934: test/squad-kit.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('./squad-kit.test.ts');
