const fs = require('node:fs');
const path = require('node:path');

const limit = 12;
const validPath = file => typeof file === 'string' && path.isAbsolute(file) && /\.pdf$/i.test(file);
const pathKey = file => process.platform === 'win32' ? file.toLowerCase() : file;

function createRecentFiles(profileDirectory) {
  const storage = path.join(profileDirectory, 'recent-pdfs.json');

  function read() {
    try {
      const files = JSON.parse(fs.readFileSync(storage, 'utf8'));
      return Array.isArray(files) ? files.filter(validPath).slice(0, limit) : [];
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
      throw error;
    }
  }

  return {
    list: () => read().map(file => ({ path: file, name: path.basename(file) })),
    remember(paths) {
      const opened = paths.filter(validPath).map(file => path.normalize(file));
      if (!opened.length) return;
      const entries = new Map();
      for (const file of [...opened, ...read()]) {
        const key = pathKey(file);
        if (!entries.has(key)) entries.set(key, file);
      }
      const recent = Array.from(entries.values()).slice(0, limit);
      const temporary = `${storage}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(recent), 'utf8');
      fs.renameSync(temporary, storage);
    },
  };
}

module.exports = { createRecentFiles };
