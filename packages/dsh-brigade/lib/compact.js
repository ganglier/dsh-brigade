/**
 * Token-budget compaction for the eight tool schemas.
 *
 * Every request carries the full JSON schema of every visible tool. The verbose
 * prose belongs in the repository documentation and the prompt section; the
 * model needs field names, enums and the one rule it cannot infer. Measured on
 * 0.19.0, the eight tools' parameters total 8,707 chars raw and 6,974 after this
 * pass (-19.9%); full definitions (name + description + parameters) go 10,687 to
 * 8,954 — pure per-request overhead, repeated even in workspaces where brigade
 * cannot run.
 *
 * This keeps every field and constraint, and drops only descriptions the field
 * name already states.
 */
export function compactTool(definition) {
  // Clone only the schema tree: the definition also carries `execute` (a
  // function) and host option objects that structuredClone refuses to copy.
  const compacted = {
    ...definition,
    parameters: definition.parameters ? structuredClone(definition.parameters) : definition.parameters,
  };
  const props = compacted.parameters?.properties;
  if (!props) return compacted;
  if (compacted.name === 'brigade_plan') {
    const node = props.nodes?.items?.properties ?? {};
    for (const key of [
      'task_id', 'parent_id', 'read_only_none_reason', 'level', 'agent_target', 'resources',
      // Self-describing fields: name, enum and array shape carry the meaning.
      'title', 'intent', 'flow', 'max_files', 'depends_on', 'serial_after', 'order', 'template',
      'affinity_key', 'memory_scope', 'contracts',
    ]) {
      if (node[key]) delete node[key].description;
    }
    // The acceptance item carries the judge shape; its prose lives in the tool
    // description instead of every request.
    const accept = node.accept?.items ?? {};
    for (const key of ['cmd', 'expect', 'judge']) {
      if (accept.properties?.[key]) delete accept.properties[key].description;
    }
    for (const value of Object.values(accept.properties?.judge?.properties ?? {})) delete value.description;
  }
  if (compacted.name === 'brigade_update') {
    for (const value of Object.values(props.patch?.properties ?? {})) delete value.description;
  }
  if (compacted.name === 'brigade_post') {
    for (const [key, value] of Object.entries(props)) {
      if (key === 'kind' || key === 'ttl') continue;
      delete value.description;
    }
  }
  if (compacted.name === 'brigade_claim') {
    if (props.agent_target) delete props.agent_target.description;
    if (props.kind) delete props.kind.description;
  }
  return compacted;
}
