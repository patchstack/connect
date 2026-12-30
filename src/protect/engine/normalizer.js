/**
 * Request Normalization Pipeline
 *
 * Normalizes request data to prevent encoding-based bypass attacks.
 * This module handles URL encoding, HTML entities, SQL comments, and other
 * obfuscation techniques that attackers use to evade pattern matching.
 */
import { setOwn } from './own.js';
import { parseCookieHeader } from './cookies.js';

// Adapters preserve the transport's target before URL parsing can collapse dot segments. Registered, so
// a host seam that rebuilds a WHATWG Request (the scaffolded Fastify plugin) can set it on that Request
// as an own property without importing engine internals; a visitor has no way to set one.
export const REQUEST_TARGET = Symbol.for('@patchstack/connect.requestTarget');
export const REQUEST_PATH = Symbol('requestPath');
// The request as the transport delivered it, beside the normalized copy rules usually read. Keyed by a
// private symbol so no request field, and nothing a client sends, can stand in for it.
export const RAW_REQUEST = Symbol('rawRequest');
// Each multipart part's headers as sent, kept by the adapters that read the body bytes themselves. A
// private symbol for the same reason: a host field of any name cannot stand in for it.
export const MULTIPART_PARTS = Symbol('multipartParts');

// Node's default `maxHeadersCount`. A header list longer than this is not one Node itself would accept,
// so the rest is not read.
const MAX_RAW_HEADER_PAIRS = 2000;

/**
 * The request target and header list exactly as received, with where the target came from.
 *
 * `targetSource` is `transport` when the target is the request line itself: an adapter preserved it as
 * `REQUEST_TARGET`, or the request is a Node `IncomingMessage` (it has its own `rawHeaders`), whose `url`
 * and Express's `originalUrl` are the request-line bytes. Anything else is `url`: the path and query of a
 * URL a platform already parsed, which has resolved dot segments and turned `\` into `/`.
 */
function rawRequestOf(req) {
    const preserved = requestField(req, REQUEST_TARGET);
    const rawHeaders = requestField(req, 'rawHeaders');
    const fromNode = Array.isArray(rawHeaders);
    let target;
    let targetSource;
    if (typeof preserved === 'string') {
        target = preserved;
        targetSource = 'transport';
    } else {
        const url = requestField(req, 'originalUrl') ?? requestField(req, 'url');
        if (typeof url === 'string') {
            target = url;
            targetSource = fromNode ? 'transport' : 'url';
        }
    }

    // The header list is built on first use: every request carries this record, and few rules read it.
    const source = fromNode ? rawHeaders : requestField(req, 'headers');
    let headers = null;
    return {
        target,
        targetSource,
        headerNamesPreserved: fromNode,
        get headers() {
            if (headers === null) headers = fromNode ? rawHeaderPairs(source) : parsedHeaderPairs(source);
            return headers;
        },
    };
}

/** Node's `rawHeaders`, alternating names and values, as `[name, value]` pairs. */
function rawHeaderPairs(rawHeaders) {
    const pairs = [];
    const limit = Math.min(rawHeaders.length - (rawHeaders.length % 2), MAX_RAW_HEADER_PAIRS * 2);
    for (let i = 0; i < limit; i += 2) {
        const name = rawHeaders[i];
        const value = rawHeaders[i + 1];
        if (typeof name === 'string' && typeof value === 'string') pairs.push([name, value]);
    }
    return pairs;
}

/** A parsed header object as `[name, value]` pairs, one per value of a multi-valued header. */
function parsedHeaderPairs(parsed) {
    const pairs = [];
    if (parsed === null || typeof parsed !== 'object') return pairs;
    for (const name of Object.keys(parsed).slice(0, MAX_RAW_HEADER_PAIRS)) {
        const value = parsed[name];
        if (Array.isArray(value)) {
            for (const each of value) if (typeof each === 'string') pairs.push([name, each]);
        } else if (typeof value === 'string') {
            pairs.push([name, value]);
        }
    }
    return pairs;
}

