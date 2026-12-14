import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Carrega KEY=VALUE de um arquivo sem sobrescrever variáveis já definidas. Nunca loga valores. */
export function loadDotEnv(file: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
  return true;
}

/** Ordem: SIMULADOR_ENV_FILE, ~/.config/simulador_mcp/{credenciais,santander_client}.env, ./.env (ao lado do código). */
export function loadEnv(): void {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const files = [
    process.env.SIMULADOR_ENV_FILE,
    path.join(os.homedir(), ".config", "simulador_mcp", "credenciais.env"),
    path.join(os.homedir(), ".config", "simulador_mcp", "santander_client.env"),
    path.join(here, ".env"),
  ].filter(Boolean) as string[];
  for (const f of files) loadDotEnv(f);
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variável de ambiente ${name} não definida.`);
  return v;
}
