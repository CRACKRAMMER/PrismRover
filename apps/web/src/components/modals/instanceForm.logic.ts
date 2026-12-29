export type EnvPair = { key: string; value: string };

export function instanceVariables(rows: EnvPair[]) {
  const vars: Record<string,string> = Object.create(null);
  const keys = new Set<string>();
  for (const {key, value} of rows) {
    const name=key.trim(), normal=name.toUpperCase();
    if (!name && !value) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || /[\0\r\n]/.test(value)
        || keys.has(normal) || ["__proto__","constructor","prototype"].includes(name)) return null;
    vars[name]=value;
    keys.add(normal);
  }
  return vars;
}

export function homeKey(driver:string) {
  switch(driver) {
    case "codex": return "CODEX_HOME";
    case "claude_code": return "CLAUDE_CONFIG_DIR";
    case "pi": return "PI_CODING_AGENT_DIR";
    case "opencode": return "OPENCODE_CONFIG_DIR";
    default: return "XDG_CONFIG_HOME";
  }
}
