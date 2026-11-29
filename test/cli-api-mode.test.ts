// #4934: test/cli.test.ts again with cb on the board's worker API instead of the database (test/cb-run.ts).
//   cb run test --sha <sha> --files test/cli-api-mode.test.ts
process.env.CB_TEST_TRANSPORT = 'api';
await import('./cli.test.ts');
