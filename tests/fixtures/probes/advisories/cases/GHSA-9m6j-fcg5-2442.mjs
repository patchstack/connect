// url-parse: backslashes after the scheme are not read as slashes, so the host ends up in the pathname.
import Url from 'url-parse';

export default {
  ghsa: 'GHSA-9m6j-fcg5-2442',
  cve: 'CVE-2021-27515',
  package: 'url-parse',
  version: '1.4.7',
  affected: '>= 0.1.0, < 1.5.0',
  class: 'Improper input validation (URL host confusion)',
  target: 'index.js extractProtocol(address)',
  // The fix reads backslashes in the slash run after the scheme as slashes.
  rule: {
    probe: { package: 'url-parse', versions: '>= 0.1.0 < 1.5.0', file: 'index.js', function: 'extractProtocol' },
    check: { on: 'arg:0', type: 'regex', value: '/^(?:[a-z][a-z0-9.+-]*:)?\\/*\\\\/i' },
  },
  run: (input) => {
    const url = new Url(input.address, input.location);
    return { href: url.href, protocol: url.protocol, hostname: url.hostname, pathname: url.pathname };
  },
  shows: (observed) => observed.result?.protocol !== undefined && observed.result.hostname === '',
  benign: [
    { address: 'https://example.com/path?x=1#top' },
    { address: 'docs/page', location: 'https://example.com/base/index.html' },
    { address: 'https://example.com/a\\b' },
  ],
  unsafe: [{ address: 'https:\\\\other.example/path' }, { address: 'http:/\\other.example/' }],
};
