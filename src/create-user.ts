import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { createAuthDependencies } from './bootstrap/container.ts';
import { ConfigurationError, loadConfig } from './config/env.ts';
import { createPostgresConnection } from './shared/database/postgres.ts';
import { AppError } from './shared/errors/index.ts';
import { createLogger } from './shared/observability/logger.ts';

/**
 * Creates a user with an email/password credential from the command line:
 *
 *   pnpm user:create --email ana@example.com --first-name Ana --last-name "López Ruiz" --admin
 *
 * The password is always typed at a hidden prompt (twice), never passed as an argument, so it
 * does not end up in the shell history, the process list or any file. `--admin` assigns the
 * system "administrator" role (every active permission): use it for the first user only.
 */
const USAGE =
  'Usage: pnpm user:create --email <email> --first-name <name> --last-name <surnames> ' +
  '[--username <username>] [--status ACTIVE|PENDING] [--admin] [--must-change-password]\n';

const STATUSES = ['ACTIVE', 'PENDING'] as const;

function write(text: string): void {
  process.stdout.write(text);
}

/** Reads a line without echoing it. */
async function promptHidden(question: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    const answer = rl.question(question);
    muted = true;
    return await answer;
  } finally {
    rl.close();
    write('\n');
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      username: { type: 'string' },
      'first-name': { type: 'string' },
      'last-name': { type: 'string' },
      status: { type: 'string', default: 'ACTIVE' },
      admin: { type: 'boolean', default: false },
      'must-change-password': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const email = values.email?.trim();
  const firstName = values['first-name'];
  const lastName = values['last-name'];
  const status = STATUSES.find((candidate) => candidate === values.status);
  if (email === undefined || firstName === undefined || lastName === undefined || !status) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  if (!process.stdin.isTTY) {
    process.stderr.write(
      'Run this command in an interactive terminal: it asks for the password.\n',
    );
    process.exitCode = 2;
    return;
  }

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(
      `${error instanceof ConfigurationError ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const password = await promptHidden('Password (min. 12 characters): ');
  if (password !== (await promptHidden('Repeat the password: '))) {
    process.stderr.write('The passwords do not match. Nothing was created.\n');
    process.exitCode = 1;
    return;
  }

  const logger = createLogger(config).child({ component: 'user-create' });
  const postgres = createPostgresConnection({
    config: config.database,
    applicationName: 'user-create',
    logger,
  });
  try {
    const { createUser, administratorRole } = createAuthDependencies(postgres.db, config);
    const user = await createUser({
      email,
      username: values.username ?? email.split('@')[0] ?? email,
      firstName,
      lastName,
      status,
      password,
      mustChangePassword: values['must-change-password'],
    });
    write(`User created: ${user.username} <${user.email}> (${user.status}), id ${user.id}\n`);

    if (values.admin) {
      const granted = await administratorRole.grantAdministrator(user.id);
      write(`Role "${granted.roleCode}" assigned (${granted.permissionCount} permissions).\n`);
    }
  } catch (error) {
    if (error instanceof AppError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
    } else {
      logger.error({ err: error }, 'Could not create the user');
    }
    process.exitCode = 1;
  } finally {
    await postgres.close();
  }
}

await main();
