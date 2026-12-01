import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { FileInfo } from '../shared/types';
import { FileService } from '../services/file';

function runPickerCommand(command: string, args: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60 * 1000 },
      (err, stdout) => {
        if (err) {
          // User cancelled dialog (osascript exit 1, zenity exit 1, etc.)
          if ((err as any).code === 1) {
            resolve([]);
            return;
          }
          reject(err);
          return;
        }
        const lines = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        resolve(lines);
      },
    );
  });
}

async function openOSDialog(mode: 'files' | 'folder'): Promise<string[]> {
  if (process.platform === 'win32') {
    const script = mode === 'folder'
      ? [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
          '$d.Description = "Select folder to send"',
          '$d.UseDescriptionForTitle = $true',
          'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
        ].join('; ')
      : [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$d = New-Object System.Windows.Forms.OpenFileDialog',
          '$d.Multiselect = $true',
          '$d.Title = "Select files to send"',
          'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileNames | ForEach-Object { Write-Output $_ } }',
        ].join('; ');

    return runPickerCommand('powershell.exe', ['-NoProfile', '-STA', '-Command', script]);
  }

  if (process.platform === 'darwin') {
    const script = mode === 'folder'
      ? 'POSIX path of (choose folder with prompt "Select folder to send")'
      : [
          'set chosenFiles to choose file with prompt "Select files to send" with multiple selections allowed',
          'set outList to {}',
          'repeat with f in chosenFiles',
          '  set end of outList to POSIX path of f',
          'end repeat',
          'set AppleScript\'s text item delimiters to linefeed',
          'return outList as text',
        ].join('\n');

    return runPickerCommand('osascript', ['-e', script]);
  }

  // Linux fallback via zenity
  const args = mode === 'folder'
    ? ['--file-selection', '--directory', '--title=Select folder to send']
    : ['--file-selection', '--multiple', '--separator=\n', '--title=Select files to send'];
  return runPickerCommand('zenity', args);
}

async function walkFolderForTransfer(
  dirPath: string,
  relativeBase: string,
  fileService: FileService,
  out: FileInfo[],
): Promise<void> {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  if (entries.length === 0) {
    out.push({
      id: uuidv4(),
      name: relativeBase.replace(/\\/g, '/'),
      path: '',
      size: 0,
      isDirectory: true,
      mimeType: 'application/x-directory',
    });
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const relPath = `${relativeBase}/${entry.name}`.replace(/\\/g, '/');
    if (entry.isSymbolicLink()) {
      continue; // Skip symlinks for safety
    }
    if (entry.isDirectory()) {
      await walkFolderForTransfer(fullPath, relPath, fileService, out);
    } else if (entry.isFile()) {
      const info = await fileService.getFileInfo(fullPath);
      if (info) {
        const stats = await fs.promises.stat(fullPath);
        info.name = relPath;
        info.mtime = stats.mtimeMs;
        out.push(info);
      }
    }
  }
}

export async function pickNativeEntries(
  mode: 'files' | 'folder',
  fileService: FileService,
): Promise<FileInfo[]> {
  const selectedPaths = await openOSDialog(mode);
  if (selectedPaths.length === 0) return [];

  const files: FileInfo[] = [];
  for (const targetPath of selectedPaths) {
    try {
      const stats = await fs.promises.stat(targetPath);
      if (stats.isDirectory()) {
        await walkFolderForTransfer(targetPath, path.basename(targetPath), fileService, files);
      } else if (stats.isFile()) {
        const info = await fileService.getFileInfo(targetPath);
        if (info) {
          info.mtime = stats.mtimeMs;
          files.push(info);
        }
      }
    } catch {
      // Ignore unreadable entries
    }
  }

  return files;
}
