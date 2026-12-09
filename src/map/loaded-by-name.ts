import type { RawImport } from './imports.js';

// Packages an app loads by NAME rather than by import.
//
// `app.set('view engine', 'ejs')` makes Express `require('ejs')` on the first render; `knex({ client: 'pg' })`
// and Sequelize's `dialect: 'postgres'` load the database driver the same way. The app never imports those
// packages, so the import inventory left them out, and a server reading the inventory reported them
// "not imported" while every request ran them. This records the well-known forms as import edges.
//
// A text scan, not a parse: it runs on every file at scanner cost. A match inside a comment adds an edge
// that is not real, which can only make a package read as used: the direction that keeps a finding
// counted. Names are not recoverable, so these edges are always name-incomplete.

const NAME = '[@a-z0-9][\\w@./-]*';

/** Driver packages behind a knex `client` or TypeORM `type`. */
const SQL_CLIENTS: Record<string, string[]> = {
  pg: ['pg'], postgres: ['pg'], postgresql: ['pg'], cockroachdb: ['pg'], redshift: ['pg'], pgnative: ['pg-native'],
  mysql: ['mysql', 'mysql2'], mysql2: ['mysql2'], mariadb: ['mysql', 'mysql2', 'mariadb'],
  sqlite: ['sqlite3'], sqlite3: ['sqlite3'], 'better-sqlite3': ['better-sqlite3'],
  oracledb: ['oracledb'], oracle: ['oracledb'], mssql: ['tedious', 'mssql'], tedious: ['tedious'],
};

/** Driver packages behind a Sequelize `dialect`. */
const SEQUELIZE_DIALECTS: Record<string, string[]> = {
  postgres: ['pg', 'pg-hstore'], mysql: ['mysql2'], mariadb: ['mariadb'], sqlite: ['sqlite3'],
  mssql: ['tedious'], oracle: ['oracledb'], db2: ['ibm_db'], snowflake: ['snowflake-sdk'],
};

function isPackage(name: string): boolean {
  return !name.startsWith('.') && !name.startsWith('/') && !name.includes('://');
}

export function loadedByName(text: string): RawImport[] {
  const found: Array<{ specifier: string; index: number }> = [];
  const add = (packages: string[], index: number) => {
    for (const specifier of packages) found.push({ specifier, index });
  };
  const addDriver = (table: Record<string, string[]>, name: string, index: number) => {
    const key = name.toLowerCase();
    if (Object.hasOwn(table, key)) add(table[key]!, index);
  };

  // Express: app.set('view engine', 'ejs') requires the package named after the engine.
  for (const m of text.matchAll(new RegExp(`\\.set\\(\\s*['"]view engine['"]\\s*,\\s*['"\`](${NAME})['"\`]`, 'gi'))) {
    if (isPackage(m[1]!)) add([m[1]!.toLowerCase()], m.index ?? 0);
  }

  if (/\bknex\b/.test(text)) {
    for (const m of text.matchAll(/\bclient\s*:\s*['"`]([\w-]+)['"`]/g)) {
      addDriver(SQL_CLIENTS, m[1]!, m.index ?? 0);
    }
  }

  if (/\bsequelize\b/i.test(text)) {
    for (const m of text.matchAll(/\bdialect\s*:\s*['"`]([\w-]+)['"`]/g)) {
      addDriver(SEQUELIZE_DIALECTS, m[1]!, m.index ?? 0);
    }
  }

  if (/\btypeorm\b/.test(text)) {
    for (const m of text.matchAll(/\btype\s*:\s*['"`]([\w-]+)['"`]/g)) {
      addDriver(SQL_CLIENTS, m[1]!, m.index ?? 0);
    }
  }

  // pino transports: { target: 'pino-pretty' } is loaded in a worker by name.
  if (/\bpino\b/.test(text)) {
    for (const m of text.matchAll(new RegExp(`\\btarget\\s*:\\s*['"\`](${NAME})['"\`]`, 'g'))) {
      if (isPackage(m[1]!)) add([m[1]!], m.index ?? 0);
    }
  }

  let line = 1;
  let offset = 0;
  return found.sort((a, b) => a.index - b.index).map(({ specifier, index }) => {
    while (offset < index) {
      if (text.charCodeAt(offset++) === 10) line++;
    }
    return { specifier, names: [], line };
  });
}
