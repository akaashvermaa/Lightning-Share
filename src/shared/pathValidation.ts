import * as fs from 'fs';
import * as path from 'path';

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const MAX_SEGMENT_LENGTH = 255;
const MAX_PATH_LENGTH = 1024;

/**
 * Validates and normalizes a peer-supplied relative file or directory path.
 * Returns a forward-slash relative path if valid, or `null` if the path
 * attempts traversal, uses an absolute/drive/UNC prefix, or contains invalid segments.
 */
export function validateRelativePath(unsafePath: unknown): string | null {
  if (typeof unsafePath !== 'string') return null;
  if (!unsafePath || unsafePath.length > MAX_PATH_LENGTH || unsafePath.includes('\0')) {
    return null;
  }

  // Reject absolute paths, drive letters (C:\ or C:/), UNC paths, or home shortcuts.
  if (
    /^(?:[a-zA-Z]:|\/|\\)/.test(unsafePath) ||
    unsafePath.startsWith('~/') ||
    unsafePath.startsWith('~\\') ||
    unsafePath.includes('%USERPROFILE%')
  ) {
    return null;
  }

  const normalized = unsafePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return null;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return null;
    }
    if (segment.length > MAX_SEGMENT_LENGTH) {
      return null;
    }
    // Reject colons (NTFS alternate data streams like file.txt:hidden)
    if (segment.includes(':')) {
      return null;
    }
    // Reject trailing dots or spaces, which Windows strips silently
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return null;
    }
    if (WINDOWS_RESERVED_NAME.test(segment)) {
      return null;
    }
  }

  return segments.join('/');
}

/**
 * Ensures a resolved target path stays strictly inside `baseDir` using `path.relative`.
 */
export function isPathInsideBase(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verifies that no existing path component between `baseDir` and `targetPath` is a symlink.
 */
export async function assertNoSymlinksInPath(baseDir: string, targetPath: string): Promise<void> {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Resolved path escapes base directory: ${targetPath}`);
  }

  const parts = rel.split(path.sep).filter(Boolean);
  let current = resolvedBase;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = await fs.promises.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to write through symbolic link: ${current}`);
      }
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        // Remaining segments do not exist yet.
        break;
      }
      throw err;
    }
  }
}
