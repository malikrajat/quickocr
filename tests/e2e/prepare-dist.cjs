/** Copies dist/ to .e2e-dist with <all_urls> host access, for headless tests only. */
const fs = require('node:fs');
const path = require('node:path');

function prepareTestDist(root) {
  const source = path.join(root, 'dist');
  const target = path.join(root, '.e2e-dist');
  if (!fs.existsSync(path.join(source, 'manifest.json'))) {
    throw new Error('dist/ missing - run "pnpm build" first');
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, { recursive: true });
  const manifestPath = path.join(target, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // captureVisibleTab needs <all_urls> or activeTab; a headless run has no user
  // gesture to grant activeTab, so the test copy lists <all_urls>.
  manifest.host_permissions = ['<all_urls>'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return target;
}

module.exports = { prepareTestDist };
