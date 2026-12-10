// Stands in for @keystatic/core in tests/cms-contract.test.ts: the browser
// build the admin UI runs, whose fields really serialize (the Node build's
// document serializer throws). @keystatic/core/reader stays the Node build.
export * from '../../node_modules/@keystatic/core/dist/keystatic-core.js';
