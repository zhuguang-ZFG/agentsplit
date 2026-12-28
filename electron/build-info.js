import fs from 'node:fs';
import path from 'node:path';
import electron from 'electron';

const { app } = electron;

export function packagedBuild() {
  if (!app.isPackaged) return '开发模式';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
    if (/^[a-f0-9]{7,40}$/.test(pkg.buildCommit) && Number.isFinite(Date.parse(pkg.builtAt))) {
      return pkg.buildCommit.slice(0, 7) + ' · ' + new Date(pkg.builtAt).toLocaleString();
    }
  } catch { /* older installers lack build metadata */ }
  return '未记录构建信息';
}

export function isPortableUnpacked() {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  try {
    const executable = path.resolve(process.execPath);
    const execDir = path.dirname(executable);
    const dir = execDir.toLowerCase();
    const base = path.basename(dir);
    if (
      base === 'win-unpacked' ||
      base.startsWith('win-unpacked-') ||
      /[\\/]release[\\/]win-unpacked(?:-[^\\/]+)?([\\/]|$)/.test(dir)
    ) {
      return true;
    }
    return !fs.existsSync(path.join(execDir, 'Uninstall AgentSplit.exe'));
  } catch {
    return false;
  }
}
