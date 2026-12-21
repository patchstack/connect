// npm packages with published advisories whose upstream fix a probe rule can express, in full or in part.
// Instrumented by default on edge targets (Workers, Next.js edge), where every byte of a bundle counts and
// each probe global costs memory at startup, and always included on disk. Pass `include` to instrument
// others, or `include: '*'` for all. A package whose new advisory a probe rule can express joins this list
// in the release that ships the rule.
// The advisory fixtures under tests/fixtures/probes/advisories check that every package they cover is here.
export const ADVISORY_PACKAGES: readonly string[] = Object.freeze([
  '@adonisjs/bodyparser',
  '@auth/core',
  '@mikro-orm/core',
  '@nyariv/sandboxjs',
  '@payloadcms/drizzle',
  '@xhmikosr/decompress',
  '@xmldom/xmldom',
  'adm-zip',
  'angular-expressions',
  'async',
  'axios',
  'body-parser',
  'braces',
  'cookie',
  'cross-spawn',
  'crypto-js',
  'decompress',
  'deep-extend',
  'dot-prop',
  'ejs',
  'elliptic',
  'express-fileupload',
  'fast-jwt',
  'fast-xml-parser',
  'flat',
  'follow-redirects',
  'get-jwks',
  'glob-parent',
  'handlebars',
  'ini',
  'ip',
  'js-yaml',
  'json-schema',
  'json5',
  'jsonata',
  'jsonpath-plus',
  'jsonwebtoken',
  'jspdf',
  'jws',
  'liquidjs',
  'lodash',
  'marked',
  'merge',
  'minimatch',
  'minimist',
  'moment',
  'mongoose',
  'ms',
  'mysql2',
  'netmask',
  'next-auth',
  'node-fetch',
  'node-forge',
  'nodemailer',
  'nth-check',
  'nunjucks',
  'path-to-regexp',
  'protobufjs',
  'pug-code-gen',
  'qs',
  'sanitize-html',
  'semver',
  'sequelize',
  'serialize-javascript',
  'set-value',
  'sha.js',
  'sharp',
  'shell-quote',
  'simple-git',
  'socket.io-parser',
  'systeminformation',
  'tar',
  'tough-cookie',
  'ua-parser-js',
  'underscore',
  'url-parse',
  'validator',
  'ws',
  'xml-crypto',
  'xml2js',
]);

// Packages whose fixes a rule can only express on what a helper returns (node-forge's parsed
// certificates and signatures, nodemailer's parsed addresses, crypto-js's random words): they get return
// probes whatever `returnProbes` says.
export const RETURN_PROBE_PACKAGES: readonly string[] = Object.freeze(['crypto-js', 'node-forge', 'nodemailer']);

/** Whether a package's functions get return probes: those above always, the rest as `returnProbes` says. */
export function returnProbesFor(name: string | null, returnProbes: boolean | readonly string[] | undefined): boolean {
  if (name === null) return returnProbes === true;
  // An explicit `false` turns them off everywhere, the defaults included.
  if (returnProbes === false) return false;
  if (RETURN_PROBE_PACKAGES.includes(name)) return true;
  return Array.isArray(returnProbes) ? returnProbes.includes(name) : returnProbes === true;
}
