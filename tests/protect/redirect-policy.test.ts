import { describe, expect, it } from 'vitest';
import { createRedirectPolicy } from '../../src/protect/runtime.js';

const PUBLIC = 'https://cms.example.com';
const SECOND = 'https://admin.example.com';
const IDP = 'https://idp.example.org';

const policy = createRedirectPolicy({
  publicOrigins: [PUBLIC, SECOND],
  routes: { 'auth.openid': { externalOrigins: [IDP] }, 'auth.saml': {} },
});

// Where a browser on one of our pages actually lands when it follows the returned Location.
function browserLanding(location: string, page = `${PUBLIC}/auth/login`) {
  return new URL(location, page).origin;
}

function expectContained(target: string, routeId?: string) {
  const decision = policy.check(target, routeId ? { routeId } : undefined);
  const allowed = new Set([PUBLIC, SECOND, ...(routeId === 'auth.openid' ? [IDP] : [])]);
  for (const page of [`${PUBLIC}/auth/login`, 'http://cms.example.com/auth/login']) {
    const landing = browserLanding(decision.location, page);
    // A same-origin path lands on the page's own origin, whatever scheme served it.
    expect(allowed.has(landing) || landing === new URL(page).origin).toBe(true);
  }
  expect(decision.location).not.toMatch(/^[/\\]{2}|[\u0000-\u001f\u007f\\]/);
  return decision;
}

// Payloads quoted from public advisories. Where an advisory publishes no payload, the entry is
// reconstructed from its description and marked so.
const advisoryPayloads: Array<[string, string, string]> = [
  ['@tinyhttp/res GHSA-8q4p-mhxr-fq83', 'https://evil.com\\@cms.example.com', 'origin'],
  ['d9 GHSA-f42p-ffpq-jh5c backslash', '/\\evil.example', 'origin'],
  ['d9 GHSA-f42p-ffpq-jh5c backslash', '\\/evil.example', 'origin'],
  ['d9 GHSA-f42p-ffpq-jh5c port ignored', 'https://cms.example.com:8443', 'origin'],
  ['d9 GHSA-qmqf-6vxq-c7f4 SAML RelayState', 'https://attacker.example', 'origin'],
  ['d9 GHSA-qmqf-6vxq-c7f4 error path', 'https://attacker.example?reason=INVALID_CREDENTIALS', 'origin'],
  ['directus GHSA-mx4v-3x73-73jq', '/..//attacker.example', 'ambiguous-path'],
  ['saltcorn GHSA-f3g8-9xv5-77gv', '/\\evil.com/path', 'origin'],
  ['saltcorn GHSA-f3g8-9xv5-77gv', 'javascript:alert(1)', 'scheme'],
  ['saltcorn GHSA-f3g8-9xv5-77gv', 'data:text/html,<script>alert(1)</script>', 'scheme'],
  ['saltcorn GHSA-f3g8-9xv5-77gv', 'vbscript:msgbox(1)', 'scheme'],
  ['better-auth GHSA-86j7-9j95-vpqj', "javascript:fetch('/api/auth/get-session')//", 'scheme'],
  ['react-router GHSA-2j2x-hqr9-3h42 (reconstructed)', '//evil.example', 'origin'],
  ['react-router GHSA-7m2v-44vx-v55w tab (reconstructed)', '/\t/evil.example', 'control-character'],
  ['react-router GHSA-7m2v-44vx-v55w tab (reconstructed)', '\t//evil.example', 'control-character'],
  ['react-router GHSA-jjmj-jmhj-qwj2 XSS (reconstructed)', 'javascript:alert(document.domain)', 'scheme'],
  ['sveltekit GHSA-pfhg-q3qv-9q6r (reconstructed)', '//evil.example/login?/action', 'origin'],
];

describe('createRedirectPolicy: advisory payloads', () => {
  it.each(advisoryPayloads)('%s: denies %j', (_advisory, target, reason) => {
    const decision = expectContained(target);
    expect(decision).toEqual({ allowed: false, reason, location: '/' });
  });

  it('d9 GHSA-qchf-7rv9-8wmm: checks an overridden OpenID redirect_uri against the route allowlist', () => {
    // The application validates the redirect_uri it is about to send, after merging query parameters.
    expect(policy.check('https://attacker.example/cb', { routeId: 'auth.openid' })).toMatchObject({ allowed: false, reason: 'origin' });
    expect(policy.check(`${PUBLIC}/auth/login/openid/callback`, { routeId: 'auth.openid' }))
      .toEqual({ allowed: true, kind: 'same-origin', location: '/auth/login/openid/callback' });
  });
});

