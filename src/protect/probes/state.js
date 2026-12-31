// What the probe runtime writes for the guard, loaded with it (see `full.js`): the rule-state header a rule
// fetch carries, and the line a probe event is logged as. A guard whose probes never load carries none of it.

/** The activation state header stays well under common header size limits. */
const MAX_STATE_CHARS = 2048;

/** One line for a probe event: what the rule did, to which call, and in which request. */
export function describeProbeEvent(event) {
  let verb = event.blocked ? 'blocked' : event.action === 'block' ? 'would block' : 'flagged';
  if (event.inconclusive) verb = event.blocked ? 'blocked, as its check could not finish,' : 'could not finish checking, so let through,';
  else if (event.action === 'patch') verb = event.patched ? 'patched' : event.patchError ? 'could not patch' : 'would patch (monitor mode)';
  else if (event.unsafeConfiguration) verb = 'found an unsafe configuration passed to';
  else if (event.outsideRequest) verb = 'flagged';
  else if (event.action === 'block' && event.mode !== 'block') verb = 'would block (monitor mode)';
  const where = event.request ? ` in ${event.request.method ?? '?'} ${event.request.path ?? '?'}` : '';
  // In a request, it is where the call ran that lets it through: nothing there would catch the error.
  let why = !event.outsideRequest ? '' : event.request
    ? ', in a callback where stopping the call could end the process, so not blocked'
    : ', outside a request it could answer, so not blocked';
  if (event.action === 'patch') {
    if (event.patchError) why = `: ${event.patchError}; ${event.blocked ? 'the call was blocked' : 'the call ran unchanged'}`;
    else if (Array.isArray(event.changes) && event.changes.length > 0) {
      why = `: ${event.changes.slice(0, 4).map((c) => `${c.op} ${c.at} ${c.before} -> ${c.after}`).join('; ')}`;
    }
  }
  return `[patchstack] probe rule ${event.ruleId} ${verb} ${event.probe}${where}${why}`;
}

const TRUNCATED = ';truncated=1';

/**
 * A rule-state header within its bound. `keys` are the header's keys in order: one with `always` is
 * written even with nothing in it (`active=`), any other only when it holds something. `items` are the
 * entries in the order they are kept when the header must be cut: each is one entry (`text`) of `key`, and
 * `also` names the keys that annotate it with the same text (an active id's `restart` and `partial`, a
 * rejected id's `nonlinear`). An entry is kept with all its annotations or not at all, so an id never
 * appears without what is said about it; the first that does not fit ends the header, which then says
 * `;truncated=1`, all within MAX_STATE_CHARS.
 */
export function stateHeader(keys, items) {
  const lists = new Map(keys.map((k) => [k.name, []]));
  const write = () => keys
    .filter((k) => k.always || lists.get(k.name).length > 0)
    .map((k) => `${k.name}=${lists.get(k.name).join(',')}`)
    .join(';');
  for (const item of items) for (const name of [item.key, ...(item.also ?? [])]) lists.get(name).push(item.text);
  const whole = write();
  if (whole.length <= MAX_STATE_CHARS) return whole;
  for (const list of lists.values()) list.length = 0;
  const room = MAX_STATE_CHARS - TRUNCATED.length;
  // The length so far, kept in step with `lists`: a key's first entry adds the key itself where it was not
  // written yet, any later one a comma.
  let length = write().length;
  for (const item of items) {
    let added = 0;
    for (const name of [item.key, ...(item.also ?? [])]) {
      const key = keys.find((k) => k.name === name);
      const empty = lists.get(name).length === 0;
      added += item.text.length + (empty ? (key.always ? 0 : name.length + 2) : 1);
    }
    if (length + added > room) break;
    for (const name of [item.key, ...(item.also ?? [])]) lists.get(name).push(item.text);
    length += added;
  }
  return write() + TRUNCATED;
}

/**
 * The rule-state header for where the delivered probe rules stand (`now`, see `linkProbes`'
 * `activationState`).
 */
export function activationHeader(now) {
  // Half of a surrogate pair cannot be URL-encoded: it is sent as U+FFFD, so one odd id never stops the header.
  const ids = (list) => (list ?? []).map((e) => encodeURIComponent(String(typeof e === 'string' ? e : e.id).replace(/\p{Cs}/gu, '\uFFFD'))).join(',');
  // A rule that needs probes the build did not write (patch sites, return probes) is listed apart, as
  // needing a rebuild, from one this version cannot run at all.
  const unsupported = now.unsupported ?? [];
  const split = {
    ...now,
    unsupported: unsupported.filter((e) => typeof e === 'string' || !e.rebuild),
    rebuild: unsupported.filter((e) => typeof e !== 'string' && e.rebuild),
  };
  // Rules refused for a pattern outside the linear-time subset, named apart (also among `rejected`):
  // the rule needs rewriting, not a newer client. Only when there are any, before `rejected`.
  // Active patch and configuration rules that came after their package loaded (`restart`): they apply
  // to calls from now on, and objects built before keep their state until a restart. Active rules that
  // some loaded copies of their package, in range, run without, or that matched more functions than a
  // rule may probe (`partial`). Each only when there are any, after `active`. A header cut short keeps
  // an id with these together or leaves it out.
  const nonlinear = (now.rejected ?? []).filter((e) => typeof e === 'object' && /linear-time pattern/.test(String(e.reason)));
  const keys = [
    { name: 'active', always: true }, { name: 'restart' }, { name: 'partial' },
    ...['uninstrumented', 'unaffected', 'missing', 'pending', 'rebuild', 'unsupported'].map((name) => ({ name, always: true })),
    { name: 'nonlinear' }, { name: 'rejected', always: true },
  ];
  const annotated = (list, notes) => {
    const sets = notes.map(([name, entries]) => [name, new Set(ids(entries).split(',').filter(Boolean))]);
    return ids(list).split(',').filter(Boolean).map((text) => ({ text, also: sets.filter(([, set]) => set.delete(text)).map(([name]) => name) }));
  };
  const activeNotes = [['restart', now.restart], ['partial', now.partial]];
  const active = annotated(split.active, activeNotes).map((e) => ({ key: 'active', ...e }));
  // An annotation whose id is not among the active ones (it should be) still goes out, after them.
  const strays = activeNotes.flatMap(([name, entries]) => ids(entries).split(',').filter(Boolean)
    .filter((text) => !active.some((e) => e.text === text)).map((text) => ({ key: name, text })));
  const others = ['uninstrumented', 'unaffected', 'missing', 'pending', 'rebuild', 'unsupported']
    .flatMap((key) => ids(split[key]).split(',').filter(Boolean).map((text) => ({ key, text })));
  const rejected = annotated(now.rejected, [['nonlinear', nonlinear]]).map((e) => ({ key: 'rejected', ...e }));
  // The rules that name an advisory, grouped by it (`advisory=<advisory>:id+id,<advisory>:id`), so the version
  // bands of one advisory read together. Last, as the least needed: a header cut short drops it first,
  // and whole groups only, keeping `advisory=` itself. An advisory id holds none of `:+,;=`, and the rule
  // ids are URL-encoded.
  const advisories = now.advisories && typeof now.advisories === 'object' ? Object.keys(now.advisories).sort() : [];
  keys.push({ name: 'advisory', always: advisories.length > 0 });
  const groups = advisories.map((a) => ({ key: 'advisory', text: `${encodeURIComponent(a)}:${(now.advisories[a] ?? []).map((id) => encodeURIComponent(id)).join('+')}` }));
  return stateHeader(keys, [...active, ...strays, ...others, ...rejected, ...groups]);
}
