import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface TempGitRepo {
  readonly path: string;
  writeFile(relPath: string, content: string): Promise<void>;
  readFile(relPath: string): Promise<string>;
  git(args: string[], cwd?: string): string;
  logCount(cwd?: string): number;
  listCheckpointRefs(cwd?: string): string[];
  statusPorcelain(cwd?: string): string;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Prism E2E",
  GIT_AUTHOR_EMAIL: "e2e@prismrover.local",
  GIT_COMMITTER_NAME: "Prism E2E",
  GIT_COMMITTER_EMAIL: "e2e@prismrover.local",
};

function runGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
}

export async function createTempGitRepo(
  parentDir: string,
  name = "demo-repo",
  initialFiles?: Record<string, string>,
): Promise<TempGitRepo> {
  const repoPath = join(parentDir, name);
  await mkdir(repoPath, { recursive: true });
  runGit(["init", "-q", "-b", "main"], repoPath);
  runGit(["config", "user.name", "Prism E2E"], repoPath);
  runGit(["config", "user.email", "e2e@prismrover.local"], repoPath);

  const files: Record<string, string> = initialFiles ?? {
    "README.md": "# PrismRover E2E Demo\n\nBaseline repository for isolated E2E verification.\n",
    "src/app.ts": [
      "export function greet(name: string): string {",
      "  return `Hello, ${name}!`;",
      "}",
      "",
      "export const VERSION = '1.0.0';",
      "",
    ].join("\n"),
  };

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoPath, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  runGit(["add", "-A"], repoPath);
  runGit(["commit", "-q", "-m", "chore: initial e2e fixture commit"], repoPath);

  return {
    path: repoPath,
    async writeFile(relPath: string, content: string): Promise<void> {
      const abs = join(repoPath, relPath);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    },
    async readFile(relPath: string): Promise<string> {
      return readFile(join(repoPath, relPath), "utf8");
    },
    git(args: string[], cwd = repoPath): string {
      return runGit(args, cwd);
    },
    logCount(cwd = repoPath): number {
      const out = runGit(["rev-list", "--count", "HEAD"], cwd);
      return Number.parseInt(out, 10);
    },
    listCheckpointRefs(cwd = repoPath): string[] {
      const out = runGit(
        ["for-each-ref", "--format=%(refname)", "refs/prover/checkpoints"],
        cwd,
      );
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    },
    statusPorcelain(cwd = repoPath): string {
      return runGit(["status", "--porcelain"], cwd);
    },
  };
}
