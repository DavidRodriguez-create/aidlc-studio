import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', () => ({ access: vi.fn() }));
vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: { fsPath: '/workspace/my project' } }],
  },
  window: {
    showQuickPick: vi.fn(),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showInputBox: vi.fn(),
    createTerminal: vi.fn(() => ({ show: vi.fn() })),
  },
  env: { clipboard: { writeText: vi.fn() } },
  commands: { executeCommand: vi.fn() },
}));

import * as vscode from 'vscode';
import * as path from 'node:path';
import { access } from 'node:fs/promises';
import { findOnPath, launchWorkflowInCli } from './workflowLauncher';
import { StartWorkflowCommand } from '../commands/startWorkflow';

const channel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel;
const bin = '/home/user/.local/bin';
const installed = (...names: string[]) => vi.mocked(access).mockImplementation(async (file) => {
  if (!names.some((name) => String(file) === path.join(bin, name))) {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }
});
const pick = (index: number) => vi.mocked(vscode.window.showQuickPick)
  .mockImplementation(async (items) => (await items)[index]);
const originalPath = process.env.PATH;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PATH = ['/usr/bin', bin].join(path.delimiter);
  installed('copilot', 'kiro-cli');
  vscode.workspace.isTrusted = true;
  return () => { process.env.PATH = originalPath; };
});

describe('findOnPath', () => {
  it('returns the first executable PATH entry', async () => {
    await expect(findOnPath('kiro-cli', process.env.PATH, 'linux')).resolves.toBe(path.join(bin, 'kiro-cli'));
    await expect(findOnPath('missing', process.env.PATH, 'linux')).resolves.toBeUndefined();
    await expect(findOnPath('copilot', '', 'linux')).resolves.toBeUndefined();
  });

  it('only accepts real executables on Windows, never .cmd shims', async () => {
    installed('copilot.cmd', 'kiro-cli.exe');
    await expect(findOnPath('copilot', process.env.PATH, 'win32')).resolves.toBeUndefined();
    await expect(findOnPath('kiro-cli', process.env.PATH, 'win32')).resolves.toBe(path.join(bin, 'kiro-cli.exe'));
  });
});

describe('launchWorkflowInCli', () => {
  it('keeps the editor-chat flow without asking when no CLI is installed', async () => {
    installed();
    await expect(launchWorkflowInCli('/aidlc', channel)).resolves.toBe(false);
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  });

  it('offers the editor chat first, then only the installed CLIs', async () => {
    installed('kiro-cli');
    pick(0);
    await expect(launchWorkflowInCli('/aidlc', channel)).resolves.toBe(false);
    const items = (await vi.mocked(vscode.window.showQuickPick).mock.calls[0][0]) as { id: string }[];
    expect(items.map((item) => item.id)).toEqual(['editor-chat', 'kiro']);
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
  });

  it.each([
    [1, 'GitHub Copilot CLI', 'copilot', ['-i', '/aidlc build $(not-a-shell-command)']],
    [2, 'Kiro CLI', 'kiro-cli', ['chat', '/aidlc build $(not-a-shell-command)']],
  ])('launches choice %i (%s) with the prompt as a process argument', async (index, label, binary, args) => {
    pick(index);
    await expect(launchWorkflowInCli('/aidlc build $(not-a-shell-command)', channel)).resolves.toBe(true);
    expect(vscode.window.createTerminal).toHaveBeenCalledWith({
      name: `AIDLC - ${label}`,
      shellPath: path.join(bin, binary),
      shellArgs: args,
      cwd: vscode.workspace.workspaceFolders![0].uri,
    });
    expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('does nothing when the picker is cancelled', async () => {
    vi.mocked(vscode.window.showQuickPick).mockResolvedValue(undefined);
    await expect(launchWorkflowInCli('/aidlc', channel)).resolves.toBe(true);
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
  });

  it('does not launch in an untrusted workspace', async () => {
    vscode.workspace.isTrusted = false;
    pick(1);
    await expect(launchWorkflowInCli('/aidlc', channel)).resolves.toBe(true);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('trust'));
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
  });

  it('routes new and continued workflows through the CLI choice', async () => {
    installed('copilot');
    pick(1);
    vi.mocked(vscode.window.showInputBox).mockResolvedValue('Build inventory');
    const quickPick = vi.mocked(vscode.window.showQuickPick);
    quickPick.mockImplementationOnce(async () => ({ label: 'feature', scope: 'feature' }) as vscode.QuickPickItem);
    const state = { getCurrentState: vi.fn().mockResolvedValue(null) };
    const command = new StartWorkflowCommand(
      state as unknown as import('./stateManager').StateManager, channel
    );
    await command.execute();
    await command.continueWorkflow();
    expect(vi.mocked(vscode.window.createTerminal).mock.calls.map(([options]) => options?.shellArgs?.at(-1))).toEqual([
      '/aidlc feature Build inventory',
      '/aidlc please continue the workflow for the current intent',
    ]);
  });
});
