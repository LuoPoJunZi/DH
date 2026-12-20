import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_TOTAL_BYTES = 2_500_000;
const MAX_FILE_BYTES = 150_000;
const MAX_DATA_IMAGE_CHARS = 2_048;
const MAX_URL_LENGTH = 300;

const FORBIDDEN_EXTENSIONS = new Set([
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz',
  '.mp4',
  '.webm',
  '.mov',
  '.mp3',
  '.wav',
  '.psd',
  '.ai',
  '.exe',
  '.dll',
  '.sqlite',
  '.db',
  '.map',
  '.tsbuildinfo',
]);

const TEXT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.css', '.json', '.html']);
const EXISTING_LARGE_ASSETS = [/^public\/icons\/[^/]+\.png$/, /^public\/favicon\.ico$/];
const URL_KEYS = new Set(['url', 'logoUrl', 'sourceUrl']);
const IPV4_HOSTNAME = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DATA_IMAGE_PATTERN = /data:image\/[a-zA-Z0-9.+-]+(?:;[^,"'\s)]+)*;base64,[A-Za-z0-9+/=_-]+/g;

function listTrackedFiles() {
  try {
    const raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return raw.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

function validateNavigationUrl(value, location, errors) {
  if (typeof value !== 'string') {
    errors.push(`${location}: expected HTTPS URL string`);
    return;
  }
  if (value.length > MAX_URL_LENGTH) {
    errors.push(`${location}: URL exceeds ${MAX_URL_LENGTH} chars`);
    return;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    errors.push(`${location}: invalid URL (${value})`);
    return;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:') {
    errors.push(`${location}: non-HTTPS URL (${value})`);
  } else if (parsed.username || parsed.password) {
    errors.push(`${location}: credentialed URL is not allowed (${value})`);
  } else if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    IPV4_HOSTNAME.test(host) ||
    host.includes(':')
  ) {
    errors.push(`${location}: localhost or IP-literal URL is not allowed (${value})`);
  }
}

function walkNavigationData(node, location, errors, counter) {
  if (Array.isArray(node)) {
    node.forEach((item, index) =>
      walkNavigationData(item, `${location}[${index}]`, errors, counter),
    );
    return;
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (URL_KEYS.has(key)) {
        counter.urls += 1;
        validateNavigationUrl(value, `${location}.${key}`, errors);
      } else {
        walkNavigationData(value, `${location}.${key}`, errors, counter);
      }
    }
  }
}

async function main() {
  const errors = [];
  let totalBytes = 0;
  let checkedFiles = 0;
  const trackedFiles = listTrackedFiles();

  if (trackedFiles === null) {
    console.warn('check:repo: git metadata unavailable; skipping tracked-file size scan.');
  } else {
    for (const relativePath of trackedFiles) {
      const normalized = relativePath.replaceAll('\\', '/');
      const fullPath = path.join(root, relativePath);
      const ext = path.extname(normalized).toLowerCase();

      if (FORBIDDEN_EXTENSIONS.has(ext)) {
        errors.push(`Forbidden tracked artifact: ${normalized}`);
      }

      let fileStat;
      try {
        fileStat = await stat(fullPath);
      } catch {
        continue;
      }
      if (!fileStat.isFile()) continue;

      checkedFiles += 1;
      totalBytes += fileStat.size;

      const isAllowedLargeAsset = EXISTING_LARGE_ASSETS.some((pattern) => pattern.test(normalized));
      if (!isAllowedLargeAsset && fileStat.size > MAX_FILE_BYTES) {
        errors.push(
          `Tracked file too large (${fileStat.size} > ${MAX_FILE_BYTES} bytes): ${normalized}`,
        );
      }

      if (TEXT_EXTENSIONS.has(ext)) {
        const content = await readFile(fullPath, 'utf8');
        DATA_IMAGE_PATTERN.lastIndex = 0;
        let match;
        while ((match = DATA_IMAGE_PATTERN.exec(content)) !== null) {
          if (match[0].length > MAX_DATA_IMAGE_CHARS) {
            errors.push(
              `Oversized inline data:image payload (${match[0].length} > ${MAX_DATA_IMAGE_CHARS} chars): ${normalized}`,
            );
          }
        }
      }
    }

    if (totalBytes > MAX_TOTAL_BYTES) {
      errors.push(`Total tracked size too large (${totalBytes} > ${MAX_TOTAL_BYTES} bytes)`);
    }
  }

  const navDir = path.join(root, 'src/config/navigation');
  const navEntries = await readdir(navDir);
  const counter = { urls: 0 };
  for (const name of navEntries) {
    if (!name.endsWith('.data.json')) continue;
    const raw = await readFile(path.join(navDir, name), 'utf8');
    const data = JSON.parse(raw);
    walkNavigationData(data, `src/config/navigation/${name}`, errors, counter);
  }

  if (errors.length > 0) {
    console.error('Repository hygiene check failed:');
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exitCode = 1;
    return;
  }

  const sizeMb = (totalBytes / 1_000_000).toFixed(2);
  console.log(
    `Repository check passed: ${checkedFiles} tracked files (${sizeMb} MB), ${counter.urls} navigation URLs validated.`,
  );
}

await main();
