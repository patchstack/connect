// axios: a path that starts with '//' is taken as protocol-relative and the request goes to another host.
import axios from 'axios';

export default {
  ghsa: 'GHSA-8hc4-vh64-cxmj',
  cve: 'CVE-2024-39338',
  package: 'axios',
  version: '1.7.3',
  affected: '>= 1.3.2, <= 1.7.3',
  class: 'Server-side request forgery',
  target: 'lib/core/buildFullPath.js buildFullPath(baseURL, requestedURL)',
  // The fix stops resolving a full path against http://localhost in Node, so a '//host' URL is refused.
  rule: {
    probe: { package: 'axios', versions: '>= 1.3.2 <= 1.7.3', function: 'buildFullPath' }, // no file: lib/ for import, dist/node/axios.cjs for require
    check: { on: 'arg:1', type: 'regex', value: '/^\\/\\//' },
  },
  run: async (input) => {
    const res = await axios.get(input.url, input.baseURL ? { baseURL: input.baseURL } : {});
    const { protocol, hostname, path } = res.request;
    return { requested: `${protocol}//${hostname}${path}`, hostname };
  },
  shows: (observed) => observed.result?.hostname === 'other.example',
  benign: [
    { baseURL: 'http://api.internal/', url: '/users/1' },
    { baseURL: 'http://api.internal/v1/', url: 'users?id=2' },
    { url: 'https://api.internal/health' },
  ],
  unsafe: [
    { baseURL: 'http://api.internal/', url: '//other.example/users/1' },
    { url: '//other.example/health' },
  ],
};