/** Path only, split before one percent-decoding pass. No filesystem or text normalization. */
export function requestPath(target) {
    if (typeof target !== 'string') return undefined;
    if (/^https?:\/\//i.test(target)) {
        target = target.replace(/^https?:\/\/[^/?#]+/i, '');
        if (target === '' || target.startsWith('?') || target.startsWith('#')) target = '/' + target;
    }
    if (!target.startsWith('/')) return undefined;
    const path = target.split(/[?#]/, 1)[0];
    try {
        return decodeURIComponent(path);
    } catch {
        // An invalid encoded path has no decoded representation. Do not invent a partial one.
        return undefined;
    }
}


const HTML_ENTITIES = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&nbsp;': ' ',
    '&#x27;': "'",
    '&#x22;': '"',
    '&#x3C;': '<',
    '&#x3E;': '>',
    '&#x26;': '&',
    '&#34;': '"',
    '&#60;': '<',
    '&#62;': '>',
    '&#38;': '&'
};

const MAX_DECODE_ITERATIONS = 5;

export function normalize(value, options = {}) {
    if (typeof value !== 'string') {
        return value;
    }

    const opts = {
        urlDecode: true,
        htmlDecode: true,
        sqlComments: true,
        nullBytes: true,
        whitespace: true,
        ...options
    };

    let result = value;

    if (opts.nullBytes) {
        result = removeNullBytes(result);
    }

    if (opts.urlDecode) {
        result = urlDecode(result);
    }

    if (opts.htmlDecode) {
        result = htmlEntityDecode(result);
    }

    if (opts.sqlComments) {
        result = removeSqlComments(result);
    }

    if (opts.whitespace) {
        result = normalizeWhitespace(result);
    }

    return result;
}

export function urlDecode(value) {
    if (typeof value !== 'string') {
        return value;
    }

    let result = value;
    let previous = '';
    let iterations = 0;

    while (result !== previous && iterations < MAX_DECODE_ITERATIONS) {
        previous = result;
        iterations++;
        result = safeUrlDecode(result);
    }

    return result;
}

const utf8 = new TextDecoder();

/**
 * Percent-decode every well-formed escape, whatever else the value contains.
 *
 * A `%` that does not start an escape is kept as it is, and does not stop the escapes around it from being
 * decoded. Each run of escapes is decoded as UTF-8; bytes that are not valid UTF-8 become U+FFFD.
 */
export function safeUrlDecode(value) {
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
            return decodeURIComponent(run);
        } catch {
            const bytes = new Uint8Array(run.length / 3);
            for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
            return utf8.decode(bytes);
        }
    });
}

/**
 * A request target with `+` in its query read as a space, the way query-string parsers read it.
 *
 * Only the query is affected: a `+` in the path is a literal `+`. Apply this before percent-decoding, so
 * an encoded `%2B` still becomes a literal `+`.
 */
export function decodeQueryPlus(target) {
    if (typeof target !== 'string') return target;
    const query = target.indexOf('?');
    if (query === -1) return target;
    return target.slice(0, query + 1) + target.slice(query + 1).replace(/\+/g, ' ');
}

export function htmlEntityDecode(value) {
    // Every reference starts with `&`: without one there is nothing to decode.
    if (typeof value !== 'string' || !value.includes('&')) {
        return value;
    }

    let result = value;

    for (const [entity, char] of Object.entries(HTML_ENTITIES)) {
        result = result.split(entity).join(char);
    }

    return decodeHtmlEntities(result);
}

/**
 * Named entities decoded by `decodeHtmlEntities`: the ones that matter in injection contexts plus the
 * handful every encoder emits. Numeric references are decoded generally, decimal and hex.
 */
const NAMED_ENTITIES = {
    lt: '<', gt: '>', amp: '&', quot: '"', apos: "'",
    nbsp: '\u00a0', sol: '/', bsol: '\\', colon: ':', lpar: '(', rpar: ')', equals: '=', grave: '`',
    Tab: '\t', NewLine: '\n', semi: ';', excl: '!', num: '#', dollar: '$', percnt: '%', ast: '*',
};

/**
 * Decode HTML character references in one pass.
 *
 * The terminating `;` is optional, as it is for a browser reading a numeric reference: `&#58` and
 * `&#x3a` decode like `&#58;`. One pass means `&amp;lt;` becomes `&lt;`, not `<`.
 */
