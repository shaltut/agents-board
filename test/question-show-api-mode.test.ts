// #4934: test/mem-show-question-6795.test.ts again with cb on the worker API (test/cb-run.ts): cb mem show Q<n> goes over it.
process.env.CB_TEST_TRANSPORT = 'api';
await import('./mem-show-question-6795.test.ts');