describe('createRedirectPolicy: unsafe destination forms', () => {
  const classes: Record<string, Array<[string, string]>> = {
    backslash: [['\\\\evil.example', 'origin'], ['/\\/evil.example', 'origin'], ['https:\\\\evil.example', 'origin']],
    'protocol-relative': [['//evil.example', 'origin'], ['///evil.example', 'origin'], ['//cms.example.com@evil.example', 'credentials']],
    'tab, CR and LF': [['/\n/evil.example', 'control-character'], ['/\r/evil.example', 'control-character'],
      ['java\tscript:alert(1)', 'control-character'], ['/\u0000/evil.example', 'control-character'], ['/\u007f', 'control-character']],
    'encoded slashes and dots': [['/%2F%2Fevil.example', 'ambiguous-path'], ['/%2f/evil.example', 'ambiguous-path'],
      ['/%5Cevil.example', 'ambiguous-path'], ['/%5c%5cevil.example', 'ambiguous-path'], ['/%2e%2e//evil.example', 'ambiguous-path'],
      ['/%2E%2E/%2E%2E//evil.example', 'ambiguous-path'], ['/%09/evil.example', 'ambiguous-path'],
      ['/x/../%2F/evil.example', 'ambiguous-path'], ['https://cms.example.com//evil.example', 'ambiguous-path']],
    userinfo: [['https://cms.example.com@evil.example', 'credentials'], ['https://cms.example.com:443@evil.example', 'credentials'],
      ['https://user:pass@cms.example.com/', 'credentials'], ['https://evil.example#@cms.example.com', 'origin'],
      ['https://evil.example?@cms.example.com', 'origin']],
    ports: [['https://cms.example.com:8443/', 'origin'], ['https://cms.example.com:80/', 'origin'],
      ['http://cms.example.com/', 'origin'], ['http://cms.example.com:443/', 'origin']],
    schemes: [['JaVaScRiPt:alert(1)', 'scheme'], ['data:,x', 'scheme'], ['blob:https://cms.example.com/uuid', 'scheme'],
      ['file:///etc/passwd', 'scheme'], ['ftp://cms.example.com/', 'scheme'], ['ws://cms.example.com/', 'scheme']],
    whitespace: [['  //evil.example', 'origin'], ['//evil.example  ', 'origin'], [' \\/evil.example', 'origin'],
      ['   ', 'invalid'], ['', 'invalid']],
    'IDN homographs': [['https://cmѕ.example.com/', 'origin'], ['https://сms.example.com/', 'origin'],
      ['https://xn--cm-foc.example.com/', 'origin'], ['https://cms.example.com./', 'origin']],
    'scheme-relative': [['http:evil.example', 'origin'], ['http:/evil.example', 'origin'], ['http:\\\\evil.example', 'origin']],
  };

  for (const [name, cases] of Object.entries(classes)) {
    it.each(cases)(`${name}: denies %j`, (target, reason) => {
      const decision = expectContained(target);
      expect(decision).toMatchObject({ allowed: false, reason });
    });
  }

  it('denies non-strings and overlong destinations', () => {
    for (const target of [undefined, null, 1, { toString: () => '/' }, new URL(`${PUBLIC}/`)]) {
      expect(policy.check(target)).toEqual({ allowed: false, reason: 'invalid', location: '/' });
    }
    const short = createRedirectPolicy({ publicOrigins: PUBLIC, maxLength: 8 });
    expect(short.check('/1234567')).toMatchObject({ allowed: true });
    expect(short.check('/12345678')).toMatchObject({ allowed: false, reason: 'too-long' });
  });
});

