// #4927 (#3222 S3 part 2b): test/relay.test.ts again, with every relay on this machine's key over the worker API
// instead of the database, and the tests there that only that can fail.
process.env.CB_TEST_RELAY_MODE = 'api';
await import('./relay.test.ts');
