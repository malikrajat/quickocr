#!/usr/bin/env node
/**
 * Package QuickOCR for distribution.
 *
 * Produces a Chrome Web Store ZIP and/or a signed CRX3 file from dist/. The ZIP
 * writer (including its CRC32 and deflate streams) is implemented with Node
 * built-ins, so packaging does not depend on PowerShell, zip, or a browser.
 *
 * A CRX3 file is:
 *   "Cr24" | uint32 version (3) | uint32 header size | protobuf header | ZIP
 *
 * The protobuf header contains the RSA public key, a SHA-256/RSA signature,
 * and the signed header data (the 16-byte extension ID). See:
 * https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/crx3.proto
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const defaultOutDir = path.join(rootDir, 'release');
const defaultKeyPath = path.join(rootDir, 'keys', 'quickocr.pem');

const CRX_VERSION = 3;
const CRX_SIGNATURE_CONTEXT = Buffer.from('CRX3 SignedData\0', 'utf8');

const usage = `Usage: node scripts/pack.js [options]

Package dist/ as a Chrome Web Store ZIP and/or a signed CRX3 file.

Options:
  --build           Build dist/ first (Vite bundles + post-build assets)
  --zip             Write the Chrome Web Store ZIP
  --crx             Write the signed CRX3 file
  --out-dir <dir>   Output directory (default: release/)
  --key <file>      RSA signing key (default: keys/quickocr.pem)
  -h, --help        Show this help

With neither --zip nor --crx, both artifacts are written. A CRX-only run still
uses a ZIP archive as its payload, but does not write a separate .zip file.
The signing key is generated on first use; keep it private and back it up.`;

function log(message) {
  console.log(`[pack] ${message}`);
}

function parseArgs(argv) {
  const options = {
    build: false,
    zip: false,
    crx: false,
    outDir: defaultOutDir,
    keyPath: defaultKeyPath,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(usage);
      process.exit(0);
    } else if (arg === '--build') {
      options.build = true;
    } else if (arg === '--zip') {
      options.zip = true;
    } else if (arg === '--crx') {
      options.crx = true;
    } else if (arg === '--out-dir' || arg === '--key') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} needs a path`);
      }
      index += 1;
      if (arg === '--out-dir') options.outDir = path.resolve(process.cwd(), value);
      else options.keyPath = path.resolve(process.cwd(), value);
    } else {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
    }
  }

  if (!options.zip && !options.crx) {
    options.zip = true;
    options.crx = true;
  }
  return options;
}

function relativePath(file) {
  const relative = path.relative(rootDir, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative.split(path.sep).join('/')
    : file;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * Run the same three steps as `pnpm build`, without relying on a package
 * manager being on PATH (npm, pnpm, and Bun can all invoke this script).
 */
function buildExtension() {
  const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) {
    throw new Error('Vite is not installed. Run "pnpm install" first.');
  }

  const steps = [
    [viteBin, 'build'],
    [viteBin, 'build', '-c', 'vite.content.config.ts'],
    [path.join(__dirname, 'post-build.js')],
  ];

  for (const args of steps) {
    log(`> node ${args.map((part) => relativePath(part)).join(' ')}`);
    const result = spawnSync(process.execPath, args, { cwd: rootDir, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`Build step failed (${path.basename(args[0])}).`);
    }
  }
}

const CRC32_TABLE = new Uint32Array(256);
for (let start = 0; start < 256; start += 1) {
  let value = start;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC32_TABLE[start] = value >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectFiles(dir, baseDir = dir) {
  const files = [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(absolute, baseDir));
    } else if (entry.isFile()) {
      files.push({
        absolute,
        relative: path.relative(baseDir, absolute).split(path.sep).join('/'),
      });
    }
  }
  return files;
}

