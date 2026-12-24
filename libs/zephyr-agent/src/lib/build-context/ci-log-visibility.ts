import { readFileSync } from 'node:fs';

/** Whether GitHub's event payload says the repository is private (or internal). */
function isPrivateGitHubRepository(eventPath: string | undefined): boolean {
  if (!eventPath) return false;
  try {
    const event = JSON.parse(readFileSync(eventPath, 'utf8')) as {
      repository?: { private?: unknown };
    } | null;
    return event?.repository?.private === true;
  } catch {
    return false;
  }
}

/**
 * Whether strangers may be able to read what this build prints: GitHub Actions or GitLab
 * CI in a repository that is public, or whose visibility cannot be read. Any one variable
 * of the provider is enough, because a task runner can filter out the others. Other CI
 * systems do not say, so their logs and a local terminal count as private.
 */
export function mayBePublicCiLog(env: NodeJS.ProcessEnv = process.env): boolean {
  if (
    env['GITHUB_ACTIONS'] === 'true' ||
    env['GITHUB_WORKFLOW'] ||
    env['GITHUB_STEP_SUMMARY'] ||
    env['GITHUB_EVENT_PATH']
  ) {
    return !isPrivateGitHubRepository(env['GITHUB_EVENT_PATH']);
  }
  const gitLabVisibility = env['CI_PROJECT_VISIBILITY'];
  if (
    env['GITLAB_CI'] === 'true' ||
    env['CI_SERVER_NAME'] === 'GitLab' ||
    gitLabVisibility
  ) {
    return gitLabVisibility !== 'private' && gitLabVisibility !== 'internal';
  }
  return false;
}
