const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const version = '0.23.2';
const archiveName = `pdfcraft-${version}-windows-x64-portable.zip`;
const archiveHash = '8ff837be2c27953da6e22eea943915e491352eb0c7e70440850d88712ab17f4d';
const executableHash = '910f3433bbddf8a6d670f6617e56f0c10ccbde2d984c7bb4a3cabe08366c8e35';
const archiveRoot = archiveName.slice(0, -4);
const output = path.resolve(__dirname, '../dist-pdfcraft');
const executable = 'pdfcraft-cli.exe';

async function hash(file) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}

async function prepared() {
  try {
    await fs.access(path.join(output, 'licenses', 'NOTICE'));
    return await hash(path.join(output, executable)) === executableHash;
  } catch {
    return false;
  }
}

async function main() {
  if (await prepared()) return;
  const work = path.join(path.dirname(output), 'work');
  await fs.mkdir(work, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(work, 'pdfcraft-'));
  try {
    const localArchive = process.env.MAGICPDF_PDFCRAFT_ARCHIVE;
    const archive = localArchive ? path.resolve(localArchive) : path.join(scratch, archiveName);
    if (!localArchive) {
      const response = await fetch(`https://github.com/storytold/pdfcraft/releases/download/v${version}/${archiveName}`, {
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok || !response.body) throw new Error(`Descarga de PDFCraft: HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: 'wx' }));
    }
    if (await hash(archive) !== archiveHash) throw new Error('El SHA-256 del archivo de PDFCraft no coincide.');

    const files = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).split(/\r?\n/);
    const notices = files.filter(file => file.startsWith(`${archiveRoot}/`) &&
      /^(?:NOTICE|LICENSE[^/]*|OFL-[^/]+\.txt)$/.test(file.slice(archiveRoot.length + 1)));
    execFileSync('tar', ['-xf', archive, '-C', scratch, '--strip-components', '1',
      `${archiveRoot}/${executable}`, ...notices]);
    if (!notices.length || await hash(path.join(scratch, executable)) !== executableHash) {
      throw new Error('La extracción de PDFCraft está incompleta.');
    }
    const licenses = path.join(output, 'licenses');
    await fs.mkdir(licenses, { recursive: true });
    for (const notice of notices) {
      const name = path.basename(notice);
      await fs.rename(path.join(scratch, name), path.join(licenses, name));
    }
    await fs.rename(path.join(scratch, executable), path.join(output, executable));
    console.log(`PDFCraft ${version} preparado.`);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
