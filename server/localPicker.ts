import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { relativePathSchema, windowsPathSchema } from '../shared/actions.ts';
import { fileKind } from '../shared/files.ts';
import type { LocalPickerRequest, LocalPickerResult } from '../shared/files.ts';
import { AppError } from './filesystem.ts';
import type { createResources } from './resources.ts';
import type { RootStore } from './roots.ts';

const pickerSettings = {
  markdown: { title: '选择 Markdown 笔记', filter: 'Markdown (*.md)|*.md' },
  pdf: { title: '选择 PDF 文件', filter: 'PDF (*.pdf)|*.pdf' },
  video: { title: '选择本地课程视频', filter: '视频 (*.mp4;*.webm;*.m4v)|*.mp4;*.webm;*.m4v' },
  'obsidian-note': { title: '选择 Obsidian 库中的笔记', filter: 'Markdown (*.md)|*.md' },
  'obsidian-vault': { title: '选择 Obsidian 库的根目录', filter: '' },
  'vscode-file': { title: '选择在 VS Code 中打开的文件', filter: '所有文件 (*.*)|*.*' },
  'vscode-folder': { title: '选择 VS Code 项目目录', filter: '' },
  'root-folder': { title: '选择要授权的目录', filter: '' },
} satisfies Record<LocalPickerRequest['kind'], { title: string; filter: string }>;

const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
if ($env:MLW_PICKER_FILTER) {
  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Title = $env:MLW_PICKER_TITLE
  $dialog.Filter = $env:MLW_PICKER_FILTER
  $dialog.InitialDirectory = $env:MLW_PICKER_DIRECTORY
  $dialog.CheckFileExists = $true
  $dialog.Multiselect = $false
  $dialog.RestoreDirectory = $true
} else {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = $env:MLW_PICKER_TITLE
  $dialog.SelectedPath = $env:MLW_PICKER_DIRECTORY
  $dialog.ShowNewFolderButton = $false
}
try {
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    if ($env:MLW_PICKER_FILTER) { [Console]::Write($dialog.FileName) }
    else { [Console]::Write($dialog.SelectedPath) }
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`;

export type ChooseLocalPath = (kind: LocalPickerRequest['kind'], directory: string, signal: AbortSignal) => Promise<string | null>;

const chooseOnWindows: ChooseLocalPath = async (kind, directory, signal) => {
  if (process.platform !== 'win32' || !process.env.SystemRoot) {
    throw new AppError(501, 'picker_unsupported', '本机文件选择器需要 Windows 桌面，仍可手动填写路径。');
  }
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { title, filter } = pickerSettings[kind];
  try {
    const { stdout } = await promisify(execFile)(executable, [
      '-NoLogo', '-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ], {
      env: { ...process.env, MLW_PICKER_TITLE: title, MLW_PICKER_FILTER: filter, MLW_PICKER_DIRECTORY: directory },
      windowsHide: true, timeout: 300_000, maxBuffer: 64 * 1024, signal,
    });
    return stdout || null;
  } catch {
    throw new AppError(503, 'picker_unavailable', '无法完成 Windows 文件选择。请在桌面环境打开工作台，或手动填写路径。');
  }
};

async function identifyObsidian(path: string, note: boolean): Promise<LocalPickerResult> {
  if (note && fileKind(path) !== 'markdown') throw new AppError(400, 'invalid_note', '请选择 Obsidian 库中的 Markdown 笔记。');
  let folder = note ? dirname(path) : path;
  while (true) {
    const marker = await lstat(join(folder, '.obsidian')).catch(() => undefined);
    if (marker?.isDirectory() && !marker.isSymbolicLink()) {
      const vault = basename(folder);
      const file = note ? relative(folder, path).split(sep).join('/') : '';
      if (vault && vault.length <= 240 && (!note || relativePathSchema.safeParse(file).success)) {
        return { kind: 'obsidian', vault, file };
      }
      break;
    }
    const parent = dirname(folder);
    if (!note || parent === folder) break;
    folder = parent;
  }
  throw new AppError(400, 'obsidian_vault_missing', '未识别到 Obsidian 库。请选择含 .obsidian 的库目录或其中的笔记。');
}

export function createLocalPicker(roots: RootStore, resources: ReturnType<typeof createResources>, choose: ChooseLocalPath = chooseOnWindows) {
  let active = false;
  return async ({ kind, rootId }: LocalPickerRequest, signal: AbortSignal): Promise<LocalPickerResult | null> => {
    if (active) throw new AppError(409, 'picker_open', '已有一个本机文件选择窗口打开。');
    active = true;
    try {
      const directory = rootId ? (await roots.get(rootId)).directory : '';
      const path = await choose(kind, directory, signal);
      if (!path) return null;
      if (!isAbsolute(path) || (process.platform === 'win32' && !windowsPathSchema.safeParse(path).success)) {
        throw new AppError(400, 'invalid_selection', '请选择有效的本机文件或目录。');
      }
      if (kind === 'markdown' || kind === 'pdf' || kind === 'video') {
        return { kind: 'document', location: await resources.locate(path, kind, rootId) };
      }
      const info = await lstat(path).catch(() => undefined);
      const wantsDirectory = !pickerSettings[kind].filter;
      if (!info || info.isSymbolicLink() || (wantsDirectory ? !info.isDirectory() : !info.isFile())) {
        throw new AppError(400, 'invalid_selection', '所选路径已不可用，或类型不符合要求。');
      }
      if (kind === 'obsidian-note' || kind === 'obsidian-vault') return await identifyObsidian(path, kind === 'obsidian-note');
      return { kind: 'path', path };
    } finally {
      active = false;
    }
  };
}