describe('createRedirectPolicy: benign destinations', () => {
  const benign: Array<[string, string, string]> = [
    ['/', 'same-origin', '/'],
    ['/dashboard', 'same-origin', '/dashboard'],
    ['/a/b?x=1&y=2#frag', 'same-origin', '/a/b?x=1&y=2#frag'],
    ['settings', 'same-origin', '/settings'],
    ['?tab=2', 'same-origin', '/?tab=2'],
    ['#top', 'same-origin', '/#top'],
    ['/search?q=a%2Fb&next=//x', 'same-origin', '/search?q=a%2Fb&next=//x'],
    ['/files/a%20b.pdf', 'same-origin', '/files/a%20b.pdf'],
    ['/über/straße', 'same-origin', '/%C3%BCber/stra%C3%9Fe'],
    ['/a//b', 'same-origin', '/a//b'],
    ['/docs/./guide/../intro', 'same-origin', '/docs/intro'],
    [' /padded ', 'same-origin', '/padded'],
    ['/a b/<x>', 'same-origin', '/a%20b/%3Cx%3E'],
    // The backslash ends the authority, so browsers and the policy both land on our host.
    ['https://cms.example.com\\@evil.example', 'same-origin', '/@evil.example'],
    [`${PUBLIC}/a`, 'same-origin', '/a'],
    ['https://CMS.Example.com:443/a', 'same-origin', '/a'],
    [`${SECOND}/users`, 'public', `${SECOND}/users`],
    ['https://admin.example.com:443', 'public', `${SECOND}/`],
  ];

  it.each(benign)('allows %j as %s', (target, kind, location) => {
    expect(expectContained(target)).toEqual({ allowed: true, kind, location });
  });

  it('allows a route-specific external origin only on that route', () => {
    expect(policy.check(`${IDP}/authorize?x=1`, { routeId: 'auth.openid' }))
      .toEqual({ allowed: true, kind: 'external', location: `${IDP}/authorize?x=1` });
    expect(policy.check(`${IDP}/authorize`)).toMatchObject({ allowed: false, reason: 'origin' });
    expect(policy.check(`${IDP}/authorize`, { routeId: 'auth.saml' })).toMatchObject({ allowed: false, reason: 'origin' });
    expect(() => policy.check('/', { routeId: 'unknown' })).toThrow(TypeError);
  });

  it('adds route origins to policy-wide external origins and compares their ports', () => {
    const merged = createRedirectPolicy({
      publicOrigins: PUBLIC,
      externalOrigins: ['https://status.example.net'],
      routes: { pay: { externalOrigins: ['https://pay.example.net:8443'] } },
    });
    expect(merged.check('https://status.example.net/x', { routeId: 'pay' })).toMatchObject({ allowed: true, kind: 'external' });
    expect(merged.check('https://pay.example.net:8443/x', { routeId: 'pay' })).toMatchObject({ allowed: true });
    expect(merged.check('https://pay.example.net/x', { routeId: 'pay' })).toMatchObject({ allowed: false, reason: 'origin' });
  });

  it('compares configured IDN origins in their ASCII form', () => {
    const idn = createRedirectPolicy({ publicOrigins: 'https://bücher.example' });
    expect(idn.check('https://xn--bcher-kva.example/x')).toEqual({ allowed: true, kind: 'same-origin', location: '/x' });
    expect(idn.check('https://bücher.example/x')).toEqual({ allowed: true, kind: 'same-origin', location: '/x' });
    expect(idn.check('https://bucher.example/x')).toMatchObject({ allowed: false, reason: 'origin' });
  });
});

describe('createRedirectPolicy: request base', () => {
  it('resolves relative destinations against a request on any public origin', () => {
    expect(policy.check('next', { base: `${SECOND}/team/members` }))
      .toEqual({ allowed: true, kind: 'same-origin', location: '/team/next' });
    expect(policy.check(`${PUBLIC}/home`, { base: new URL(`${SECOND}/x`) }))
      .toEqual({ allowed: true, kind: 'public', location: `${PUBLIC}/home` });
  });

  it('refuses a base outside the public origins, such as one built from a spoofed Host', () => {
    for (const base of ['https://evil.example/x', 'blob:https://cms.example.com/x', 'not a url', 'http://cms.example.com/']) {
      expect(policy.check('/x', { base })).toEqual({ allowed: false, reason: 'untrusted-base', location: '/' });
    }
  });
});

