#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

  const signingLink = process.env.CSC_LINK || process.env.WIN_CSC_LINK || '';
  const signingPassword = process.env.CSC_KEY_PASSWORD || process.env.WIN_CSC_KEY_PASSWORD || '';
  const signingName = process.env.CSC_NAME || process.env.WIN_CSC_NAME || '';
  const signed = Boolean((signingLink && signingPassword) || signingName);
  const requireSigning =
    flags.has('--require-signing') ||
    /^(?:1|true)$/i.test(String(process.env.AGENTSPLIT_REQUIRE_SIGNING || '').trim());
  if (!signed) {
    const message =
      '未检测到代码签名证书（CSC_LINK / CSC_KEY_PASSWORD 或 CSC_NAME）。安装包将以未签名方式构建，Windows 可能提示未知发布者；' +
      '如需签名，请配置 Base64 PFX 或证书路径与密码后重新构建。';
    if (requireSigning) {
      throw new Error(message);
    }
    console.warn(`警告：${message}`);
  }

  if (flags.has('--build')) {
    run(NPM, ['run', 'dist'], { env: { ...process.env, NODE_OPTIONS: '' } });
  }

  const pkg = packageInfo();
  const artifacts = verifyArtifacts(pkg);
  console.log(`发布产物校验通过：v${artifacts.version}`);
  console.log(`  安装包：${path.relative(ROOT, artifacts.installer)}`);
  console.log(`  Blockmap：${path.relative(ROOT, artifacts.blockmap)}`);
  console.log(`  更新清单：${path.relative(ROOT, artifacts.latest)}`);
  console.log(`  签名状态：${signed ? '已配置签名证书' : '未配置签名证书（未签名）'}`);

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
