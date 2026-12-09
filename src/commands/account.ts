import { type Command } from 'commander'
import {
  saveAccount,
  switchAccount,
  listAccounts,
  deleteAccount,
} from '../accounts/account-manager.js'
import {
  autoMemoryFor,
  createProfile,
  deleteProfile,
  linkShared,
  listProfiles,
  profileDir,
  profileExists,
  validateProfileName,
} from '../accounts/profile-dirs.js'
import { readAuthState, loginOverrideWarning } from '../config/auth-source.js'
import { spawnClaude } from './run.js'
import * as display from '../utils/display.js'

export function registerAccountCommand(program: Command, claudeArgs: string[]): void {
  const account = program.command('account').description('Manage Claude accounts')

  account
    .command('add <name>')
    .description('Create a profile folder with its own Claude Code login; everything else is shared with ~/.claude')
    .option('--own-memory', 'Keep auto memory in this profile instead of sharing it')
    .action(async (name: string, opts: { ownMemory?: boolean }) => {
      try {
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
        const drifted = await linkShared(dir)
        if (drifted.length > 0) {
          display.warn(
            `Only profile "${name}" has these, so other accounts do not see them: ${drifted.join(', ')}. To share one, move what you want to keep into ~/.claude and delete the profile's copy. The next run links it.`
          )
        }
        const args = [...claudeArgs]
        const memory = await autoMemoryFor(dir, process.cwd())
        if (memory) {
          if (args.some((a) => a === '--settings' || a.startsWith('--settings='))) {
            display.warn('Your --settings replaces the one ccs adds, so ccs cannot choose the auto memory folder for this session.')
          } else {
            args.unshift('--settings', JSON.stringify({ autoMemoryDirectory: memory }))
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
        if (await profileExists(name)) {
          throw new Error(`"${name}" is a profile folder (ccs account add). Pick another name.`)
        }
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
    .description('List profile folders and saved logins')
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
    .description('Delete a profile folder or a saved login')
    .action(async (name: string) => {
      const folder = await profileExists(name)
      const prompt = folder
        ? `Delete profile "${name}"? Claude Code signs out of it, and the folder moves to ~/.ccs/backups.`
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
          display.info(`Moved the profile folder to ${result.backup}`)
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
