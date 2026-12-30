/**
 * Rasterise icons/icon.svg into the PNG sizes Chrome uses for the toolbar,
 * extensions page and Web Store listing.
 *
 *   node scripts/generate-icons.cjs
 *
 * Requires sharp. Set QUICKOCR_SHARP to a sharp module path if it is not in
 * the local node_modules.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const svgPath = path.join(root, 'icons', 'icon.svg');
const outDir = path.join(root, 'icons');

function loadSharp() {
  const candidates = [
    process.env.QUICKOCR_SHARP,
    path.join(root, 'node_modules', 'sharp'),
    'sharp',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      /* try next */
    }
  }
  throw new Error('sharp not found. Install sharp or set QUICKOCR_SHARP to its module path.');
}

const SIZES = [16, 32, 48, 128];

async function main() {
  const sharp = loadSharp();
  const svg = fs.readFileSync(svgPath);
  // Render a high-resolution master once, then downsample with Lanczos so the
  // small toolbar sizes stay crisp and well antialiased.
  const master = await sharp(svg, { density: 384 }).resize(512, 512).png().toBuffer();
  for (const size of SIZES) {
    const out = path.join(outDir, `icon${size}.png`);
    await sharp(master).resize(size, size, { kernel: 'lanczos3' }).png({ compressionLevel: 9 }).toFile(out);
    console.log(`[icons] wrote icons/icon${size}.png`);
  }
}

main().catch((error) => {
  console.error(`[icons] FAILED: ${error.message}`);
  process.exit(1);
});
