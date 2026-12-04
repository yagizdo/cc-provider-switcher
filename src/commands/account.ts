import { type Command } from 'commander'
import {
  saveAccount,
  switchAccount,
  listAccounts,
  deleteAccount,
} from '../accounts/account-manager.js'
import {
  createProfile,
  deleteProfile,
  linkShared,
  listProfiles,
  memoryDirFor,
  profileDir,
  profileExists,
  readProfileMeta,
  validateProfileName,
} from '../accounts/profile-dirs.js'
import { readAuthState, loginOverrideWarning } from '../config/auth-source.js'
import { spawnClaude } from './run.js'
import * as display from '../utils/display.js'

export function registerAccountCommand(program: Command, claudeArgs: string[] = []): void {
  const account = program.command('account').description('Manage Claude accounts')

  account
    .command('add <name>')
    .description('Create a profile folder with its own Claude Code login; everything else is shared with ~/.claude')
    .option('--own-memory', 'Keep auto memory in this profile instead of sharing it')
    .action(async (name: string, opts: { ownMemory?: boolean }) => {
      try {
        validateProfileName(name)
        if ((await listAccounts()).some((a) => a.name === name)) {
          throw new Error(`"${name}" is already a saved login (ccs account save). Pick another name.`)
        }
        const dir = await createProfile(name, { ownMemory: opts.ownMemory === true })
        display.success(`Profile "${name}" created in ${dir}.`)
        display.info(`Run "ccs account run ${name}". Claude Code asks you to log in the first time.`)
      } catch (err) {
        display.error(err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
    })

  account
    .command('run <name>')
    .description('Start Claude Code with a profile folder (claude args go after --)')
    .action(async (name: string) => {
      try {
        validateProfileName(name)
        if (!(await profileExists(name))) {
          throw new Error(`Profile "${name}" not found. Create it with "ccs account add ${name}".`)
        }
        const dir = profileDir(name)
        await linkShared(dir)
        const args = [...claudeArgs]
        if (!(await readProfileMeta(dir)).ownMemory) {
          if (args.some((a) => a === '--settings' || a.startsWith('--settings='))) {
            display.warn('Your --settings replaces the one ccs adds, so auto memory stays in this profile for this session.')
          } else {
            args.unshift('--settings', JSON.stringify({ autoMemoryDirectory: await memoryDirFor(process.cwd()) }))
          }
        }
        spawnClaude(args, { ...process.env, CLAUDE_CONFIG_DIR: dir }, `Starting Claude Code with profile "${name}"`)
      } catch (err) {
        display.error(err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
    })

  account
    .command('save <name>')
    .description('Save current Claude credentials as a named profile')
    .action(async (name: string) => {
      try {
        await saveAccount(name)
        display.success(`Account "${name}" saved.`)
      } catch (err) {
        display.error(String(err))
        process.exit(1)
      }
    })

  account
    .command('switch <name>')
    .description('Switch to a saved account profile')
    .action(async (name: string) => {
      try {
        await switchAccount(name)
        display.success(`Switched to account "${name}".`)
        display.info(SWITCH_HINT)
        const { source } = await readAuthState()
        if (source) display.warn(loginOverrideWarning(source))
      } catch (err) {
        display.error(String(err))
        process.exit(1)
      }
    })

  account
    .command('list')
    .description('List all saved account profiles')
    .action(async () => {
      const [accounts, profiles] = await Promise.all([listAccounts(), listProfiles()])
      if (accounts.length === 0 && profiles.length === 0) {
        display.info('No accounts. Run "ccs account add <name>" to create one.')
        return
      }
      display.table([
        ...profiles.map((p): [string, string] => ['  ' + p, `profile folder ${profileDir(p)}`]),
        ...accounts.map((a): [string, string] => [(a.active ? '* ' : '  ') + a.name, `saved login ${a.savedAt}`]),
      ])
    })

  account
    .command('delete <name>')
    .description('Delete a saved account profile')
    .action(async (name: string) => {
      const folder = await profileExists(name)
      const prompt = folder
        ? `Delete profile "${name}"? Claude Code signs out of it; memory and sessions are kept.`
        : `Delete account "${name}"?`
      const confirmed = await display.confirm(prompt)
      if (!confirmed) {
        display.info('Cancelled.')
        return
      }
      try {
        if (folder) {
          const result = await deleteProfile(name)
          if (result.merged.length > 0) display.info(`Added ${result.merged.length} memory file(s) to the shared memory.`)
          if (result.conflicts.length > 0) {
            display.warn(`These memory files differ from the shared ones and were not merged: ${result.conflicts.join(', ')}`)
          }
          if (result.backup) display.info(`Kept its sessions and memory in ${result.backup}`)
          display.success(`Profile "${name}" deleted.`)
          return
        }
        await deleteAccount(name)
        display.success(`Account "${name}" deleted.`)
      } catch (err) {
        display.error(String(err))
        process.exit(1)
      }
    })
}

const SWITCH_HINT = 'Tip: with "ccs account add <name>", each account gets its own Claude Code folder and ccs never copies its login.'
