// Preload (NODE_OPTIONS=--import): the native fetch, but every Response it
// returns is non-extensible (Object.preventExtensions). A server that assigns
// methods onto the Response object fails here; one that only calls them works.
const nativeFetch = globalThis.fetch;

globalThis.fetch = async (...args) => Object.preventExtensions(await nativeFetch(...args));