export function decodeHtmlEntities(input) {
    return input.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);?/g, (whole, body) => {
        if (body[0] === '#') {
            const hex = body[1] === 'x' || body[1] === 'X';
            const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
            if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
            try {
                return String.fromCodePoint(code);
            } catch {
                return whole;
            }
        }

        return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : whole;
    });
}

export function removeSqlComments(value) {
    if (typeof value !== 'string') {
        return value;
    }

    // Collapse inline block comments to a space (the anti-obfuscation goal). We must NOT strip the
    // line-comment forms (`--…`, `#…`) to end-of-line: on the WAF inspection path that DELETES
    // attacker-controlled spans from the value the engine sees while the app still processes the
    // original — e.g. `#<script>…` becomes empty and evades an XSS rule, though the browser still
    // runs it. Keeping the content only ever ADDS matches (more of the value is inspected), never
    // hides one. SQLi keyword detection is unaffected — the keywords remain visible.
    //
    // One left-to-right scan keeps this linear in the value's length: once an opener has no closer
    // after it, no later opener can have one either, so the rest is kept as it is. `/*!…*/` is an
    // ordinary block comment here.
    let result = '';
    let cursor = 0;
    while (cursor < value.length) {
        const open = value.indexOf('/*', cursor);
        if (open === -1) {
            break;
        }
        const close = value.indexOf('*/', open + 2);
        if (close === -1) {
            break;
        }
        result += value.slice(cursor, open) + ' ';
        cursor = close + 2;
    }

    return cursor === 0 ? value : result + value.slice(cursor);
}

export function removeNullBytes(value) {
    if (typeof value !== 'string') {
        return value;
    }

    let result = value.replace(/\x00/g, '');

    result = result.replace(/[\x01-\x08\x0B\x0C\x0E-\x1F]/g, '');

    return result;
}

export function normalizeWhitespace(value) {
    if (typeof value !== 'string') {
        return value;
    }

    let result = value.replace(/[\t\r\n\f\v]+/g, ' ');

    result = result.replace(/ {2,}/g, ' ');

    return result;
}

const MAX_RAW_CHARS = 1024 * 1024;
const MAX_RAW_NODES = 25_000;
const MAX_RAW_DEPTH = 200;
const MAX_RAW_ENTRIES = 2_000;

function serializeForRawDetection(body) {
    if (body === null || body === undefined) return '';
    if (typeof body === 'string') return body.slice(0, MAX_RAW_CHARS);

    const visited = new Set();
    const output = [];
    const stack = [{ kind: 'value', value: body, depth: 0, root: true }];
    let chars = 0;
    let nodes = 0;

    const append = (text) => {
        if (chars >= MAX_RAW_CHARS) return;
        const piece = String(text).slice(0, MAX_RAW_CHARS - chars);
        output.push(piece);
        chars += piece.length;
    };

    while (stack.length > 0 && chars < MAX_RAW_CHARS) {
        const task = stack.pop();
        if (task.kind === 'text') {
            append(task.text);
            continue;
        }
        if (task.kind === 'key') {
            append(boundedJsonString(task.value));
            append(':');
            continue;
        }

        nodes++;
        if (nodes > MAX_RAW_NODES) {
            append('"[NodeLimit]"');
            continue;
        }

        const value = task.value;
        if (value === null || value === undefined) {
            append(task.root ? '' : 'null');
            continue;
        }
        if (typeof value === 'string') {
            append(task.root ? value.slice(0, MAX_RAW_CHARS) : boundedJsonString(value));
            continue;
        }
        if (typeof value !== 'object') {
            append(String(value).slice(0, MAX_RAW_CHARS));
            continue;
        }
        if (visited.has(value)) {
            append('[Circular]');
            continue;
        }
        if (task.depth >= MAX_RAW_DEPTH) {
            append('"[DepthLimit]"');
            continue;
        }
        visited.add(value);

        if (Array.isArray(value)) {
            const length = Math.min(value.length, MAX_RAW_ENTRIES);
            const items = [];
            for (let i = 0; i < length; i++) {
                if (i > 0) items.push({ kind: 'text', text: ',' });
                items.push({ kind: 'value', value: readOwnValue(value, String(i)), depth: task.depth + 1, root: false });
            }
            if (value.length > length) {
                if (length > 0) items.push({ kind: 'text', text: ',' });
                items.push({ kind: 'text', text: '"[EntryLimit]"' });
            }
            stack.push({ kind: 'text', text: ']' });
            for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]);
            stack.push({ kind: 'text', text: '[' });
            continue;
        }

        let keys;
        try {
            // Includes non-enumerable own properties, including an own `__proto__` key.
            keys = Object.getOwnPropertyNames(value);
        } catch {
            append('"[Unreadable]"');
            continue;
        }
        const length = Math.min(keys.length, MAX_RAW_ENTRIES);
        const entries = [];
        for (let i = 0; i < length; i++) {
            const key = keys[i];
            if (i > 0) entries.push({ kind: 'text', text: ',' });
            // Defer stringifying the key until it reaches the output. A wide object with very long
            // names should not allocate rendered copies for siblings that the output cap will omit.
            entries.push({ kind: 'key', value: key });
            entries.push({ kind: 'value', value: readOwnValue(value, key), depth: task.depth + 1, root: false });
        }
        if (keys.length > length) {
            if (length > 0) entries.push({ kind: 'text', text: ',' });
            entries.push({ kind: 'text', text: '"[EntryLimit]":null' });
        }
        stack.push({ kind: 'text', text: '}' });
        for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i]);
        stack.push({ kind: 'text', text: '{' });
    }

    return output.join('');
}

