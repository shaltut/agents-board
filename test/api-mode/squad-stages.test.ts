// #4934: test/squad-stages.test.ts again with cb on the worker API (test/cb-run.ts).
process.env.CB_TEST_TRANSPORT = 'api';
await import('../squad-stages.test.ts');
