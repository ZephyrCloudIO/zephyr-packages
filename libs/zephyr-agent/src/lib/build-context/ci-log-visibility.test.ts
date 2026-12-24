import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { mayBePublicCiLog } from './ci-log-visibility';

describe('mayBePublicCiLog', () => {
  let directory: string;
  let eventPath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'ze-ci-visibility-'));
    eventPath = join(directory, 'event.json');
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it.each([
    ['public', { repository: { private: false, visibility: 'public' } }, true],
    ['private', { repository: { private: true, visibility: 'private' } }, false],
    ['internal', { repository: { private: true, visibility: 'internal' } }, false],
    ['unknown: no repository', { schedule: '0 3 * * *' }, true],
    ['unknown: not a boolean', { repository: { private: 'true' } }, true],
    ['unknown: not an object', null, true],
  ])('reads a GitHub repository that is %s', (_label, event, expected) => {
    writeFileSync(eventPath, JSON.stringify(event));

    expect(
      mayBePublicCiLog({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: eventPath })
    ).toBe(expected);
  });

  it('counts a GitHub run without a readable event as public', () => {
    writeFileSync(eventPath, '{');

    expect(mayBePublicCiLog({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(
      mayBePublicCiLog({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: eventPath })
    ).toBe(true);
    expect(
      mayBePublicCiLog({
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_PATH: join(directory, 'missing.json'),
      })
    ).toBe(true);
  });

  it.each([
    ['public', true],
    ['private', false],
    ['internal', false],
    [undefined, true],
  ])('reads a GitLab project whose visibility is %s', (visibility, expected) => {
    expect(
      mayBePublicCiLog({ GITLAB_CI: 'true', CI_PROJECT_VISIBILITY: visibility })
    ).toBe(expected);
  });

  it.each([
    [{ GITHUB_WORKFLOW: 'Deploy' }],
    [{ GITHUB_STEP_SUMMARY: '/tmp/summary.md' }],
    [{ GITHUB_EVENT_PATH: '/tmp/event.json' }],
    [{ CI_SERVER_NAME: 'GitLab' }],
    [{ CI_PROJECT_VISIBILITY: 'public' }],
  ])('recognises the provider when a task runner passes only %j', (env) => {
    expect(mayBePublicCiLog(env)).toBe(true);
  });

  it('counts a local terminal and other CI systems as private', () => {
    expect(mayBePublicCiLog({})).toBe(false);
    expect(mayBePublicCiLog({ CI: 'true', JENKINS_URL: 'https://ci.test' })).toBe(false);
  });
});
