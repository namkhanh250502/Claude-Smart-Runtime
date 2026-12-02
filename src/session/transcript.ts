import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Claude Code's config dir: CLAUDE_CONFIG_DIR, else ~/.claude. Read-only for CSR. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
}

/**
 * The folder Claude Code keeps a working directory's transcripts in: the real
 * path with every character other than a letter or digit replaced by `-`
 * (observed on 2.1.334: /private/tmp/a b → -private-tmp-a-b).
 */
export function projectDirName(cwd: string): string {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    /* a cwd that no longer exists: use it as given */
  }
  return real.replace(/[^A-Za-z0-9]/g, '-');
}

/** Path of a session's transcript (JSONL), or null when Claude Code has none for it. */
export function findTranscript(
  claudeSessionId: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!/^[A-Za-z0-9-]+$/.test(claudeSessionId)) return null;
  const projects = join(claudeConfigDir(env), 'projects');
  const direct = join(projects, projectDirName(cwd), `${claudeSessionId}.jsonl`);
  if (existsSync(direct)) return direct;
  // The encoding is Claude Code's, not a contract: fall back to looking in every project folder.
  if (!existsSync(projects)) return null;
  for (const dir of readdirSync(projects)) {
    const p = join(projects, dir, `${claudeSessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}
