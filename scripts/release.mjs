#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const GH = process.platform === 'win32' ? 'gh.exe' : 'gh';

const args = process.argv.slice(2);
const flags = new Set(args.filter((item) => item.startsWith('--')));
const draftRelease = flags.has('--draft');
const versionIndex = args.indexOf('--version');
const requestedVersion = versionIndex >= 0 ? args[versionIndex + 1] : '';
const notesIndex = args.indexOf('--notes');
const requestedNotes = notesIndex >= 0 ? args[notesIndex + 1] || '' : '';

function run(command, commandArgs, { capture = false, env = process.env, allowFail = false } = {}) {
  const options = {
    cwd: ROOT,
    env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  };
  // npm on Windows is a .cmd shim and must run through the shell. All npm
  // arguments used here are fixed strings or a validated semantic version.
  const result = /\.(cmd|bat)$/i.test(command)
    ? spawnSync([command, ...commandArgs].join(' '), { ...options, shell: true })
    : spawnSync(command, commandArgs, options);
  if (result.error && !allowFail) {
    throw result.error;
  }
  if (result.status !== 0 && !allowFail) {
    throw new Error(`命令失败（${result.status}）：${command} ${commandArgs.join(' ')}`);
  }
  return result;
}

function packageInfo() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

function parseLatestYml(text) {
  const version = /^version:\s*(\S+)\s*$/m.exec(text)?.[1] || '';
  const fileMatch = /files:\s*\n\s*-\s*url:\s*(\S+)\s*\n\s*sha512:\s*(\S+)\s*\n\s*size:\s*(\d+)/m.exec(text);
  const topPath = /^path:\s*(\S+)\s*$/m.exec(text)?.[1] || '';
  const topSha = /^sha512:\s*(\S+)\s*$/m.exec(text)?.[1] || '';
  return {
    version,
    fileUrl: fileMatch?.[1] || topPath,
    sha512: fileMatch?.[2] || topSha,
    size: fileMatch?.[3] ? Number(fileMatch[3]) : null,
  };
}

function verifyArtifacts(pkg) {
  const version = pkg.version;
  const releaseDir = path.join(ROOT, 'release');
  const installer = path.join(releaseDir, `AgentSplit-Setup-${version}.exe`);
  const blockmap = `${installer}.blockmap`;
  const latest = path.join(releaseDir, 'latest.yml');
  const appUpdate = path.join(releaseDir, 'win-unpacked', 'resources', 'app-update.yml');

  for (const file of [installer, blockmap, latest]) {
    if (!fs.existsSync(file)) throw new Error(`缺少发布产物：${file}`);
  }
  const latestText = fs.readFileSync(latest, 'utf8');
  const parsed = parseLatestYml(latestText);
  if (parsed.version !== version) {
    throw new Error(`latest.yml 版本 ${parsed.version} 与 package.json 版本 ${version} 不一致`);
  }
  const installerBuffer = fs.readFileSync(installer);
  const sha512 = crypto.createHash('sha512').update(installerBuffer).digest('base64');
  if (parsed.sha512 !== sha512) {
    throw new Error('latest.yml 中的 sha512 与安装包不匹配');
  }
  if (parsed.size && parsed.size !== installerBuffer.length) {
    throw new Error(`latest.yml 中的 size ${parsed.size} 与安装包大小 ${installerBuffer.length} 不匹配`);
  }
  if (parsed.fileUrl !== path.basename(installer)) {
    throw new Error(`latest.yml 文件地址 ${parsed.fileUrl} 与安装包文件名不一致`);
  }
  if (!fs.existsSync(appUpdate)) {
    throw new Error(`缺少 ${appUpdate}（app-update.yml）`);
  }
  const updateConfig = fs.readFileSync(appUpdate, 'utf8');
  const publish = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : pkg.build?.publish;
  if (!publish || publish.provider !== 'github') {
    throw new Error('package.json build.publish 未配置 GitHub provider');
  }
  for (const [key, expected] of [
    ['owner', publish.owner],
    ['repo', publish.repo],
    ['provider', 'github'],
  ]) {
    if (!updateConfig.includes(`${key}: ${expected}`)) {
      throw new Error(`app-update.yml 缺少 ${key}: ${expected}`);
    }
  }
  if (!updateConfig.includes('updaterCacheDirName')) {
    throw new Error('app-update.yml 缺少 updaterCacheDirName');
  }
  return {
    version,
    installer,
    blockmap,
    latest,
    url: `https://github.com/${publish.owner}/${publish.repo}/releases/download/v${version}/${path.basename(installer)}`,
  };
}

