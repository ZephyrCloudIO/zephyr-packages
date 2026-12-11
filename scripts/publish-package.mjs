// Publishes the workspace package in the current directory to npm. Run it
// through `pnpm ze-publish`, which calls it once per lib in dependency order and
// forwards extra arguments (such as `--tag=canary`) to `pnpm publish`.
//
// Publishing fails transiently: Sigstore's transparency log (Rekor) answers
// 5xx while pnpm signs the provenance attestation, and the registry can fail
// after it accepted an upload. Retrying the whole `pnpm -r publish` does not
// recover: npm holds an accepted version as "staged" while it scans it, so pnpm
// cannot see it, uploads it again and gets `409 Cannot publish over previously
// staged version`. Retrying one package lets an earlier attempt's upload count.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const RETRY_DELAYS_SECONDS = [30, 60, 120, 240];
const VERSION_TAKEN = /Cannot publish over (the )?previously (published|staged) version/;

const { name, version, private: isPrivate } = JSON.parse(readFileSync('package.json', 'utf8'));
if (isPrivate) process.exit(0);

// Like `pnpm -r publish`, skip versions the registry already lists, so a rerun
// of a failed job resumes instead of failing on its first package.
const listed = spawnSync('npm', ['view', `${name}@${version}`, 'version', '--prefer-online'], {
  encoding: 'utf8',
});
if (listed.stdout.trim() === version) {
  console.log(`${name}@${version} is already published, skipping`);
  process.exit(0);
}

for (let attempt = 1; ; attempt++) {
  const result = spawnSync(
    'pnpm',
    ['publish', '--provenance', '--access', 'public', '--no-git-checks', ...process.argv.slice(2)],
    { encoding: 'utf8' }
  );
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status === 0) process.exit(0);

  if (VERSION_TAKEN.test(result.stdout + result.stderr)) {
    // On a retry the registry accepted an earlier attempt's upload. On the
    // first attempt the version belongs to some other publish.
    if (attempt > 1) {
      console.log(`${name}@${version} was accepted by an earlier attempt`);
      process.exit(0);
    }
    process.exit(1);
  }

  const delay = RETRY_DELAYS_SECONDS[attempt - 1];
  if (delay === undefined) process.exit(1);
  console.log(
    `::warning::Publishing ${name}@${version} failed (attempt ${attempt}), retrying in ${delay}s`
  );
  await new Promise((resolve) => setTimeout(resolve, delay * 1000));
}
