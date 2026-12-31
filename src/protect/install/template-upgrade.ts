import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { read, log, templatesDir } from './util.js';
import type { JsonLoad } from './json-imports.js';
import { writeProjectFileSync } from '../../safe-file.js';

// Fingerprints of public generated helpers. Only the baked site identity is excluded.
const PREVIOUS: Record<string, string | readonly string[]> = {
  'generic-guard.ts': [
    '2c6bb8324b909e646049c36725704b474a8bfb1b6849c392eb3462eed83727e9',
    '8ba904429ef2db5c9f13ffe6ffd4381bbd60a5ef32d6fd9f9873e75520b5ba5a',
    'cb11a5188e62f8caeac58154f4688eb2e5756cd654cfa6791fa1c2c843ec4f19',
    '7753d2ae9c1c2d713d9bfaa69249678021f9af6b2021eb8a104064165dfc53b6',
    '73b79ce977832e0e4b9c13ba4f202c29fa627ffe3c82636b7790fd88ea8e4b52',
  ],
  'generic-guard.js': [
    '42357bcf0cb0541e584821d03e06ced28f98d4ef91a76a50e39008ef18c63709',
    'a644635902ee7075a0d0bd572c029d053e0256922d9cb1d8b937949f16dce19f',
    '2d20a2bf820a99a88c88ee791547811d9ce8d93f1ba2e023f31c002acd315920',
    'cd4103ed2b4cf27206d2ed32488fe067348ee5cdcf1dea0f23c539a09ca0ff90',
    'd84e33466a4ea2e2d2db6e98a2e035f445397b745a2f7dc1a92f64855f6da463',
  ],
  'generic-guard.cjs': [
    '8de21893474a3139eff9e8fc48a0c13e976e64421281db9e8e93b0c0549361b8',
    '67462a92485de1d30143e45e220291fdc9b500ef3b3eff36c452a2d84299f7d7',
    'e722b3c940fabfb9aa237d26a370d3784d65e56fd1e4c5a800952ae517672bb4',
    'c5fdc3e1e4626a8283251064b1d924a3af507c7dd017afeeab6f2cf176cd54a9',
  ],
  'express-guard.ts': [
    '6c30cc82b7cbd3fee62d423fcb20b27eba1d6cc1ed054efcf9d64eb360bc7b17',
    '5c0a1bb839294a1222eb848d0be514ce371200450de6b5ca7190b95a626780f5',
    '24a130bd456c1b4c6cb053e27686e9632556a6efb34a9a4557e3777bfb11ef09',
    '42f358caef8a2830ea532704610137f6b13ac5353d276e4d6615653a4903680a',
    '98baf019f01f1e6d61d8c9e19c42937c58b3f8bc7835c807a68740d67c009587',
  ],
  'express-guard.js': [
    'bce7c76a061297621791d4ebf838449e3880d05f333588fed7bf88431d1e712e',
    'b041024b4f3922060429e9dbb943fc4d93f55df8248392480941587cca8ac172',
    '3e93a8e12a2502ae13b0d4eea58606efca9e73b96f9094fe1bf812867a632202',
    'eb5ccb310f6fef7dcca5df7142cbbf5afd1f0d3a39bc2c778de50a9268d540b8',
    'afea90a4fbacbe420ba65e9c7f7bb572c3b277e2ea8e885b4dd8d67b5d1e664f',
  ],
  'express-guard.cjs': [
    '3a6430f00fc159c28a897e700cc492c306f39b556f0f4cb4b1e718993b6c40b4',
    '19ae07e3a5f916b2c5a0faf0f7d2d4f2f51108305235727160f3a8f08cb053a6',
    'f86dfc9105858ea589a706b848735fc4fe0e09a85b60eb0688f9daca43e890d7',
    '5c432c1089f452e35d5131f377767d96930f32340fc0deec94966f2f77d410f0',
  ],
  'fastify-plugin.ts': [
    '5d606cb8f8f2e6fe35b9d377c5568c5a2090a81af9f0acb219ebc15a713792e9',
    '1b995704a608397fd6e2fe47b4e46461299cb444110b2988fd9ebedee9804d05',
    '877d491e982ad43b3f3ab7f70293fd959662d929714b90304a44a9030be745d6',
    'ceac8833dfe1d3b6156331ab38b5a0f7c970cc5def06471775e383ca7b22b9c3',
    '45b9cf93fdc2165302c9260a84c7b54a375f613dce308a774d0267f439ac68ef',
    '2db1cae203dd9c4672c00c4bc6ac8a37e15645eb235c6eebb108ed25b7dd6436',
    '7d5e591d797daa13998aa0926bf985191997f464c20bd95f65e8608b4053a9f7',
  ],
  'fastify-plugin.js': [
    '03327d437513571d53554ca34c84ba170ebeebb5e89c2602ae340fb82178ab48',
    '71bcd3699bad8fba0fa347332c6739219d2e3cf7a594a85442fe853f23ab5d53',
    '18ea5c583badf23d4b7d893d1ed3246962286b1ce930b5cdc3abbee5b4c5df55',
    '3ccbec4024d6f2b2549d14076f1156eb6f76461e3fc5a29c3d698aad8d7852d1',
    '4bd868b8a070f1ebb696f4ffc5ab8cd90b15338ddfdbc26c00b0d434b7ba6da9',
    '0544281e0375c8f1d298bb1551084c58798863f1ac616d824d8853909036985c',
    '4f2f137775b4bffe5ecccb923432d5147d65219fd522fdc0fca9b9b4d572f334',
  ],
  'fastify-plugin.cjs': [
    'b3754bf023ebb5f2a22e0a95cfe74bb783034ec3db9ce61a3e7202237e09e1dd',
    'fd90ef3a4be1234307e3b631d1ac7e898b24a025043c928b7ae48189f19af45d',
    '88fa3ceb74548b68b1236bc7fa417ed4f7132a8888e7009cd7e7af649e991286',
    '2f9c07a3059630b139a646219d0ccb319529f4f3106c5c61415a68166173db6f',
    '98e5dc51b1a5a5da5efbc756d209dcc4178465eb5c41f5a958297a509f0257a7',
    'ee91174f5e73a70a839c41e31735ea5018a8b68f8b116d5a8822ec61caaa79a8',
  ],
  'guard.ts': [
    '270e29769f5a7b3ab70ee39970be5a4e150e1b3949877687dca1ed83596afae7',
    '9936b7905f69539ab8cfeaa6596e99d59c3657b6c737abb0b4cffb7986f60459',
    '3eeebe3dc3783d9f77892ffa15e0f5447f24ce18705ccf60e9c704e65d53ecc6',
    '732e07148839276326ee5d98fbe5e439a7fe2ccfbe501cd8f3d12e8ff976fd07',
  ],
  'sveltekit-hooks.ts': [
    '0a68389ac9018dc0ab5805356ad78301f039cb4c701bf642e7f986cc959da990',
    '846b8b8de7f680a4ea8892e703ac6957b7f4e6c12a79b3b0bc8d8b7863f1d6af',
    '38fb32ab7f1ef65af8ebd7e90552b88e2765307ed9a2a8718a82554d4ff0d756',
    'b3b63cf22ab8e2d4a0b55ad425ac5aa0dfdc1c54bb3cac50dd67778964dbb694',
  ],
  'astro-middleware.ts': [
    'f217e302fb7019de451c7538e9266a5ce38aa6a6651072b6291d4593b31f60ce',
    'de293ae299ca1bd521238a0433a79fd2fbc14ed144d8e1ef1f5952107992d21b',
    'f2a48778317b340b849a3bf8005af76c7f20dbf829ed8b50b71cfc21cbc6c3d3',
    '2b38c58d69a8f5f915e68549e301f9251a9a4944a849750d232716a3c71072bd',
  ],
  'nuxt-middleware.ts': [
    'e377c48cc8c08d20c61c6119bb5f4c8991f0eed3ebd31310b8a0fc6eb5505e4e',
    'c4d1cf018db3d8c25d09b4b042c24059db97af5d0ea1847ddb75ab8f6baa8eae',
    'e2beb775a8bbbac1d5523018910d43b557c090f7f2c8e6bda782e9dedfd78b65',
    '0669f06d6caded234acc8b3c0abe08dd81bd238d43b3b918505acf007746334f',
    '6ef205eb7bc6bb0a41c468c1017bffe8d3ec50a6066637be274c86cecdfaf122',
    'ef7e216716852b4ec38efc3ccbf9598176335f1b0e3ec03cac11f2e83e914968',
  ],
  'react-router-guard.server.ts': [
    'c2291e602c71a1cd577c677d5f6d198b03a9724a446c614d1c63958e4fc8aca4',
    '1d8dc9e17ab35396b290b2e127044da9aa900159ff9815de87861bc4388d22e6',
    '879ddf778e764ba4e334fc020cb8734bd57793c3f224ca442e7c71740a6d37ab',
  ],
  'next-middleware.ts': [
    '65c163cdb2ddda4fe53c1a3cd20aa6ab63ad7595a66985d9141d595374ecfab3',
    'a1c0c91a8302fe471b9fa557d24ce43e7b37c0ee0eb958c95cefef4a8e2bb6cc',
    '5596ac4fb57467c5d4ebcaaa22b5942b4c78db861af659905ac692747c19f37d',
    '5875fa453e082761431e89cb6e6d44175d445976a100964385d4e63b22c754d1',
  ],
  'next-guard.ts': [
    'e37c4d67619df9d850a7d94b567bd76841b6ac8e774a5b442689482f5374c451',
    'e2ce145198e1868eb8431b0ad79c70d70cae68fad7f35b03aeaaa968f1bf4199',
    '5b6cacd9e8ea0022dd590c789d02e7d6fc3d38ffe5fa55b7276c41af2ae79d21',
    '471ecb8b4c131d92d8f853a7f8ddaa763ad8baba33685e60f193c0aede796e66',
  ],
  'fetch-guard.ts': '1589a2f3538c4395e4dda65514148bab1d6897d145064f9b77960192f4e7efe9',
};
const identity = /const PS_SITE_UUID = "([^"]*)";/;
// How a guard loads its rules where its project needs more than the plain import (`jsonImportStyle`).
const JSON_IMPORT = 'import fallbackRules from "./rules.json";';
const JSON_LOADS: Record<JsonLoad, string> = {
  import: JSON_IMPORT,
  attribute: 'import fallbackRules from "./rules.json" with { type: "json" };',
  require: 'import fallbackRules = require("./rules.json");',
};
// As this writes them: an upgrade replaces only a helper it wrote unchanged. `matchesGuardTemplate` compares the syntax.
const plainJsonImport = (source: string) =>
  source.replace(JSON_LOADS.attribute, JSON_IMPORT).replace(JSON_LOADS.require, JSON_IMPORT);
