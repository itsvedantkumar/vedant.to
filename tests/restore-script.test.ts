// Covers scripts/restore.sh against archives built byte by byte here, so a
// case can hold entries that tar and zip would never write themselves. Each
// run happens in a temp work tree seeded with content/sentinel; the repo's
// own content/ is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, gzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('../scripts/restore.sh', import.meta.url));
const skip = ['bash', 'tar', 'unzip'].filter(
  (cmd) => spawnSync(cmd, ['--help']).error !== undefined
);
const opts = { skip: skip.length > 0 && `needs ${skip.join(', ')}` };

type Entry =
  | { name: string; type: 'file'; data?: string }
  | { name: string; type: 'dir' }
  | { name: string; type: 'symlink' | 'hardlink'; link: string };

function tarGz(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.type === 'file' ? (e.data ?? '') : '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100);
    h.write(e.type === 'dir' ? '0000755\0' : '0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write(' '.repeat(8), 148);
    h.write({ file: '0', hardlink: '1', symlink: '2', dir: '5' }[e.type], 156);
    if ('link' in e) h.write(e.link, 157, 100);
    h.write('ustar\0', 257);
    h.write('00', 263);
    const sum = h.reduce((a, b) => a + b, 0);
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = Buffer.from(
      e.type === 'file' ? (e.data ?? '') : 'link' in e ? e.link : ''
    );
    const crc = crc32(data);
    const mode = { file: 0o100644, dir: 0o40755, symlink: 0o120777, hardlink: 0o100644 }[
      e.type
    ];
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode is honoured
    central.writeUInt16LE(10, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(mode * 0x10000, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

interface Restore {
  status: number | null;
  stderr: string;
  /** Every path in the work tree after the run, relative and sorted. */
  files: string[];
  /** Whether a `escaped` file appeared next to the extraction directory or the work tree. */
  escaped: boolean;
}

/** Runs restore.sh on `archive` inside a fresh work tree whose content/ holds a sentinel. */
function restore(file: string, archive: Buffer): Restore {
  const root = mkdtempSync(join(tmpdir(), 'restore-'));
  try {
    const work = join(root, 'work');
    const tmp = join(root, 'tmp');
    mkdirSync(join(work, 'content'), { recursive: true });
    mkdirSync(tmp);
    writeFileSync(join(work, 'content', 'sentinel'), 'old');
    writeFileSync(join(root, file), archive);
    const run = spawnSync('bash', [script, join(root, file)], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: tmp },
    });
    return {
      status: run.status,
      stderr: run.stderr,
      files: readdirSync(work, { recursive: true, encoding: 'utf8' }).sort(),
      escaped: existsSync(join(tmp, 'escaped')) || existsSync(join(root, 'escaped')),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// codeload names the tarball's top directory <repo>-<ref>; any name works.
const top = 'site-main';
const tarBase: Entry[] = [
  { name: `${top}/`, type: 'dir' },
  { name: `${top}/content/`, type: 'dir' },
  { name: `${top}/content/posts/`, type: 'dir' },
  { name: `${top}/content/posts/a.mdoc`, type: 'file', data: 'post' },
  { name: `${top}/public/`, type: 'dir' },
  { name: `${top}/public/images/`, type: 'dir' },
  { name: `${top}/public/images/a.webp`, type: 'file', data: 'img' },
  { name: `${top}/README.md`, type: 'file', data: 'readme' },
];
const zipBase: Entry[] = [
  { name: 'content/', type: 'dir' },
  { name: 'content/posts/a.mdoc', type: 'file', data: 'post' },
  { name: 'public/images/a.webp', type: 'file', data: 'img' },
];

function assertRefused(result: Restore) {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsafe entries/);
  assert.deepEqual(
    result.files,
    ['content', 'content/sentinel'],
    'nothing restored or moved'
  );
  assert.equal(result.escaped, false);
}

test('a normal repo tarball restores content/ and public/images/', opts, () => {
  const result = restore('repo.tar.gz', tarGz(tarBase));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.files.includes('content/posts/a.mdoc'));
  assert.ok(result.files.includes('public/images/a.webp'));
  assert.ok(result.files.some((f) => /^content\.bak-[^/]+\/sentinel$/.test(f)));
  assert.ok(!result.files.includes('README.md'));
});

test('a normal content zip restores', opts, () => {
  const result = restore('backup.zip', zip(zipBase));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.files.includes('content/posts/a.mdoc'));
  assert.ok(result.files.includes('public/images/a.webp'));
});

const tarCases: [string, Entry][] = [
  // Dangling, so a restore that lets it through does not make the listing walk it.
  ['a symlink', { name: `${top}/content/evil`, type: 'symlink', link: '/nonexistent' }],
  ['a hardlink', { name: `${top}/content/evil`, type: 'hardlink', link: '/etc/passwd' }],
  ['a ../ path', { name: '../escaped', type: 'file', data: 'x' }],
  ['a prefix/../../ path', { name: `${top}/../../../escaped`, type: 'file', data: 'x' }],
  ['an absolute path', { name: '/tmp/escaped', type: 'file', data: 'x' }],
];
for (const [label, entry] of tarCases) {
  test(`a tarball with ${label} is refused before extraction`, opts, () => {
    assertRefused(restore('repo.tar.gz', tarGz([...tarBase, entry])));
  });
}

const zipCases: [string, Entry][] = [
  ['a symlink', { name: 'content/evil', type: 'symlink', link: '/nonexistent' }],
  ['a ../ path', { name: '../escaped', type: 'file', data: 'x' }],
  ['a prefix/../../ path', { name: 'content/../../escaped', type: 'file', data: 'x' }],
  ['an absolute path', { name: '/tmp/escaped', type: 'file', data: 'x' }],
];
for (const [label, entry] of zipCases) {
  test(`a zip with ${label} is refused before extraction`, opts, () => {
    assertRefused(restore('backup.zip', zip([...zipBase, entry])));
  });
}

test(
  'a zip entry outside content/ is refused even when the listing is long',
  opts,
  () => {
    // A megabyte of names after the offending one: a `grep -q` that stops reading early makes
    // unzip die of SIGPIPE, and under pipefail that once turned the refusal into a pass.
    const filler: Entry[] = Array.from({ length: 5000 }, (_, i) => ({
      name: `content/${String(i).padStart(200, 'x')}/`,
      type: 'dir' as const,
    }));
    const result = restore(
      'backup.zip',
      zip([{ name: 'outside/x', type: 'file' }, ...filler])
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outside content\/ and public\/images\//);
    assert.deepEqual(result.files, ['content', 'content/sentinel']);
  }
);
