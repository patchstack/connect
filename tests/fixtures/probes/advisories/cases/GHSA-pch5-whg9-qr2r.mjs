// netmask: an octal address part may contain 8 or 9, so an address other parsers refuse is read as valid.
import netmask from 'netmask';

const { Netmask, ip2long, long2ip } = netmask;

export default {
  ghsa: 'GHSA-pch5-whg9-qr2r',
  cve: 'CVE-2021-29418',
  package: 'netmask',
  version: '2.0.0',
  affected: '< 2.0.1',
  class: 'Improper input validation (IP address parsing)',
  target: 'lib/netmask.js ip2long(ip)',
  // The fix accepts only the digits 0-7 in an address part that starts with 0, and throws otherwise.
  rule: {
    probe: { package: 'netmask', versions: '< 2.0.1', file: 'lib/netmask.js', function: 'ip2long' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|\\.)0[0-7]*[89]/' },
  },
  run: (input) => {
    const block = new Netmask('10.0.0.0/8');
    return { contains: block.contains(input), readAs: long2ip(ip2long(input)) };
  },
  // The fixed release throws Invalid IP for every unsafe input; the affected one reads it as an address.
  shows: (observed) => typeof observed.result?.readAs === 'string',
  benign: ['10.1.2.3', '192.168.0.1', '012.0.0.1', '0x0a.0.0.8'],
  unsafe: ['10.0.0.019', '09.0.0.1'],
};
