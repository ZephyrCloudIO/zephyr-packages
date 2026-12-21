import {
  isZephyrBuildTarget,
  ZEPHYR_BUILD_TARGETS,
  type ZephyrBuildTarget,
} from 'zephyr-edge-contract';
import { MAX_ONLINE_TIMEOUT_MS } from './doctor/online-limits';
import {
  isValidTagId,
  isValidTagName,
  parseApplicationUid,
  type TagDeleteOptions,
  type TagIdentity,
} from './commands/tag';

export type TagCliOptions =
  | ({ action: 'ensure' } & TagIdentity)
  | ({ action: 'delete' } & TagDeleteOptions);

export interface CliOptions {
  command: 'run' | 'deploy' | 'doctor' | 'tag';
  tag?: TagCliOptions;
  commandLine?: string; // For 'run' command
  directory?: string; // For 'deploy' and 'doctor' commands
  format?: 'json' | 'text'; // For 'doctor' and 'deploy'
  online?: boolean; // For 'doctor': also check Zephyr over the network
  timeoutMs?: number; // For 'doctor --online': limit for each check
  target?: ZephyrBuildTarget;
  verbose?: boolean;
  ssr?: boolean;
  /** JSON sidecar containing Module Federation publication metadata. */
  metadataPath?: string;
}

// `--debounce` is retired and rejected by parseArgs, but its value is still skipped so it
// is not taken for the command.
const OPTIONS_WITH_VALUE = new Set(['--target', '-t', '--metadata', '--debounce']);

const DEBOUNCE_REMOVED =
  '--debounce was removed with ze-cli watch. Use your bundler’s watch mode instead.';

/**
 * The index of the command (the first argument after the leading ze-cli options), or
 * `args.length` when there is none. It does not validate the options.
 */
export function findCommandIndex(args: string[], start = 0): number {
  let index = start;
  while (index < args.length && args[index].startsWith('-')) {
    const option = args[index++];
    if (option === '--debounce' && args[index] === 'deploy') break;
    if (OPTIONS_WITH_VALUE.has(option)) index++;
  }
  return Math.min(index, args.length);
}

/**
 * Whether the arguments ask for `deploy --format json` or `tag … --format json`. It does
 * not validate the arguments, so a parse error can still be reported as the one JSON
 * document.
 */
export function isJsonOutput(args: string[]): boolean {
  const index = findCommandIndex(args);
  const command = args[index];
  if (command !== 'deploy' && command !== 'tag') return false;
  let format: string | undefined;
  for (let i = index + (command === 'deploy' ? 2 : 1); i < args.length; i++) {
    if (args[i] === '--format') format = args[++i];
  }
  return format === 'json';
}

/**
 * Parse command line arguments.
 *
 * Syntax:
 *
 * - Ze-cli [options] <command> [args...] - run command (default)
 * - Ze-cli deploy <directory> [options] - deploy command
 * - Ze-cli doctor [directory] [--format json|text] [--online [--timeout ms]] - inspect
 *   without mutation
 * - Ze-cli tag ensure eph-pr-<number> --app <uid> --branch <branch> --ci true [--format
 *   json|text]
 * - Ze-cli tag delete eph-pr-<number> --app <uid> --branch <branch> --ci true --id <id>
 *   [--format json|text]
 *
 * Examples:
 *
 * - Ze-cli --ssr pnpm build
 * - Ze-cli tsc
 * - Ze-cli NODE_ENV=production webpack
 * - Ze-cli deploy ./dist
 * - Ze-cli deploy ./dist --target worker
 * - Ze-cli deploy ./dist --metadata ./dist/zephyr-publication.json
 * - Ze-cli doctor . --format json
 * - Ze-cli doctor . --online
 * - Ze-cli deploy ./dist --ssr
 * - Ze-cli deploy ./dist --format json
 */
