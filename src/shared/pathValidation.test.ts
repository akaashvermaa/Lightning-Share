import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { validateRelativePath, isPathInsideBase, assertNoSymlinksInPath } from './pathValidation';

test('validateRelativePath rejects traversal, absolute, drive, UNC, ADS, reserved, null, and overlong paths', () => {
  const invalidCases = [
    '..\\x',
    'a/../../b',
    'C:\\x',
    'C:/x',
    '/abs',
    '\\\\server\\share',
    'con.txt',
    'CON',
    'a/NUL.log',
    'a.txt:s',
    'dir/file.txt:Zone.Identifier',
    'a.',
    'a ',
    'dir./file.txt',
    'a\0b',
    '~/secret',
    '%USERPROFILE%\\file.txt',
    '/etc/passwd',
    '',
    'x'.repeat(256),
    Array.from({ length: 10 }, () => 'a'.repeat(110)).join('/'), // 1109 chars (>1024)
  ];

  for (const input of invalidCases) {
    assert.equal(validateRelativePath(input), null, `Expected invalid path to be rejected: ${JSON.stringify(input)}`);
  }
});

test('validateRelativePath accepts valid relative paths and normalizes slashes', () => {
  assert.equal(validateRelativePath('readme.md'), 'readme.md');
  assert.equal(validateRelativePath('folder\\sub\\file.bin'), 'folder/sub/file.bin');
  assert.equal(validateRelativePath('folder/sub/'), 'folder/sub');
  assert.equal(validateRelativePath('x'.repeat(255)), 'x'.repeat(255));
});

test('case-insensitive manifest collision detection rejects A.txt vs a.txt on Windows', () => {
  const manifest = ['A.txt', 'a.txt'];
  const seen = new Set<string>();
  let collisionDetected = false;
  for (const raw of manifest) {
    const valid = validateRelativePath(raw);
    assert.ok(valid);
    const key = valid.toLowerCase();
    if (seen.has(key)) {
      collisionDetected = true;
      break;
    }
    seen.add(key);
  }
  assert.equal(collisionDetected, true);
});

test('isPathInsideBase rejects prefix sibling directories and traversal', () => {
  const base = path.resolve('C:\\Downloads');
  assert.equal(isPathInsideBase(base, path.join(base, 'file.txt')), true);
  assert.equal(isPathInsideBase(base, path.join(base, 'sub', 'file.txt')), true);
  assert.equal(isPathInsideBase(base, path.resolve('C:\\Downloads-evil\\file.txt')), false);
  assert.equal(isPathInsideBase(base, base), false);
  assert.equal(isPathInsideBase(base, path.resolve('C:\\Other\\file.txt')), false);
});

test('assertNoSymlinksInPath blocks writing through a symlink/junction inside download dir', async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(process.cwd(), '.tmp-symlink-test-'));
  const downloadDir = path.join(tmpRoot, 'downloads');
  const outsideDir = path.join(tmpRoot, 'outside');
  const linkPath = path.join(downloadDir, 'linked');

  try {
    await fs.promises.mkdir(downloadDir, { recursive: true });
    await fs.promises.mkdir(outsideDir, { recursive: true });
    await fs.promises.symlink(outsideDir, linkPath, 'junction');

    await assert.rejects(
      () => assertNoSymlinksInPath(downloadDir, path.join(linkPath, 'evil.txt')),
      /symbolic link/i,
    );

    await assert.doesNotReject(
      () => assertNoSymlinksInPath(downloadDir, path.join(downloadDir, 'normal', 'ok.txt')),
    );
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