describe('createRedirectPolicy: configuration', () => {
  it.each([
    [{}],
    [{ publicOrigins: [] }],
    [{ publicOrigins: 'cms.example.com' }],
    [{ publicOrigins: 'https://cms.example.com/app' }],
    [{ publicOrigins: 'https://cms.example.com/?' }],
    [{ publicOrigins: 'https://user@cms.example.com' }],
    [{ publicOrigins: 'javascript://cms.example.com' }],
    [{ publicOrigins: PUBLIC, externalOrigins: 'https://x.example' }],
    [{ publicOrigins: PUBLIC, externalOrigins: ['https://x.example/path'] }],
    [{ publicOrigins: PUBLIC, routes: [] }],
    [{ publicOrigins: PUBLIC, routes: { ' ': {} } }],
    [{ publicOrigins: PUBLIC, routes: { r: { externalOrigins: ['//x.example'] } } }],
    [{ publicOrigins: PUBLIC, fallback: '//evil.example' }],
    [{ publicOrigins: PUBLIC, fallback: 1 }],
    [{ publicOrigins: PUBLIC, maxLength: 0 }],
  ])('rejects %j', (options) => {
    expect(() => createRedirectPolicy(options as never)).toThrow(TypeError);
  });

  it('accepts trailing slashes and default ports in configured origins', () => {
    const configured = createRedirectPolicy({ publicOrigins: 'https://cms.example.com:443/' });
    expect(configured.check('https://cms.example.com/x')).toMatchObject({ allowed: true, kind: 'same-origin' });
  });

  it('sends a denied redirect to the configured fallback', () => {
    const relative = createRedirectPolicy({ publicOrigins: PUBLIC, fallback: '/login?error=redirect' });
    expect(relative.check('//evil.example').location).toBe('/login?error=redirect');
    const absolute = createRedirectPolicy({ publicOrigins: [PUBLIC, SECOND], fallback: `${PUBLIC}/home` });
    expect(absolute.check('//evil.example', { base: `${SECOND}/x` }).location).toBe(`${PUBLIC}/home`);
  });

  it.each([
    ['http://cms.example.com', 'http:evil.example/login'],
    ['https://cms.example.com', 'https:evil.example/login'],
    ['https://cms.example.com', 'HTTPS:evil.example'],
  ])('keeps a scheme-relative fallback on %s', (origin, fallback) => {
    // The fallback is checked as a path on the public origin, so the location sent for a denial must
    // resolve there too, not to the host a base-less parse would read from it.
    const configured = createRedirectPolicy({ publicOrigins: origin, fallback });
    const { location } = configured.check('//evil.example');
    for (const page of ['http://cms.example.com/x', 'https://cms.example.com/x']) {
      expect(new URL(location, page).hostname).toBe('cms.example.com');
    }
  });

  it('rejects a configured origin that carries a control character', () => {
    expect(() => createRedirectPolicy({ publicOrigins: 'https://cms.example.com\t' })).toThrow(TypeError);
    expect(() => createRedirectPolicy({ publicOrigins: PUBLIC, externalOrigins: ['https://x.exa\nmple'] })).toThrow(TypeError);
  });
});

describe('createRedirectPolicy: Fetch responses', () => {
  it('builds a redirect to the checked location', () => {
    const response = policy.redirect('/a b?x=1', { status: 303, headers: { 'cache-control': 'no-store' } });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/a%20b?x=1');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('redirects a denied destination to the fallback and honours the route', () => {
    expect(policy.redirect('/\\evil.example').headers.get('location')).toBe('/');
    expect(policy.redirect('/\\evil.example').status).toBe(302);
    expect(policy.redirect(`${IDP}/a`, { routeId: 'auth.openid' }).headers.get('location')).toBe(`${IDP}/a`);
    expect(policy.redirect('x', { base: `${SECOND}/a/b` }).headers.get('location')).toBe('/a/x');
  });

  it('replaces a caller-supplied Location and rejects non-redirect statuses', () => {
    expect(policy.redirect('//evil.example', { headers: { location: 'https://evil.example' } }).headers.get('location')).toBe('/');
    for (const status of [200, 300, 304, 399]) {
      expect(() => policy.redirect('/', { status: status as never })).toThrow(RangeError);
    }
  });

  it('reads the route and base only from the caller’s own properties', () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.routeId = 'auth.openid';
    let decisions: unknown[];
    try {
      decisions = [policy.check(`${IDP}/x`), policy.check(`${IDP}/x`, {}), policy.redirect(`${IDP}/x`, {}).headers.get('location')];
    } finally {
      delete proto.routeId;
    }
    expect(decisions).toEqual([
      { allowed: false, reason: 'origin', location: '/' },
      { allowed: false, reason: 'origin', location: '/' },
      '/',
    ]);
  });

  it('returns a frozen policy', () => {
    expect(Object.isFrozen(policy)).toBe(true);
  });
});