export function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    command: 'run', // Default to 'run'
  };

  // Find where flags end and the command/subcommand begins
  let commandStartIndex = -1;
  const flags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg === '--version' || arg === '-v') {
      // Version is handled by the caller
      options.verbose = true;
    } else if (arg === '--ssr') {
      options.ssr = true;
      flags.push(arg);
    } else if (arg === '--target' || arg === '-t') {
      const value = args[++i];
      if (isZephyrBuildTarget(value)) {
        options.target = value;
      } else {
        throw new Error(`Unsupported Zephyr build target: ${String(value)}`);
      }
      flags.push(arg, value);
    } else if (arg === '--metadata') {
      const value = args[++i];
      if (!value || value.startsWith('-')) {
        throw new Error('--metadata requires a JSON sidecar path.');
      }
      options.metadataPath = value;
      flags.push(arg, value);
    } else if (arg === '--debounce' || arg.startsWith('--debounce=')) {
      throw new Error(DEBOUNCE_REMOVED);
    } else if (arg === '--verbose') {
      options.verbose = true;
      flags.push(arg);
    } else if (!arg.startsWith('-')) {
      // First non-flag argument
      commandStartIndex = i;
      break;
    }
  }

  if (commandStartIndex === -1) {
    printHelp();
    process.exit(1);
  }

  const firstArg = args[commandStartIndex];
  if (firstArg === 'watch') {
    throw new Error('ze-cli watch was removed. Use your bundler’s watch mode instead.');
  }

  // Check if it's a directory-based subcommand.
  if (firstArg === 'doctor') {
    options.command = 'doctor';
    const possibleDirectory = args[commandStartIndex + 1];
    const hasDirectory = Boolean(possibleDirectory && !possibleDirectory.startsWith('-'));
    options.directory = hasDirectory ? possibleDirectory : '.';
    options.format = 'text';

    for (let i = commandStartIndex + (hasDirectory ? 2 : 1); i < args.length; i++) {
      const arg = args[i];
      if (arg === '--format') {
        const value = args[++i];
        if (value !== 'json' && value !== 'text') {
          throw new Error('--format must be either json or text.');
        }
        options.format = value;
      } else if (arg === '--online') {
        options.online = true;
      } else if (arg === '--timeout') {
        const value = Number(args[++i]);
        if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ONLINE_TIMEOUT_MS) {
          throw new Error(
            `--timeout must be an integer from 1 to ${MAX_ONLINE_TIMEOUT_MS} (milliseconds).`
          );
        }
        options.timeoutMs = value;
      } else {
        throw new Error(`Unknown doctor option: ${String(arg)}`);
      }
    }
    if (options.timeoutMs !== undefined && !options.online) {
      throw new Error('--timeout can only be used with --online.');
    }
  } else if (firstArg === 'tag') {
    options.command = 'tag';
    options.format = 'text';
    options.tag = parseTagArgs(args.slice(commandStartIndex + 1), options);
  } else if (firstArg === 'deploy') {
    options.command = 'deploy';
    const directory = args[commandStartIndex + 1];

    if (!directory) {
      console.error('Error: deploy command requires a directory argument');
      console.error('Usage: ze-cli deploy <directory> [options]');
      process.exit(1);
    }

    options.directory = directory;

    // Parse any additional flags after the directory
    for (let i = commandStartIndex + 2; i < args.length; i++) {
      const arg = args[i];

      if (arg === '--ssr') {
        options.ssr = true;
      } else if (arg === '--target' || arg === '-t') {
        const value = args[++i];
        if (isZephyrBuildTarget(value)) {
          options.target = value;
        } else {
          throw new Error(`Unsupported Zephyr build target: ${String(value)}`);
        }
      } else if (arg === '--metadata') {
        const value = args[++i];
        if (!value || value.startsWith('-')) {
          throw new Error('--metadata requires a JSON sidecar path.');
        }
        options.metadataPath = value;
      } else if (arg === '--debounce' || arg.startsWith('--debounce=')) {
        throw new Error(DEBOUNCE_REMOVED);
      } else if (arg === '--verbose') {
        options.verbose = true;
      } else if (arg === '--format') {
        const value = args[++i];
        if (value !== 'json' && value !== 'text') {
          throw new Error('--format must be either json or text.');
        }
        options.format = value;
      }
    }
  } else {
    // It's a run command - everything from commandStartIndex onwards is the command
    options.command = 'run';
    options.commandLine = args.slice(commandStartIndex).join(' ');
  }

  return options;
}

const TAG_ENSURE_OPTIONS = new Set(['--app', '--branch', '--ci', '--format']);
const TAG_DELETE_OPTIONS = new Set([...TAG_ENSURE_OPTIONS, '--id']);

const TAG_USAGE =
  'Usage: ze-cli tag ensure eph-pr-<number> --app <uid> --branch <branch> --ci true [--format json|text]\n' +
  '       ze-cli tag delete eph-pr-<number> --app <uid> --branch <branch> --ci true --id <id> [--format json|text]';

function parseTagArgs(args: string[], options: CliOptions): TagCliOptions {
  const [action, name] = args;
  if (action !== 'ensure' && action !== 'delete') {
    throw new Error(`Unknown tag action: ${String(action)}.\n${TAG_USAGE}`);
  }
  if (!name || name.startsWith('-') || !isValidTagName(name)) {
    throw new Error(
      `tag ${action} requires a tag name eph-pr-<pull request number>, got "${String(name)}".\n${TAG_USAGE}`
    );
  }

  const values = new Map<string, string>();
  for (let i = 2; i < args.length; i++) {
    const option = args[i];
    if (!(action === 'ensure' ? TAG_ENSURE_OPTIONS : TAG_DELETE_OPTIONS).has(option)) {
      throw new Error(`Unknown tag ${action} option: ${option}\n${TAG_USAGE}`);
    }
    const value = args[++i];
    if (value === undefined || value === '') {
      throw new Error(`${option} requires a value.\n${TAG_USAGE}`);
    }
    if (option === '--format') {
      if (value !== 'json' && value !== 'text') {
        throw new Error('--format must be either json or text.');
      }
      options.format = value;
    } else if (values.has(option)) {
      throw new Error(`${option} can only be given once.`);
    } else {
      values.set(option, value);
    }
  }

  const applicationUid = values.get('--app');
  const branch = values.get('--branch');
  const ci = values.get('--ci');
  if (applicationUid === undefined || branch === undefined || ci === undefined) {
    throw new Error(
      `tag ${action} requires --app, --branch and --ci true.\n${TAG_USAGE}`
    );
  }
  parseApplicationUid(applicationUid);
  if (ci !== 'true') {
    throw new Error(`--ci must be true: only CI tags are supported, got "${ci}".`);
  }
  if (action === 'ensure') return { action, name, applicationUid, branch };

  const id = values.get('--id');
  if (id === undefined || !isValidTagId(id)) {
    throw new Error(
      `tag delete requires --id with the tag id (a UUID) that tag ensure printed, got "${String(id)}".`
    );
  }
  return { action, name, applicationUid, branch, id };
}

