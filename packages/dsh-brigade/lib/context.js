/**
 * Effective working directory for an Agent.
 *
 * `agent.session.header.cwd` is the directory the session STARTED in; the Host's
 * `workingDirectory` service owns the current one (the `working_directory` tool
 * changes it). Tools must anchor on the live value, or every call after a `cd`
 * would still resolve the old repository.
 */
let resolver;

export function setCwdResolver(fn) {
  resolver = fn;
}

export function cwdFor(agent) {
  try {
    const resolved = resolver?.(agent);
    if (typeof resolved === 'string' && resolved !== '') return resolved;
  } catch {
    /* fall through to the session header */
  }
  return agent?.session?.header?.cwd ?? process.cwd();
}