function createZip(directory) {
  if (!fs.existsSync(path.join(directory, 'manifest.json'))) {
    throw new Error(
      `No extension build found at ${relativePath(directory)}/ (missing manifest.json). ` +
        'Run "pnpm run pack" to build and package, or "pnpm build" first.',
    );
  }

  const files = collectFiles(directory);
  if (files.length > 0xffff) {
    throw new Error('The extension has more than 65,535 files; ZIP64 is not supported.');
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const contents = fs.readFileSync(file.absolute);
    const compressed = zlib.deflateRawSync(contents, { level: 9 });
    const name = Buffer.from(file.relative, 'utf8');
    if (name.length > 0xffff) throw new Error(`ZIP entry name is too long: ${file.relative}`);
    if (contents.length > 0xffffffff || compressed.length > 0xffffffff) {
      throw new Error(`ZIP entry is too large (ZIP64 is not supported): ${file.relative}`);
    }
    if (offset > 0xffffffff) {
      throw new Error('The ZIP is larger than 4 GB; ZIP64 is not supported.');
    }

    const checksum = crc32(contents);

    // Local file header. A fixed timestamp makes repeated builds reproducible.
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract: 2.0
    local.writeUInt16LE(0x0800, 6); // bit 11: UTF-8 file names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // DOS time: 00:00:00
    local.writeUInt16LE(0x0021, 12); // DOS date: 1980-01-01
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // no extra field
    localParts.push(local, name, compressed);

    // Central directory entry.
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, version 3.0
    central.writeUInt16LE(20, 6); // version needed: 2.0
    central.writeUInt16LE(0x0800, 8); // UTF-8 file names
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // no extra field
    central.writeUInt16LE(0, 32); // no comment
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralSize = centralParts.reduce((size, part) => size + part.length, 0);
  if (offset > 0xffffffff || centralSize > 0xffffffff) {
    throw new Error('The ZIP is larger than 4 GB; ZIP64 is not supported.');
  }

  // End of central directory record.
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // this disk
  end.writeUInt16LE(0, 6); // disk with central directory
  end.writeUInt16LE(files.length, 8); // entries on this disk
  end.writeUInt16LE(files.length, 10); // total entries
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // no archive comment

  return Buffer.concat([...localParts, ...centralParts, end]);
}

function encodeVarint(value) {
  const bytes = [];
  let remaining = value;
  while (remaining > 0x7f) {
    bytes.push((remaining % 128) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function protobufBytes(fieldNumber, value) {
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(value.length),
    value,
  ]);
}

function loadSigningKey(keyPath) {
  let pem;
  let created = false;

  if (fs.existsSync(keyPath)) {
    pem = fs.readFileSync(keyPath);
  } else {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    try {
      fs.writeFileSync(keyPath, pem, { flag: 'wx', mode: 0o600 });
      created = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      pem = fs.readFileSync(keyPath);
    }
  }

  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(pem);
  } catch (error) {
    throw new Error(
      `Cannot read the CRX signing key at ${keyPath} (${error.code ?? error.message}). ` +
        'It must be an unencrypted PEM private key.',
    );
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(`The CRX signing key at ${keyPath} must be an RSA key.`);
  }
  if (privateKey.asymmetricKeyDetails?.modulusLength < 2048) {
    throw new Error(`The CRX signing key at ${keyPath} must be at least 2048 bits.`);
  }
  return { privateKey, created };
}

function createCrx(zip, privateKey) {
  const publicKey = crypto
    .createPublicKey(privateKey)
    .export({ type: 'spki', format: 'der' });
  const crxId = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16);

  // SignedData { optional bytes crx_id = 1; }
  const signedHeaderData = protobufBytes(1, crxId);
  const signedHeaderSize = Buffer.alloc(4);
  signedHeaderSize.writeUInt32LE(signedHeaderData.length, 0);

  // Chrome verifies this exact byte string: context + size + header + archive.
  const signingInput = Buffer.concat([
    CRX_SIGNATURE_CONTEXT,
    signedHeaderSize,
    signedHeaderData,
    zip,
  ]);
  const signature = crypto.sign('sha256', signingInput, {
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([protobufBytes(1, publicKey), protobufBytes(2, signature)]);

  // CrxFileHeader { repeated sha256_with_rsa = 2; signed_header_data = 10000; }
  const header = Buffer.concat([
    protobufBytes(2, proof),
    protobufBytes(10000, signedHeaderData),
  ]);

  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'ascii');
  prefix.writeUInt32LE(CRX_VERSION, 4);
  prefix.writeUInt32LE(header.length, 8);

  return { data: Buffer.concat([prefix, header, zip]), crxId };
}

function extensionId(crxId) {
  let id = '';
  for (const byte of crxId) {
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

function readVersion(directory) {
  const manifestPath = path.join(directory, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${relativePath(manifestPath)}: ${error.message}`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version) {
    throw new Error(`${relativePath(manifestPath)} does not declare a version.`);
  }
  return manifest.version;
}

function writeArtifact(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.build) {
    log('Building the extension...');
    buildExtension();
  }

  const zip = createZip(distDir);
  const version = readVersion(distDir);
  const baseName = `quickocr-${version}`;
  fs.mkdirSync(options.outDir, { recursive: true });

  if (options.zip) {
    const zipPath = path.join(options.outDir, `${baseName}.zip`);
    writeArtifact(zipPath, zip);
    log(`ZIP: ${relativePath(zipPath)} (${formatBytes(zip.length)})`);
    if (options.crx) log('     Ready for the Chrome Web Store upload.');
  }

  if (options.crx) {
    const { privateKey, created } = loadSigningKey(options.keyPath);
    const { data, crxId } = createCrx(zip, privateKey);
    const crxPath = path.join(options.outDir, `${baseName}.crx`);
    writeArtifact(crxPath, data);
    log(`CRX: ${relativePath(crxPath)} (${formatBytes(data.length)})`);
    log(`Extension ID: ${extensionId(crxId)}`);
    log(
      created
        ? `Created signing key: ${relativePath(options.keyPath)}`
        : `Signing key: ${relativePath(options.keyPath)}`,
    );
    if (created) {
      log('Keep this private key safe and backed up: updates must be signed with it.');
    }
  }
}

try {
  main();
} catch (error) {
  console.error(`[pack] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
}