function formatBuildTargets(): string {
  const targets = [...ZEPHYR_BUILD_TARGETS];
  const last = targets.pop();
  return targets.length > 0 ? `${targets.join(', ')}, or ${last}` : String(last);
}

function printHelp(): void {
  console.log(`
Usage: ze-cli [options] <command> [args...]
       ze-cli deploy <directory> [options]
       ze-cli doctor [directory] [--format json|text] [--online [--timeout ms]]
       ze-cli tag ensure eph-pr-<number> --app <uid> --branch <branch> --ci true [--format json|text]
       ze-cli tag delete eph-pr-<number> --app <uid> --branch <branch> --ci true --id <id> [--format json|text]

Run a build command and automatically upload assets to Zephyr, or deploy
pre-built assets from a directory.

Commands:
  <command> [args...]      Run a build command and upload (default)
  deploy <directory>       Upload pre-built assets from a directory
  doctor [directory]       Inspect project readiness without installing or building
  tag ensure eph-pr-<n>    Find or create the pull request preview tag that follows the
                           CI builds of --branch; Zephyr refuses a tag with other rules
  tag delete eph-pr-<n>    Delete that tag, only while it still has --id and those rules
                           Tag commands authenticate with ZE_CI_TOKEN only, need a Zephyr
                           API with CI preview tags, and are not in ze-cli 1.11.1

Options:
  --ssr                    Mark this snapshot as server-side rendered
  --target, -t <target>    Build target: ${formatBuildTargets()} (default: web)
  --metadata <path>        JSON sidecar for Module Federation publication metadata
  --verbose                Enable verbose output
  --format <json|text>     Doctor report format, or deploy and tag result format; json
                           prints one JSON document on stdout and logs on stderr, also
                           when deploy or tag fails (default: text)
  --online                 Doctor only: also check that Zephyr can be reached and that
                           the token and application work (read-only network requests)
  --timeout <milliseconds> Doctor --online only: limit for each check (default: 5000)
  --app <uid>              Tag only: application UID, <app>.<repo>.<org>
  --branch <branch>        Tag only: the exact source branch the tag follows
  --ci true                Tag only: the tag follows CI builds only (the only supported value)
  --id <id>                Tag delete only: the tag id that tag ensure printed
  --help, -h               Show this help message

Examples:
  # Run build commands
  ze-cli pnpm build
  ze-cli yarn build
  ze-cli tsc
  ze-cli NODE_ENV=production webpack
  ze-cli --ssr pnpm build
  ze-cli --metadata ./dist/zephyr-publication.json pnpm build

  # Deploy pre-built assets
  ze-cli deploy ./dist
  ze-cli deploy ./dist --ssr
  ze-cli deploy ./build --target ios
  ze-cli deploy ./dist --target worker
  ze-cli deploy ./dist --metadata ./dist/zephyr-publication.json

  # Inspect without mutation
  ze-cli doctor .
  ze-cli doctor ./apps/host --format json
  ze-cli doctor . --online

  # Manage a CI preview tag (JSON on stdout, logs on stderr)
  ze-cli tag ensure eph-pr-42 --app host.example-repo.example-org --branch feat/example --ci true --format json
  ze-cli tag delete eph-pr-42 --app host.example-repo.example-org --branch feat/example --ci true --id <id> --format json

  # Build without deploying (no Zephyr request, no token, no git information)
  ZE_DISABLED=true ze-cli pnpm build

How it works:
  - For run commands, ze-cli executes your build command and automatically
    detects the output directory to upload assets.
  - For deploy commands, ze-cli uploads assets from the specified directory.
  - The doctor command only reads project, package, config, lockfile, and diagnostic
    artifact metadata. It never installs, edits, builds, or deploys. By default it makes
    no network request. With --online it also sends read-only requests to Zephyr to
    check the API, the gateway, the token (sent as a bearer header, never stored or
    changed), the application configuration and the edge URL.
  - With ZE_DISABLED=true, ze-cli runs the build and does not contact Zephyr. It says that
    the bundle is not deployed.
  - All stdout/stderr from build commands are passed through.
  - ze-cli logs are written to stderr only.

Note: No configuration file is needed. Zephyr will automatically detect
application information from your package.json and git repository.

For more information: https://docs.zephyr-cloud.io/cli
`);
}