const normalized = (source: string) => plainJsonImport(source).replace(identity, 'const PS_SITE_UUID = "__PATCHSTACK_SITE_UUID__";');

/** Whether `file` is this template as this or an earlier release wrote it, its site aside. */
export function writtenFromTemplate(cwd: string, file: string, template: string): boolean {
  const text = normalized(read(join(cwd, file)));
  return text === normalized(read(join(templatesDir(), template)))
    || (PREVIOUS[template] ?? []).includes(createHash('sha256').update(text).digest('hex'));
}

/** Install a missing helper or upgrade a known unmodified one, retaining its baked site UUID. */
export function installTemplate(cwd: string, file: string, template: string, jsonLoad: JsonLoad = 'import'): boolean {
  const plain = read(join(templatesDir(), template));
  const next = plain.replace(JSON_IMPORT, () => JSON_LOADS[jsonLoad]);
  const target = join(cwd, file);
  if (!existsSync(target)) {
    writeProjectFileSync(cwd, target, next);
    return true;
  }
  const previous = read(target);
  if (previous.replace(identity, '') === next.replace(identity, '')) return false;
  // The same guard but for the attribute: written again as this project needs it.
  if (normalized(previous) === normalized(next)) {
    const kept = identity.exec(previous)?.[1];
    writeProjectFileSync(cwd, target, kept ? next.replace(identity, () => `const PS_SITE_UUID = ${JSON.stringify(kept)};`) : next);
    return true;
  }
  const checksum = createHash('sha256').update(normalized(previous)).digest('hex');
  const known = PREVIOUS[template];
  if (typeof known === 'string' ? checksum !== known : !known?.includes(checksum)) {
    log(`${file} is customized or unrecognized — preserved; review its request/response wiring and rule-refresh settings manually.`);
    return false;
  }
  const site = identity.exec(previous)?.[1];
  writeProjectFileSync(cwd, target, site ? next.replace(identity, () => `const PS_SITE_UUID = ${JSON.stringify(site)};`) : next);
  log(`updated unchanged generated helper ${file}`);
  return true;
}
