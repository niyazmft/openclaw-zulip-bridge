import { readFileSync, existsSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const manifest = JSON.parse(readFileSync('openclaw.plugin.json', 'utf8'));

let errors = [];

console.log('Validating package configuration and contents...');

// 1. Version consistency
if (pkg.version !== manifest.version) {
  errors.push(`Version mismatch: package.json has ${pkg.version}, openclaw.plugin.json has ${manifest.version}`);
}

// 1b. Version references across published files must match package.json (#version-drift)
const versionRefs = [
  { file: 'README.md', pattern: new RegExp(`version-([0-9.]+)-blue`), label: 'version badge' },
  { file: 'SKILL.md', pattern: new RegExp(`^version:\\s*([0-9.]+)`, 'm'), label: 'skill version' },
];
for (const { file, pattern, label } of versionRefs) {
  if (!existsSync(file)) continue;
  const content = readFileSync(file, 'utf8');
  const match = content.match(pattern);
  if (!match) {
    errors.push(`Missing ${label} in ${file} (expected pattern ${pattern})`);
  } else if (match[1] !== pkg.version) {
    errors.push(`Version mismatch: ${file} ${label} has ${match[1]}, package.json has ${pkg.version}`);
  }
}
if (existsSync('package-lock.json')) {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  if (lock.version !== pkg.version) {
    errors.push(`Version mismatch: package-lock.json has ${lock.version}, package.json has ${pkg.version}`);
  }
  const lockRoot = lock.packages && lock.packages[''];
  if (lockRoot && lockRoot.version !== pkg.version) {
    errors.push(`Version mismatch: package-lock.json packages[""].version has ${lockRoot.version}, package.json has ${pkg.version}`);
  }
  // `check:audit` reads package-lock.json while CI installs from pnpm-lock.yaml.
  // Nothing regenerated the npm lock on a dependency change, so the audit could
  // evaluate an older tree than the one shipped (#391). Fail when the declared
  // specifiers and the lock disagree.
  const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const locked = {
    ...((lockRoot && lockRoot.dependencies) || {}),
    ...((lockRoot && lockRoot.devDependencies) || {}),
  };
  for (const [name, spec] of Object.entries(declared)) {
    if (locked[name] !== spec) {
      errors.push(
        `package-lock.json is stale for ${name}: ${locked[name] ?? 'missing'} != ${spec} ` +
        '(run npm install --package-lock-only)',
      );
    }
  }
  for (const name of Object.keys(locked)) {
    if (!(name in declared)) {
      errors.push(`package-lock.json contains ${name}, which package.json no longer declares`);
    }
  }
}

// 1c. Published provenance. ClawHub source-links every published version to a
// `source-repo` + `source-commit` + `source-ref` triple, and the host verifies
// that against GitHub at install time; anything it cannot resolve is reported
// as `Trust: reason=provenance-invalid`. The 2026.9.1 release was published with
// `--source-repo niyazmft/openclaw-zulip`, which is not a repository at all, so
// keep the canonical repo declared in the artifact and checked here — a bad
// publish flag is then the only remaining way to record an unreachable source.
const CANONICAL_SOURCE_REPO = 'niyazmft/openclaw-zulip-bridge';
const repoField = pkg.repository;
const repoUrl = typeof repoField === 'string' ? repoField : repoField && repoField.url;
if (!repoUrl) {
  errors.push('Missing package.json "repository" field: ClawHub provenance cannot be traced from the artifact');
} else {
  const slug = String(repoUrl)
    .replace(/^git\+/, '')
    .replace(/^git@github\.com:/, '')
    .replace(/^ssh:\/\/git@github\.com\//, '')
    .replace(/^https:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  if (!/^[^/]+\/[^/]+$/.test(slug)) {
    errors.push(`package.json "repository" is not a GitHub owner/repo URL: ${repoUrl}`);
  } else if (slug !== CANONICAL_SOURCE_REPO) {
    errors.push(`package.json "repository" is "${slug}", expected "${CANONICAL_SOURCE_REPO}": ClawHub records this as the source repo and the host verifies it at install time`);
  }
}

// 2. Presence of required OpenClaw fields in package.json
const requiredOpenClawFields = ['compat', 'extensions', 'setupEntry'];
for (const field of requiredOpenClawFields) {
  if (!pkg.openclaw || !pkg.openclaw[field]) {
    errors.push(`Missing required OpenClaw field in package.json: openclaw.${field}`);
  }
}

// 3. Existence of all files listed in package.json "files" field
if (pkg.files) {
  for (const file of pkg.files) {
    if (!existsSync(file)) {
      errors.push(`Listed file/directory does not exist: ${file}`);
    }
  }
}

// 4. Existence of built artifacts (local filesystem check)
const extensions = pkg.openclaw?.extensions || [];
const runtimeExtensions = pkg.openclaw?.runtimeExtensions || [];
const setupEntry = pkg.openclaw?.setupEntry;
const runtimeSetupEntry = pkg.openclaw?.runtimeSetupEntry;

const artifacts = [
  ...extensions,
  ...runtimeExtensions,
  setupEntry,
  runtimeSetupEntry
].filter(Boolean);

for (const artifact of artifacts) {
  if (!existsSync(artifact)) {
    errors.push(`Artifact does not exist on disk: ${artifact}`);
  }
}

// 4a. If runtimeExtensions are provided, they must match extensions length
if (runtimeExtensions.length > 0 && runtimeExtensions.length !== extensions.length) {
  errors.push(`openclaw.runtimeExtensions length (${runtimeExtensions.length}) must match openclaw.extensions length (${extensions.length})`);
}

// 4b. runtimeSetupEntry requires setupEntry
if (runtimeSetupEntry && !setupEntry) {
  errors.push('openclaw.runtimeSetupEntry requires openclaw.setupEntry');
}

// 5. Verify entry points are in the files list
for (const artifact of artifacts) {
  const normalizedArtifact = artifact.startsWith('./') ? artifact.slice(2) : artifact;
  let found = false;
  for (const listed of (pkg.files || [])) {
    if (normalizedArtifact.startsWith(listed.replace(/\/$/, ''))) {
      found = true;
      break;
    }
  }
  // Source TypeScript entries are not shipped in the package; they are only
  // used for install-time validation. Skip the files-list check for them.
  if (!found && artifact.endsWith('.ts')) {
    continue;
  }
  if (!found) {
    errors.push(`Critical artifact ${normalizedArtifact} may not be included in package "files"`);
  }
}

// Verify essential metadata files are in files list
const essentialFiles = ['openclaw.plugin.json', 'README.md', 'package.json', 'LICENSE', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md'];
for (const file of essentialFiles) {
  if (!(pkg.files || []).some(f => f === file || file.startsWith(f.replace(/\/$/, '')))) {
    errors.push(`Essential file may be missing from package "files": ${file}`);
  }
  if (!existsSync(file)) {
    errors.push(`Essential file does not exist on disk: ${file}`);
  }
}

if ((pkg.files || []).includes('SKILL.md')) {
  console.log('OK: SKILL.md is included.');
} else {
  console.log('Note: SKILL.md is missing from package (optional but recommended).');
}

if ((pkg.files || []).includes('CODE_OF_CONDUCT.md')) {
  console.log('OK: CODE_OF_CONDUCT.md is included.');
} else {
  console.log('Note: CODE_OF_CONDUCT.md is missing from package (optional but recommended).');
}

if (errors.length > 0) {
  console.error('\nPackage validation failed:');
  errors.forEach(err => console.error(`- ${err}`));
  process.exit(1);
}

console.log('\nPackage validation passed.');
