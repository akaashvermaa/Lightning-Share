import { useState, useCallback } from 'react';
import { FileInfo } from '../../shared/types';
import { UploadProgress } from '../api';

interface DropZoneProps {
  onFilesSelected: (files: FileInfo[]) => void;
  onProgress?: (progress: UploadProgress) => void;
}

export interface DroppedFileEntry {
  relativePath: string;
  file: File;
}

async function readWebkitEntry(entry: any, prefix = ''): Promise<DroppedFileEntry[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file(resolve, reject);
    });
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    return [{ relativePath: relPath.replace(/\\/g, '/'), file }];
  }

  if (entry.isDirectory) {
    const reader = entry.createReader();
    const allEntries: any[] = [];
    while (true) {
      const batch = await new Promise<any[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (!batch || batch.length === 0) break;
      allEntries.push(...batch);
    }

    const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const results: DroppedFileEntry[] = [];
    for (const child of allEntries) {
      const childFiles = await readWebkitEntry(child, dirPrefix);
      results.push(...childFiles);
    }
    return results;
  }

  return [];
}

export default function DropZone({ onFilesSelected, onProgress }: DropZoneProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [isPreparing, setIsPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    setError(null);

    // Grab DataTransferItem handles synchronously before any await, because
    // DataTransferItemList entries become invalid after the event handler yields.
    const items = Array.from(e.dataTransfer.items || []).filter((item) => item.kind === 'file');
    const handlePromises: Array<Promise<FileSystemHandle | null>> = [];
    const webkitEntries: any[] = [];

    for (const item of items) {
      const anyItem = item as any;
      if (typeof anyItem.getAsFileSystemHandle === 'function') {
        handlePromises.push(anyItem.getAsFileSystemHandle().catch(() => null));
      } else if (typeof anyItem.webkitGetAsEntry === 'function') {
        const entry = anyItem.webkitGetAsEntry();
        if (entry) webkitEntries.push(entry);
      }
    }

    const fallbackFiles = Array.from(e.dataTransfer.files || []);
    if (handlePromises.length === 0 && webkitEntries.length === 0 && fallbackFiles.length === 0) {
      return;
    }

    setIsPreparing(true);
    try {
      const selected: FileInfo[] = [];

      if (handlePromises.length > 0) {
        const handles = await Promise.all(handlePromises);
        for (const handle of handles) {
          if (!handle) continue;
          if (handle.kind === 'directory') {
            selected.push({
              id: crypto.randomUUID(),
              name: handle.name,
              path: handle.name,
              size: 0,
              isDirectory: true,
              mimeType: 'application/x-directory',
              fileRef: handle,
            });
          } else if (handle.kind === 'file') {
            const file = await (handle as FileSystemFileHandle).getFile();
            selected.push({
              id: crypto.randomUUID(),
              name: file.name,
              path: file.name,
              size: file.size,
              isDirectory: false,
              mimeType: file.type || 'application/octet-stream',
              mtime: file.lastModified,
              fileRef: file,
            });
          }
        }
      } else if (webkitEntries.length > 0) {
        for (const entry of webkitEntries) {
          if (entry.isDirectory) {
            const dirFiles = await readWebkitEntry(entry);
            if (dirFiles.length > 0) {
              selected.push({
                id: crypto.randomUUID(),
                name: entry.name,
                path: entry.name,
                size: dirFiles.reduce((sum, item) => sum + item.file.size, 0),
                isDirectory: true,
                mimeType: 'application/x-directory',
                fileRef: dirFiles,
              });
            }
          } else if (entry.isFile) {
            const [item] = await readWebkitEntry(entry);
            if (item) {
              selected.push({
                id: crypto.randomUUID(),
                name: item.file.name,
                path: item.file.name,
                size: item.file.size,
                isDirectory: false,
                mimeType: item.file.type || 'application/octet-stream',
                mtime: item.file.lastModified,
                fileRef: item.file,
              });
            }
          }
        }
      }

      if (selected.length === 0 && fallbackFiles.length > 0) {
        for (const f of fallbackFiles) {
          selected.push({
            id: crypto.randomUUID(),
            name: f.name,
            path: f.name,
            size: f.size,
            isDirectory: false,
            mimeType: f.type || 'application/octet-stream',
            mtime: f.lastModified,
            fileRef: f,
          });
        }
      }

      if (selected.length > 0) {
        onFilesSelected(selected);
      }
    } catch (dropError) {
      setError(dropError instanceof Error ? dropError.message : 'Could not add dropped items');
    } finally {
      setIsPreparing(false);
    }
  }, [onFilesSelected]);

  const handleClick = useCallback(async () => {
    if (isPreparing) return;
    setIsPreparing(true);
    setError(null);
    try {
      const files = await window.lightningshare.selectFiles(onProgress);
      if (files.length > 0) onFilesSelected(files);
    } catch (selectError) {
      setError(selectError instanceof Error ? selectError.message : 'Could not select files');
    } finally {
      setIsPreparing(false);
    }
  }, [isPreparing, onFilesSelected, onProgress]);

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleDrop(e)}
      onClick={() => void handleClick()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void handleClick();
        }
      }}
      aria-busy={isPreparing}
      className={`transfer-dropzone border-2 border-dashed rounded-xl p-12 text-center cursor-pointer transition-all ${
        isDragOver
          ? 'border-primary-500 bg-primary-50'
          : 'border-slate-300 hover:border-primary-400 hover:bg-slate-50'
      }`}
    >
      <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mx-auto mb-4">
        <svg className="w-8 h-8 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
      </div>
      <h3 className="text-lg font-medium text-slate-700 mb-2">
        {isPreparing ? 'Adding files...' : isDragOver ? 'Release to add files' : 'Drop files or folders here to send'}
      </h3>
      <p className="text-sm text-slate-500">
        {isPreparing ? 'Preparing files for transfer' : 'or click to select (recommended for large files — zero-copy)'}
      </p>
      {error && <p className="text-sm text-red-500 mt-3">{error}</p>}
    </div>
  );
}
