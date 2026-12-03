// 把 public/ 打包成 src/static-assets.gen.js，由 Worker 直接提供靜態檔案。
// wrangler.toml 的 [build] 會在 dev / deploy 前自動執行，不需手動跑。
// （不用 Workers Assets 上傳：部署環境的代理會改寫上傳用的授權標頭。）
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};
const TEXT = new Set(['.html', '.css', '.js', '.json', '.svg', '.txt']);

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const entries = {};
const imports = [];
let total = 0;
const files = walk(pub).sort();

// 版本：所有檔案內容的雜湊（內容沒變就不變）
const versions = {};
const all = createHash('sha1');
for (const file of files) {
  const buf = readFileSync(file);
  const path = '/' + relative(pub, file).split('\\').join('/');
  versions[path] = createHash('sha1').update(buf).digest('hex').slice(0, 10);
  all.update(path).update(buf);
}
const now = new Date(Date.now() + 8 * 3600e3).toISOString();
const BUILD = now.slice(5, 10).replace('-', '') + '-' + now.slice(11, 16).replace(':', '') + '-' + all.digest('hex').slice(0, 6);

/** HTML 內引用的 css／js 加上 ?v=內容雜湊：每次部署後手機一定載入新版，不會用到快取的舊程式 */
function versionRefs(html) {
  return html
    .replace(/((?:href|src)=")(\/(?:css|js|vendor)\/[^"?#]+)(")/g, (m, a, p, b) => (versions[p] ? `${a}${p}?v=${versions[p]}${b}` : m))
    .replace(/__BUILD__/g, BUILD);
}

for (const file of files) {
  const ext = extname(file).toLowerCase();
  if (!TYPES[ext] || file.endsWith('.gitkeep')) continue;
  const buf = readFileSync(file);
  total += buf.length;
  const path = '/' + relative(pub, file).split('\\').join('/');
  const etag = '"' + createHash('sha1').update(buf).digest('hex').slice(0, 16) + '"';
  if (TEXT.has(ext)) {
    let text = buf.toString('utf8');
    if (ext === '.html') text = versionRefs(text);
    entries[path] = {
      type: TYPES[ext],
      etag: ext === '.html' ? '"' + createHash('sha1').update(text).digest('hex').slice(0, 16) + '"' : etag,
      text,
    };
  } else {
    // 圖片以 Data 模組匯入（ArrayBuffer），執行時不需 base64 解碼，省 CPU
    const v = 'bin' + imports.length;
    imports.push(`import ${v} from ${JSON.stringify('../public' + path)};`);
    entries[path] = { type: TYPES[ext], etag, bin: v };
  }
}

const body = JSON.stringify(entries).replace(/"bin":"(bin\d+)"/g, '"bin":$1');
writeFileSync(
  join(root, 'src/static-assets.gen.js'),
  '// 自動產生（scripts/build-assets.mjs），請勿手動修改\n' + imports.join('\n') + '\nexport default ' + body + ';\n'
);
console.log(`static assets: ${Object.keys(entries).length} files, ${(total / 1024).toFixed(0)} KB, build ${BUILD}`);
