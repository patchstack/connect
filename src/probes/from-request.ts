// The request coordinates a `fromRequest` probe check compares with, from the build's input map: the
// inputs the map saw reach a call of the package (a flow into one of its modelled sinks, or a
// `dependencyInputFlows` link to any other API of it), addressed as request rules
// address them (`get.<name>`, `post.<path>`, `cookie.<name>`, `query`, `body`). A rule that names them
// reads only those inputs; one that names none compares with every query and body value.

import type { Endpoint } from '../map/types.js';
// The coordinates `fromRequest` accepts (`REQUEST_COORDINATE` in the probe checks).
const COORDINATE = /^(?:(?:get|post)\.[^\s]{1,256}|cookie\.[^\s.]{1,128}|query|body)$/;
/** Most coordinates one check lists. */
const MAX_COORDINATES = 64;

export interface FromRequestQuery {
  /** The package whose API receives the input. */
  package: string;
  /** Only this API (`request`, `default.get`), when given: the map's `api` or `symbol`. */
  api?: string;
  /** Only this zero-based argument, when given (links to APIs that are not modelled sinks carry one). */
  argumentIndex?: number;
}

/**
 * The coordinates of the inputs the map links to calls of `query.package`, each once, in the order the map
 * lists them; inputs with no exact runtime coordinate are left out. Empty when the map links none.
 */
export function fromRequestCoordinates(map: { endpoints?: Endpoint[] } | null | undefined, query: FromRequestQuery): string[] {
  const out: string[] = [];
  for (const endpoint of map?.endpoints ?? []) {
    const byId = new Map((endpoint.inputs ?? []).map((input) => [input.id, input]));
    const add = (inputId: string) => {
      const coordinate = byId.get(inputId)?.runtimeParameter;
      if (typeof coordinate === 'string' && COORDINATE.test(coordinate) && !out.includes(coordinate)) out.push(coordinate);
      return out.length >= MAX_COORDINATES;
    };
    // A modelled sink (an HTTP client, a database driver): its operation is the API called. Only proven
    // links: a flow the map merely suspects names no input that reaches the call. A sink flow carries no
    // argument position, so a query for one argument reads the dependency call links alone. The keyless
    // `query` and `body` coordinates need no deep-key capability here: a check reads them whole.
    for (const flow of query.argumentIndex === undefined ? endpoint.flows ?? [] : []) {
      if (flow.sink?.package !== query.package) continue;
      if (flow.confidence !== 'exact-local' && flow.confidence !== 'transformed-local') continue;
      if (query.api !== undefined && flow.sink.op !== query.api) continue;
      if (add(flow.inputId)) return out;
    }
    for (const flow of endpoint.dependencyInputFlows ?? []) {
      if (flow.package !== query.package) continue;
      if (query.api !== undefined && flow.api !== query.api && flow.symbol !== query.api) continue;
      if (query.argumentIndex !== undefined && flow.argumentIndex !== query.argumentIndex) continue;
      if (add(flow.inputId)) return out;
    }
  }
  return out;
}
