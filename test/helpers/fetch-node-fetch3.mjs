// Preload (NODE_OPTIONS=--import): node-fetch 3.3.2 as the global fetch,
// Response, Request and Headers, as an app or test runner that polyfills fetch
// would. Its json() is implemented as `JSON.parse(await this.text())`.
import fetch, { Response, Request, Headers } from 'node-fetch';

globalThis.fetch = fetch;
globalThis.Response = Response;
globalThis.Request = Request;
globalThis.Headers = Headers;
