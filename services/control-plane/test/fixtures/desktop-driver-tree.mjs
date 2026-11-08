import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const directory = process.argv[2];
if (process.argv[3] === 'leaf') {
  fs.writeFileSync(path.join(directory, 'leaf.pid'), String(process.pid));
  setInterval(() => fs.appendFileSync(path.join(directory, 'effects'), 'effect\n'), 25);
} else {
  fs.writeFileSync(path.join(directory, 'driver.pid'), String(process.pid));
  spawn(process.execPath, [import.meta.filename, directory, 'leaf'], { windowsHide: true, stdio: 'ignore' });
  process.stdin.resume();
  process.stdin.on('end', () => {}); // Deliberately ignores pipe closure.
  setInterval(() => {}, 1000);
}