function boundedJsonString(value) {
    return JSON.stringify(String(value).slice(0, MAX_RAW_CHARS));
}

function readOwnValue(value, key) {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : '[Accessor]';
    } catch {
        return '[Unreadable]';
    }
}

// The only fields a supported framework supplies through an inherited accessor: `headers` is a getter on
// `IncomingMessage.prototype`, and Express defines `query` on its request prototype. Every other field
// arrives as an own property — body parsers, cookie parsers and upload middleware all assign one, and the
// Node and Fetch adapters build their request shape as a literal.
const INHERITED_ACCESSORS = new Set(['headers', 'query']);

/**
 * A request field, taken only from the request itself.
 *
 * Evidence is what a request actually carried. A value reachable only through a prototype was carried by
 * nothing, and materialising it would let one write stand as request data and fire every rule that
 * matches it — arriving indistinguishable from a real body, query or header.
 *
 * An own property is evidence. Everything inherited is refused, with one exception: a getter on a
 * prototype, for the two fields above. That exception exists because requiring an own property would
 * discard how Node and Express really expose headers and the query string, and silently stop screening
 * the sources rules read most — a worse failure than the pollution it prevents.
 *
 * The exception is deliberately narrow in both directions. An inherited DATA property is refused however
 * it arrives, because a framework does not install request data that way and a write to a prototype does;
 * and `Object.prototype` is refused even for an accessor, because that is where a pollution primitive
 * lands.
 */
export function requestField(req, key) {
    if (req === null || typeof req !== 'object') return undefined;
    if (Object.hasOwn(req, key)) return req[key];
    if (!INHERITED_ACCESSORS.has(key)) return undefined;

    let holder = Object.getPrototypeOf(req);
    while (holder !== null && !Object.hasOwn(holder, key)) holder = Object.getPrototypeOf(holder);
    if (holder === null || holder === Object.prototype) return undefined;

    // An accessor, not a value parked on a prototype the request happens to inherit from.
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (typeof descriptor?.get !== 'function') return undefined;

    // Read through `req` so the accessor runs with the receiver it expects.
    return req[key];
}

