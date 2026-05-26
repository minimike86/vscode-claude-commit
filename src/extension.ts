import * as vscode from 'vscode';
import { spawn } from 'node:child_process';

/**
 * Minimal Git extension surface — VS Code exposes more, but we only need
 * the repo list, its root, and its input box.
 */
interface GitRepository {
  rootUri: vscode.Uri;
  inputBox: { value: string };
}
interface GitAPI {
  repositories: GitRepository[];
}
interface GitExports {
  getAPI(version: 1): GitAPI;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('claudeCommit.generate', () => generate()),
  );
}

export function deactivate(): void {
  // Nothing persistent to tear down.
}

async function generate(): Promise<void> {
  const repo = await pickRepo();
  if (!repo) return;

  const cwd = repo.rootUri.fsPath;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.SourceControl,
      title: 'Generating commit message…',
    },
    async () => {
      try {
        const diff = await runGit(cwd, ['diff', '--staged']);
        if (!diff.trim()) {
          vscode.window.showInformationMessage(
            'No staged changes — stage something first, then click the sparkle.',
          );
          return;
        }

        // Optional but useful: feed in recent subject lines so the model
        // matches this repo's voice (e.g. lowercase vs Title Case).
        const recentLog = await runGit(cwd, ['log', '-10', '--format=%s']).catch(() => '');

        const message = await runClaude(cwd, diff, recentLog);
        const cleaned = stripWrapping(message);
        if (!cleaned) {
          vscode.window.showWarningMessage('Claude returned an empty response.');
          return;
        }
        repo.inputBox.value = cleaned;
      } catch (e) {
        const err = e as Error;
        vscode.window.showErrorMessage(`Claude Commit: ${err.message}`);
      }
    },
  );
}

async function pickRepo(): Promise<GitRepository | undefined> {
  const ext = vscode.extensions.getExtension<GitExports>('vscode.git');
  if (!ext) {
    vscode.window.showErrorMessage(
      'The built-in Git extension is required but is not active.',
    );
    return undefined;
  }
  const exports = ext.isActive ? ext.exports : await ext.activate();
  const api = exports.getAPI(1);
  if (api.repositories.length === 0) {
    vscode.window.showErrorMessage('No Git repository found in this workspace.');
    return undefined;
  }
  if (api.repositories.length === 1) {
    return api.repositories[0];
  }
  // Multi-root: ask which repo to target.
  const pick = await vscode.window.showQuickPick(
    api.repositories.map((r, i) => ({
      label: r.rootUri.fsPath,
      index: i,
    })),
    { placeHolder: 'Which repository?' },
  );
  return pick ? api.repositories[pick.index] : undefined;
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', args, { cwd });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    proc.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    proc.on('error', (e) => reject(new Error(`git failed to start: ${e.message}`)));
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(err.trim() || `git exited ${code}`));
      else resolve(out);
    });
  });
}

function buildPrompt(diff: string, recentLog: string, extra: string, maxBytes: number): string {
  const truncated =
    diff.length > maxBytes
      ? diff.slice(0, maxBytes) + '\n\n[diff truncated — only the first portion shown]'
      : diff;
  return [
    'Write a Conventional Commits message for the staged git diff at the bottom of this prompt.',
    '',
    'Rules:',
    '- Format: <type>(<optional scope>): <subject>',
    '- Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore',
    '- Subject: imperative mood, ≤72 chars, no trailing period',
    '- If the change is non-trivial, add a blank line then 1–3 short body lines explaining WHY (not WHAT — the diff says WHAT)',
    '- Match the casing/voice of the recent commit subjects below',
    '- Output ONLY the commit message text. No markdown fences, no quotes, no preamble like "Here is the commit message".',
    extra ? `\nAdditional instructions:\n${extra}` : '',
    '',
    'Recent commit subjects (style reference):',
    recentLog.trim() || '(no prior commits)',
    '',
    'Staged diff:',
    truncated,
  ]
    .filter((s) => s !== '')
    .join('\n');
}

function runClaude(cwd: string, diff: string, recentLog: string): Promise<string> {
  const config = vscode.workspace.getConfiguration('claudeCommit');
  const cliPath = config.get<string>('cliPath') || 'claude';
  const maxBytes = config.get<number>('maxDiffBytes') ?? 60000;
  const extra = config.get<string>('extraInstructions') || '';
  const prompt = buildPrompt(diff, recentLog, extra, maxBytes);

  return new Promise((resolve, reject) => {
    const proc = spawn(cliPath, ['-p', '--output-format', 'text'], {
      cwd,
      // On Windows, `claude` is typically a .cmd shim that spawn() can't
      // resolve without a shell. Harmless on POSIX.
      shell: process.platform === 'win32',
    });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    proc.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    proc.on('error', (e) => {
      reject(
        new Error(
          `Could not run "${cliPath}". Make sure the Claude Code CLI is ` +
            `installed and on PATH, or set "claudeCommit.cliPath" in your ` +
            `settings. (${e.message})`,
        ),
      );
    });
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(err.trim() || `claude exited with code ${code}`));
        return;
      }
      resolve(out);
    });

    proc.stdin.write(prompt);
    proc.stdin.end();
  });
}

/**
 * Defensive cleanup. The prompt tells Claude not to wrap output in markdown
 * fences or quotes, but models occasionally do anyway. Strip those without
 * being aggressive enough to chew real content.
 */
function stripWrapping(text: string): string {
  let t = text.trim();
  if (t.startsWith('```')) {
    const firstNl = t.indexOf('\n');
    if (firstNl > 0) t = t.slice(firstNl + 1);
    const lastFence = t.lastIndexOf('```');
    if (lastFence !== -1) t = t.slice(0, lastFence);
  }
  // Some models echo "Commit message:" before the actual content.
  t = t.replace(/^\s*(commit message|here(?:'s| is) the commit message)\s*:?\s*\n/i, '');
  return t.trim();
}
