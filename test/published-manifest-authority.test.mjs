import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../', import.meta.url));
const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'));
const shell = workflow.jobs['published-update-manifest'].steps.find((step) => step.name === 'Public notifier manifest must reference an existing stable Release').run;

const ubuntu = {
  skip: process.platform === 'win32' ? 'the published manifest job executes in Ubuntu Bash' : false,
};

function checkRelease({ version, tracked, taggedBytes, builder = true, rebuilt = 'published archive fixture', forkBehind = false, error }) {
  const tag = `v${version}`;
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'archify-manifest-authority-'));
  const source = path.join(temporary, 'published');
  const checkout = path.join(temporary, 'fork');
  const bin = path.join(temporary, 'bin');
  const requests = path.join(temporary, 'requests');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  try {
    for (const directory of [source, checkout, bin]) fs.mkdirSync(directory);
    fs.mkdirSync(path.join(source, 'archify'));
    fs.writeFileSync(path.join(source, 'archify/package.json'), JSON.stringify({ version }));
    const archive = Buffer.from('published archive fixture');
    const asset = path.join(temporary, 'published.zip');
    fs.writeFileSync(asset, archive);
    if (tracked) fs.writeFileSync(path.join(source, 'archify.zip'), taggedBytes ?? archive);
    fs.mkdirSync(path.join(source, 'scripts'));
    fs.writeFileSync(path.join(source, 'scripts/stage-clean-skill.mjs'), '');
    fs.writeFileSync(path.join(source, 'scripts/write-deterministic-zip.mjs'), '');
    if (builder) {
      fs.writeFileSync(path.join(source, 'scripts/build-zip.sh'), `#!/bin/sh\nprintf '%s' '${rebuilt}' > "$1"\n`, { mode: 0o755 });
    }
    git(source, 'init');
    git(source, 'add', '.');
    git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'published');
    git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'tag', '-a', tag, '-m', 'published');
    const manifest = {
      schemaVersion: 1, skillId: 'archify', channel: 'stable', version,
      publishedAt: new Date(Number(git(source, 'for-each-ref', '--format=%(taggerdate:unix)', `refs/tags/${tag}`)) * 1000).toISOString().replace('.000Z', 'Z'),
      source: { repository: 'https://github.com/tt-a1i/archify', ref: tag, treeSha: git(source, 'rev-parse', 'HEAD:archify') },
      artifact: { sha256: crypto.createHash('sha256').update(archive).digest('hex') },
      summary: 'Published fixture.', releaseNotes: `https://github.com/tt-a1i/archify/releases/tag/${tag}`, severity: 'normal',
    };
    const publicManifestPath = path.join(temporary, 'public.json');
    if (forkBehind) {
      const latest = 'v3.4.0';
      fs.unlinkSync(path.join(source, 'archify.zip'));
      fs.writeFileSync(path.join(source, 'archify/package.json'), JSON.stringify({ version: latest.slice(1) }));
      git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'newer release');
      git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'tag', '-a', latest, '-m', 'published');
      fs.writeFileSync(publicManifestPath, JSON.stringify({
        ...manifest, version: latest.slice(1),
        publishedAt: new Date(Number(git(source, 'for-each-ref', '--format=%(taggerdate:unix)', `refs/tags/${latest}`)) * 1000).toISOString().replace('.000Z', 'Z'),
        source: { ...manifest.source, ref: latest, treeSha: git(source, 'rev-parse', 'HEAD:archify') },
        releaseNotes: `https://github.com/tt-a1i/archify/releases/tag/${latest}`,
      }));
    }
    git(checkout, 'init');
    git(checkout, 'remote', 'add', 'origin', 'https://github.com/example/fork');
    for (const relative of ['archify/scripts/update-contract.mjs', 'scripts/check-stable-update-manifest.mjs']) {
      fs.mkdirSync(path.dirname(path.join(checkout, relative)), { recursive: true });
      fs.copyFileSync(path.join(root, relative), path.join(checkout, relative));
    }
    fs.mkdirSync(path.join(checkout, 'docs/skill-updates/archify'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'archify/package.json'), JSON.stringify({ version: forkBehind ? version : '9.0.0-dev.0' }));
    const manifestPath = path.join(checkout, 'docs/skill-updates/archify/stable.json');
    const gh = `#!${process.execPath}\nconst fs = require('node:fs');
const args = process.argv.slice(2); fs.appendFileSync(process.env.REQUESTS, JSON.stringify(args)+'\\n');
const endpoint = args[1];
if (endpoint === 'repos/tt-a1i/archify/releases?per_page=100') console.log('${forkBehind ? 'v3.4.0' : tag}');
else if (endpoint === 'repos/tt-a1i/archify/contents/docs/skill-updates/archify/stable.json') process.stdout.write(fs.readFileSync(process.env.PUBLIC_MANIFEST));
else if (endpoint === 'repos/tt-a1i/archify/releases/tags/v3.4.0' && process.env.FORK_BEHIND) console.log('18');
else if (endpoint === 'repos/tt-a1i/archify/releases/assets/18' && process.env.FORK_BEHIND) process.stdout.write(fs.readFileSync(process.env.PUBLISHED_ARCHIVE));
else if (endpoint === 'repos/tt-a1i/archify/releases/tags/${tag}') console.log('17');
else if (endpoint === 'repos/tt-a1i/archify/releases/assets/17') process.stdout.write(fs.readFileSync(process.env.PUBLISHED_ARCHIVE));
else { console.error('wrong release authority: '+endpoint); process.exit(1); }
`;
    fs.writeFileSync(path.join(bin, 'gh'), gh, { mode: 0o755 });
    const environment = {
      ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'example/fork',
      RUNNER_TEMP: temporary, REQUESTS: requests, PUBLISHED_ARCHIVE: asset,
      PUBLIC_MANIFEST: publicManifestPath, FORK_BEHIND: forkBehind ? '1' : '',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${source}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/tt-a1i/archify',
    };
    const run = (value) => {
      fs.writeFileSync(manifestPath, JSON.stringify(value));
      return spawnSync('bash', ['-c', shell], { cwd: checkout, env: environment, encoding: 'utf8' });
    };
    const result = run(manifest);
    const output = `${result.stdout}\n${result.stderr}`;
    if (error) {
      assert.notEqual(result.status, 0);
      assert.match(output, error);
      return;
    }
    assert.equal(result.status, 0, output);
    assert.ok(result.stdout.includes(`stable update manifest ok: ${tag}`));
    assert.equal(fs.readFileSync(requests, 'utf8').trim().split('\n').length, forkBehind ? 6 : 3);
    if (forkBehind) {
      assert.match(result.stdout, /stable update manifest ok: v3\.4\.0/);
      assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), manifest);
      const packagePath = path.join(checkout, 'archify/package.json');
      fs.writeFileSync(packagePath, JSON.stringify({ version: '3.3.6' }));
      assert.notEqual(run(manifest).status, 0, 'an older fork must describe its exact local version');
      fs.writeFileSync(packagePath, JSON.stringify({ version }));
      environment.GITHUB_REPOSITORY = 'tt-a1i/archify';
      assert.notEqual(run(manifest).status, 0, 'the official notifier must always be current');
      environment.GITHUB_REPOSITORY = 'example/fork';
      const published = JSON.parse(fs.readFileSync(publicManifestPath, 'utf8'));
      fs.writeFileSync(publicManifestPath, JSON.stringify(manifest));
      assert.notEqual(run(manifest).status, 0, 'a stale public notifier must fail on forks too');
      fs.writeFileSync(publicManifestPath, JSON.stringify({ ...published, artifact: { sha256: '0'.repeat(64) } }));
      const mismatch = run(manifest);
      assert.notEqual(mismatch.status, 0);
      assert.match(mismatch.stderr, /archive sha256 .* does not match/);
      fs.writeFileSync(publicManifestPath, JSON.stringify(published));
    }
    const acceptedRequests = fs.readFileSync(requests, 'utf8');
    for (const sourceIdentity of [
      { ...manifest.source, repository: 'https://github.com/example/attacker' },
      { ...manifest.source, ref: 'main' },
    ]) {
      const rejected = run({ ...manifest, source: sourceIdentity });
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, /invalid immutable stable release identity/);
      assert.equal(fs.readFileSync(requests, 'utf8'), acceptedRequests, 'invalid identity must fail before network access');
    }
    for (const invalid of [
      { ...manifest, source: { ...manifest.source, treeSha: 'c'.repeat(40) } },
      { ...manifest, artifact: { sha256: 'c'.repeat(64) } },
    ]) {
      const rejected = run(invalid);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, /stable update manifest (?:treeSha|archive sha256) .* does not match/);
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

test('published manifest gate follows its validated source rather than the running fork', ubuntu, () => {
  checkRelease({ version: '2.15.0', tracked: true, builder: false });
  checkRelease({ version: '3.3.5', tracked: true });
  checkRelease({ version: '3.4.0', tracked: false });
});

test('a fork on an older release must verify both its own archive and the current public notifier', ubuntu, () => {
  checkRelease({ version: '3.3.5', tracked: true, forkBehind: true });
});

test('release format is determined by version even when the archive or builder is missing', ubuntu, () => {
  checkRelease({ version: '3.3.5', tracked: false, error: /must track archify.zip/ });
  checkRelease({ version: '3.3.5', tracked: true, taggedBytes: 'different bytes', error: /must byte-match/ });
  checkRelease({ version: '3.3.6', tracked: true, error: /must not track archify.zip/ });
  checkRelease({ version: '3.4.0', tracked: false, builder: false, error: /missing the deterministic archive builder/ });
  checkRelease({ version: '3.4.0', tracked: false, rebuilt: 'different bytes', error: /deterministic build of/ });
});