function resolveWindowsSigning() {
  const cscLink = String(process.env.WIN_CSC_LINK || process.env.CSC_LINK || '').trim();
  const certificateSubject = String(process.env.WIN_CSC_NAME || process.env.CSC_NAME || '').trim();
  return {
    cscLink,
    certificateSubject,
    configured: Boolean(cscLink || certificateSubject),
  };
}

function buildWindowsDist(signing) {
  const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  if (!fs.existsSync(cli)) throw new Error(`缺少 electron-builder CLI：${cli}`);
  const builderArgs = [cli, '--win', 'nsis', '--publish', 'never'];
  // electron-builder 26 on Windows only reads signtoolOptions for certificate
  // store identities; CSC_NAME is a macOS env var. Map it explicitly so a
  // configured store certificate is actually used and not silently skipped.
  if (!signing.cscLink && signing.certificateSubject) {
    builderArgs.push(`-c.win.signtoolOptions.certificateSubjectName=${signing.certificateSubject}`);
  }
  run(process.execPath, builderArgs, { env: { ...process.env, NODE_OPTIONS: '' } });
}

function verifyWindowsSignature(installer) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsplit-sign-check-'));
  const scriptPath = path.join(tempDir, 'check-signature.ps1');
  try {
    fs.writeFileSync(
      scriptPath,
      [
        'param([Parameter(Mandatory=$true)][string]$Target)',
        '$ErrorActionPreference = "Stop"',
        '$sig = Get-AuthenticodeSignature -LiteralPath $Target',
        '$subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { "" }',
        '[pscustomobject]@{ status = [string]$sig.Status; subject = $subject } | ConvertTo-Json -Compress',
      ].join('\r\n'),
      'utf8',
    );
    const result = run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, installer],
      { capture: true, allowFail: true },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = String(result.stderr || result.stdout || '').trim().slice(0, 300);
      throw new Error(`无法读取安装包签名状态（退出码 ${result.status}）：${detail}`);
    }
    try {
      const parsed = JSON.parse(String(result.stdout || '').replace(/^\uFEFF/, '').trim());
      return { status: String(parsed.status || ''), subject: String(parsed.subject || '') };
    } catch {
      throw new Error(`无法解析安装包签名状态：${String(result.stdout || '').trim().slice(0, 300)}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function main() {
  if (requestedVersion) {
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(requestedVersion)) {
      throw new Error(`--version 不是合法语义化版本：${requestedVersion}`);
    }
    run(NPM, ['version', requestedVersion, '--no-git-tag-version'], {
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    console.log(`版本已更新为 ${requestedVersion}（请记得提交 package.json / package-lock.json）`);
  }

  const signing = resolveWindowsSigning();
  const requireSigning =
    flags.has('--require-signing') ||
    /^(?:1|true)$/i.test(String(process.env.AGENTSPLIT_REQUIRE_SIGNING || '').trim());
  if (!signing.configured) {
    const building = flags.has('--build');
    const message =
      '未检测到代码签名证书（CSC_LINK / WIN_CSC_LINK 或 CSC_NAME / WIN_CSC_NAME）。安装包将以未签名方式构建，Windows 可能提示未知发布者；' +
      '如需签名，请配置 PFX（Base64 或路径）+ 密码，或已安装到 Windows 证书库的证书名后重新构建。';
    if (requireSigning && (building || process.platform !== 'win32')) {
      throw new Error(message);
    }
    if (building || flags.has('--publish')) console.warn(`警告：${message}`);
  }

  if (flags.has('--build')) {
    buildWindowsDist(signing);
  }

  const pkg = packageInfo();
  const artifacts = verifyArtifacts(pkg);
  let signature = null;
  if (process.platform === 'win32') {
    signature = verifyWindowsSignature(artifacts.installer);
    if ((signing.configured || requireSigning) && signature.status !== 'Valid') {
      throw new Error(
        `安装包代码签名校验失败：${signature.status || '未知状态'}${signature.subject ? `（${signature.subject}）` : ''}；` +
        '请检查证书链是否受信任及签名配置。',
      );
    }
  } else if (requireSigning) {
    throw new Error('已要求代码签名校验（--require-signing / AGENTSPLIT_REQUIRE_SIGNING），但当前平台无法校验 Windows 安装包签名；请在 Windows 上执行。');
  } else if (signing.configured) {
    console.warn('警告：当前平台无法校验 Windows 安装包签名；请核对签名后再发布。');
  }
  console.log(`发布产物校验通过：v${artifacts.version}`);
  console.log(`  安装包：${path.relative(ROOT, artifacts.installer)}`);
  console.log(`  Blockmap：${path.relative(ROOT, artifacts.blockmap)}`);
  console.log(`  更新清单：${path.relative(ROOT, artifacts.latest)}`);
  let signatureLabel = '未配置签名证书（未签名）';
  if (signature) {
    const subject = signature.subject ? ` · ${signature.subject}` : '';
    if (signature.status === 'Valid') signatureLabel = `已验证（Valid${subject}）`;
    else if (signature.status === 'NotSigned') signatureLabel = '未签名（NotSigned）';
    else signatureLabel = `签名无效（${signature.status || '未知'}${subject}）`;
  } else if (signing.configured) {
    signatureLabel = '已配置签名证书（当前平台未校验）';
  }
  console.log(`  签名状态：${signatureLabel}`);

  if (flags.has('--publish')) {
    const tag = `v${artifacts.version}`;
    const notes = requestedNotes || `AgentSplit ${tag}`;
    const assets = [artifacts.installer, artifacts.blockmap, artifacts.latest];
    const existing = run(GH, ['release', 'view', tag, '--json', 'url,isDraft'], {
      capture: true,
      allowFail: true,
    });
    if (existing.status === 0) {
      let release;
      try {
        release = JSON.parse(existing.stdout);
      } catch {
        throw new Error(`无法解析 GitHub Release 信息：${existing.stdout.trim()}`);
      }
      if (draftRelease && !release.isDraft) {
        throw new Error(
          `Release ${tag} 已发布，拒绝向已发布版本上传分阶段资产；请删除该 Release 后重新运行工作流`,
        );
      }
      console.log(`Release ${tag} 已存在（${release.isDraft ? 'draft' : 'published'}），更新资产…`);
      run(GH, ['release', 'upload', tag, ...assets, '--clobber']);
    } else {
      console.log(`创建 GitHub Release ${tag}${draftRelease ? '（draft）' : ''}…`);
      run(GH, [
        'release',
        'create',
        tag,
        ...assets,
        '--title',
        `AgentSplit ${tag}`,
        '--notes',
        notes,
        ...(draftRelease ? ['--draft'] : []),
      ]);
    }
    const view = run(GH, ['release', 'view', tag, '--json', 'url,isDraft', '--jq', '.url'], { capture: true });
    console.log(`Release 地址：${view.stdout.trim()}`);
  } else if (!flags.has('--verify-only')) {
    console.log('未指定 --publish，仅完成校验。');
  }
}

try {
  main();
} catch (err) {
  console.error(`release 失败：${err?.message || err}`);
  process.exitCode = 1;
}
