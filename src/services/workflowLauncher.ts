import * as vscode from 'vscode';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';

interface CliProvider {
  id: 'copilot' | 'kiro';
  label: string;
  description: string;
  binary: string;
  /** Arguments that open an interactive session whose first message is the prompt. */
  args: (prompt: string) => string[];
}

const providers: CliProvider[] = [
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    description: 'Run the workflow in a terminal',
    binary: 'copilot',
    args: (prompt) => ['-i', prompt],
  },
  {
    id: 'kiro',
    label: 'Kiro CLI',
    description: 'Run the workflow in a terminal',
    binary: 'kiro-cli',
    args: (prompt) => ['chat', prompt],
  },
];

const editorChat = {
  id: 'editor-chat',
  label: 'Editor chat',
  description: 'Copy the command and paste it in this editor\'s chat',
} as const;

/**
 * Windows terminals can only start real executables directly; .cmd/.bat shims
 * would need a shell, which could interpret the prompt.
 */
function candidateNames(binary: string, platform: NodeJS.Platform): string[] {
  return platform === 'win32' ? [`${binary}.exe`, `${binary}.com`] : [binary];
}

async function isExecutable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(file, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Returns the first matching executable on PATH, or undefined. */
export async function findOnPath(
  binary: string,
  envPath: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  const dirs = (envPath ?? '').split(path.delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    for (const name of candidateNames(binary, platform)) {
      const file = path.join(dir, name);
      if (await isExecutable(file, platform)) {
        return file;
      }
    }
  }
  return undefined;
}

/**
 * Offers the installed Copilot CLI / Kiro CLI next to the editor chat and, when
 * a CLI is chosen, opens it in an integrated terminal with the `/aidlc` prompt
 * as its first message. The prompt is passed as a process argument, never typed
 * into a shell.
 *
 * Returns false when the caller should use the editor-chat (clipboard) flow:
 * no CLI is installed, or the editor chat was chosen.
 */
export async function launchWorkflowInCli(
  prompt: string,
  output: vscode.OutputChannel
): Promise<boolean> {
  const available: { provider: CliProvider; file: string }[] = [];
  for (const provider of providers) {
    const file = await findOnPath(provider.binary);
    if (file) {
      available.push({ provider, file });
    }
  }
  if (available.length === 0) {
    return false;
  }

  const choice = await vscode.window.showQuickPick(
    [
      editorChat,
      ...available.map(({ provider, file }) => ({
        id: provider.id,
        label: provider.label,
        description: provider.description,
        detail: file,
      })),
    ],
    { title: 'AIDLC - Where should the workflow run?', placeHolder: 'Choose the editor chat or an installed CLI' }
  );
  if (!choice) {
    return true;
  }
  if (choice.id === editorChat.id) {
    return false;
  }
  const selected = available.find(({ provider }) => provider.id === choice.id);
  if (!selected) {
    return false;
  }

  try {
    if (!vscode.workspace.isTrusted) {
      throw new Error('Review and trust the workspace before launching a workflow.');
    }
    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace) {
      throw new Error('Open a workspace folder first.');
    }
    const terminal = vscode.window.createTerminal({
      name: `AIDLC - ${selected.provider.label}`,
      shellPath: selected.file,
      shellArgs: selected.provider.args(prompt),
      cwd: workspace.uri,
    });
    terminal.show();
    output.appendLine(`Started the workflow in ${selected.provider.label} (${selected.file}).`);
    vscode.window.showInformationMessage(
      `Started the workflow in ${selected.provider.label}. Approve stages in that terminal.`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`Workflow launch failed: ${message}`);
    await vscode.window.showErrorMessage(`Workflow launch failed: ${message}`);
  }
  return true;
}
