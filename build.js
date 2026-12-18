'use strict';
// Packs the app and Node.js into one program: dist/KaraYT.exe on Windows.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inject } = require('postject');

(async () => {
  process.chdir(__dirname);
  fs.mkdirSync('dist', { recursive: true });
  const assets = { 'index.html': 'index.html', 'qr.js': 'qr.js' };
  for (const f of ['score.mp3', 'voice.mp3']) if (fs.existsSync(path.join('snd', f))) assets[f] = 'snd/' + f; else console.log(`snd/${f} not found, building without it`);
  fs.writeFileSync('dist/sea.json', JSON.stringify({ main: 'server.js', output: 'dist/app.blob', disableExperimentalSEAWarning: true, assets }));
  execFileSync(process.execPath, ['--experimental-sea-config', 'dist/sea.json'], { stdio: 'inherit' });

  const out = path.join('dist', process.platform === 'win32' ? 'KaraYT.exe' : 'karayt');
  let exe = fs.readFileSync(process.execPath);
  if (process.platform === 'win32') {
    // Changing the program breaks Node's signature, so remove it cleanly first.
    const at = exe.readUInt32LE(0x3c) + 24 + 112 + 4 * 8, from = exe.readUInt32LE(at), size = exe.readUInt32LE(at + 4);
    if (size && from + size === exe.length) { exe.writeUInt32LE(0, at); exe.writeUInt32LE(0, at + 4); exe = exe.subarray(0, from); }
  }
  fs.writeFileSync(out, exe, { mode: 0o755 });
  await inject(out, 'NODE_SEA_BLOB', fs.readFileSync('dist/app.blob'), { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2' });
  console.log('Built', out);
})().catch(e => { console.error(e); process.exit(1); });
