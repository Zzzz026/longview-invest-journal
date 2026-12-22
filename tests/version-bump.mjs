// 与指定分支相比，改了脚本或样式却没换版本号时报错：node tests/version-bump.mjs origin/main
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const base = process.argv[2] || 'origin/main';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const versionIn = html => html.match(/app\.js\?v=([\w-]+)/)?.[1];

// 只看仓库根目录的网页文件，测试和说明不算。
const changed = git('diff', '--name-only', base).split('\n').filter(f => /^[\w-]+\.(js|css)$/.test(f));
const before = versionIn(git('show', base + ':index.html'));
const now = versionIn(readFileSync(new URL('../index.html', import.meta.url), 'utf8'));

if (changed.length && before === now) {
  console.error(`改了 ${changed.join('、')}，但版本号仍是 ${now}。请把所有 ?v= 和离线缓存的版本号一起换成新的。`);
  process.exit(1);
}
console.log(changed.length ? `版本号已从 ${before} 更新为 ${now}。` : '没有改动网页代码，无需更新版本号。');
