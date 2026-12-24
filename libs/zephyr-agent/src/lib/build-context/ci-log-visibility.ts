import { readFileSync } from 'node:fs';
import { isRecord } from '../deployment/printable';

/** Whether GitHub's event payload says the repository is private (or internal). */
function isPrivateGitHubRepository(eventPath: string | undefined): boolean {
  if (!eventPath) return false;
  try {
    const event: unknown = JSON.parse(readFileSync(eventPath, 'utf8'));
    const repository = isRecord(event) ? event['repository'] : undefined;
    return isRecord(repository) && repository['private'] === true;
  } catch {
    return false;
  }
}

/**
 * Whether strangers may be able to read what this build prints: GitHub Actions or GitLab
 * CI in a repository that is public, or whose visibility cannot be read. Other CI systems
 * do not say, so their logs and a local terminal count as private.
 */
export function mayBePublicCiLog(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['GITHUB_ACTIONS'] === 'true') {
    return !isPrivateGitHubRepository(env['GITHUB_EVENT_PATH']);
  }
  if (env['GITLAB_CI'] === 'true') {
    return !['private', 'internal'].includes(env['CI_PROJECT_VISIBILITY'] ?? '');
  }
  return false;
}
