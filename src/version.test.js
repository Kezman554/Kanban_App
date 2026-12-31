// The version lives in package.json only. Fails if npm's copy in
// package-lock.json drifts, or a second number appears somewhere else.
// Run: node src/version.test.js
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));

let failed = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}`);
  if (!ok) failed++;
}

const { version } = json('package.json');
check(`package.json version is major.minor.patch (${version})`, /^\d+\.\d+\.\d+$/.test(version));

const lock = json('package-lock.json');
check('package-lock.json matches', lock.version === version && lock.packages[''].version === version);

const webLock = json('pi-server/web-build.package-lock.json');
check('pi-server package files carry no version',
  [json('pi-server/package.json'), json('pi-server/web-build.package.json'), webLock, webLock.packages['']]
    .every((pkg) => !('version' in pkg)));

// A quoted x.y.z in the app's own code is a hard-coded version
const sources = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.name === 'node_modules') continue;
    if (entry.isDirectory()) walk(file);
    else if (/\.(js|jsx|mjs|html)$/.test(file) && !/\.test\.m?js$/.test(file)) sources.push(file);
  }
})('src');
sources.push(...fs.readdirSync(path.join(root, 'pi-server')).filter((f) => f.endsWith('.js')).map((f) => `pi-server/${f}`));
const hardCoded = sources.filter((file) => /['"`]v?\d+\.\d+\.\d+['"`]/.test(read(file)));
check(`no hard-coded version in ${sources.length} source files${hardCoded.length ? `: ${hardCoded.join(', ')}` : ''}`,
  hardCoded.length === 0);

process.exit(failed ? 1 : 0);