export function normalizeRequest(req, options = {}) {
    // Prefer a caller-provided verbatim body string (set by the fetch/node adapters):
    // it preserves literal keys like `__proto__` that JSON.stringify drops, which is
    // what makes prototype-pollution rules on `raw` robust. Fall back to a
    // reconstruction from the parsed body (the Express path, which has no raw text).
    // Own property only: a `_rawBody` reachable through a polluted prototype is not something this
    // request carried, and accepting it here would let it stand as verbatim evidence on every path.
    const ownRaw = Object.hasOwn(req ?? {}, '_rawBody') && typeof req._rawBody === 'string';
    // Every field below comes through the same gate, because the reconstruction fallback reads the parsed
    // body: gating `_rawBody` alone would leave a polluted `body` serialised into raw evidence anyway.
    const body = requestField(req, 'body');
    const url = requestField(req, 'url');
    const rawBody = ownRaw
        ? req._rawBody
        : serializeForRawDetection(body ?? null);

    const headers = requestField(req, 'headers') || {};

    return {
        [RAW_REQUEST]: rawRequestOf(req),
        [REQUEST_PATH]: requestPath(requestField(req, REQUEST_TARGET)
            ?? requestField(req, 'originalUrl') ?? url),
        query: normalizeObject(requestField(req, 'query') || {}, options),
        body: normalizeObject(body || {}, options),
        headers: normalizeObject(headers, options),
        // Cookies are split into name/value pairs BEFORE their values are normalised, and normalised the
        // same way whether a framework parsed them or they come from the header — so a rule on a cookie
        // sees one value, independent of which cookie parser (if any) ran first.
        cookies: normalizeObject(cookieValues(requestField(req, 'cookies'), headers), options),
        url: normalize(decodeQueryPlus(url || ''), options),
        originalUrl: normalize(decodeQueryPlus(requestField(req, 'originalUrl') || url || ''), options),
        _rawBody: rawBody
    };
}

// The request's cookies as name → value: the ones a cookie parser already produced when there are any,
// otherwise the `Cookie` header's pairs.
function cookieValues(parsed, headers) {
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return parseCookieHeader(headers?.cookie);
}

// The same depth bound as the engine's leaf walk, so every value that walk reaches is normalized. Past
// it a sub-value is kept as it is (still matched, in its raw form) and `options.onLimit` is called.
const MAX_NORMALIZE_DEPTH = 1000;

/**
 * A copy of `value` with every string inside it normalized.
 *
 * Iterative, so depth cannot overflow the stack; the work is linear in the size of the value. A shared
 * or cyclic node is copied once, and array holes stay holes.
 */
export function normalizeObject(value, options = {}, depth = 0) {
    if (typeof value === 'string') {
        return normalize(value, options);
    }

    if (value === null || typeof value !== 'object') {
        return value;
    }

    if (depth >= MAX_NORMALIZE_DEPTH) {
        options.onLimit?.();
        return value;
    }

    const copies = new Map();
    const copyOf = (node) => {
        const copy = Array.isArray(node) ? new Array(node.length) : {};
        copies.set(node, copy);
        return copy;
    };
    const top = copyOf(value);
    const stack = [[value, top, depth]];

    while (stack.length > 0) {
        const [node, copy, level] = stack.pop();
        // An array's own indices are written directly: defining each one as a property turns a long array's
        // storage into a dictionary, which costs far more per element.
        // `__proto__` as an own key is defined, as on objects: assigned, it would set the copy's prototype.
        const put = Array.isArray(copy) ? (key, item) => { if (key === '__proto__') setOwn(copy, key, item); else copy[key] = item; } : (key, item) => setOwn(copy, key, item);

        for (const key of Object.keys(node)) {
            const child = node[key];

            if (typeof child === 'string') {
                put(key, normalize(child, options));
            } else if (child === null || typeof child !== 'object') {
                put(key, child);
            } else if (copies.has(child)) {
                put(key, copies.get(child));
            } else if (level + 1 >= MAX_NORMALIZE_DEPTH) {
                put(key, child);
                options.onLimit?.();
            } else {
                const childCopy = copyOf(child);
                put(key, childCopy);
                stack.push([child, childCopy, level + 1]);
            }
        }
    }

    return top;
}

export function createMatchVariants(value) {
    if (typeof value !== 'string') {
        return [value];
    }

    const variants = new Set();

    variants.add(value);

    const urlDecoded = urlDecode(value);
    variants.add(urlDecoded);

    const htmlDecoded = htmlEntityDecode(value);
    variants.add(htmlDecoded);

    const bothDecoded = htmlEntityDecode(urlDecoded);
    variants.add(bothDecoded);

    const normalized = normalize(value);
    variants.add(normalized);

    variants.add(value.toLowerCase());
    variants.add(normalized.toLowerCase());

    return Array.from(variants);
}

export const _testExports = {
    safeUrlDecode,
    serializeForRawDetection,
    HTML_ENTITIES,
    MAX_DECODE_ITERATIONS
};
