import fs from 'fs/promises'
import { constants } from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { CCS_BACKUPS_DIR, CCS_PROFILES_DIR, CLAUDE_HOME_CONFIG_FILE, CLAUDE_HOME_DIR } from '../utils/paths.js'
import { readJsonFile, writeJsonFile } from '../utils/fs.js'

// A folder profile is a CLAUDE_CONFIG_DIR of its own: Claude Code keeps and refreshes its login there,
// and ccs never reads or stores the token.
interface ProfileDirs {
  profiles: string
  backups: string
  shared: string
  sharedConfig: string
}

const DEFAULT_DIRS: ProfileDirs = {
  profiles: CCS_PROFILES_DIR,
  backups: CCS_BACKUPS_DIR,
  shared: CLAUDE_HOME_DIR,
  sharedConfig: CLAUDE_HOME_CONFIG_FILE,
}

interface ProfileMeta {
  ownMemory: boolean
}

const META_FILE = '.ccs-profile.json'

// Entries Claude Code reads from the config folder but does not create on start. When ~/.claude lacks one, a profile
// session would create it inside the profile, where no other account sees it; an empty one in ~/.claude gets linked.
const SEEDED: [name: string, content: string | null][] = [
  ['CLAUDE.md', ''],
  ['settings.json', '{}\n'],
  ['agents', null],
  ['skills', null],
  ['commands', null],
  ['rules', null],
  ['output-styles', null],
]

// Entries tied to a login, an organization, one process or one account's sessions. The list is the one
// Claude Code's own runner skips when it copies a config folder (2.1.335), plus transcripts and prompt history.
const PER_ACCOUNT = new Set(
  `projects history.jsonl sessions todos shell-snapshots statsig file-history ide logs backups hfi-auth.json
  config.json ccr-home-seed.json jobs teams usage-data shares state uploads feedback feedback-bundles plans
  telemetry dump-prompts debug traces startup-perf cache mcp-discovery-cache mcp-needs-auth-cache.json
  gh-pr-status-cache.json tasks local antproto.json ccr session-env bridge-spawn child-logs active-time.json
  loop.md server-sessions.json image-cache paste-cache file-transfers mcp-skill-archives stats-cache.json
  api-dumps chrome downloads local-settings project-settings remote remote-control scratch seed-admin
  storage-v2 systemd`.split(/\s+/)
)
const PER_ACCOUNT_PREFIXES = ['.', 'daemon', 'agent-memory', 'policy-limits', 'remote-settings']

function isShared(name: string): boolean {
  return !PER_ACCOUNT.has(name) && !name.endsWith('.lock') && !PER_ACCOUNT_PREFIXES.some((p) => name.startsWith(p))
}

export function profileDir(name: string, dirs = DEFAULT_DIRS): string {
  return path.join(dirs.profiles, name)
}

export function validateProfileName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
    throw new Error(`Invalid profile name "${name}". Use letters, digits, ".", "_" or "-".`)
  }
}

// Exact name only: lstat matches "Work" for "work" on a case-insensitive disk, but Claude Code names the
// Keychain item after the exact path string, so another spelling would sign out of the wrong item.
export async function profileExists(name: string, dirs = DEFAULT_DIRS): Promise<boolean> {
  return (await listProfiles(dirs)).includes(name)
}

export async function listProfiles(dirs = DEFAULT_DIRS): Promise<string[]> {
  const entries = await fs.readdir(dirs.profiles, { withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => a.localeCompare(b))
}

export async function readProfileMeta(dir: string): Promise<ProfileMeta> {
  return (await readJsonFile<ProfileMeta>(path.join(dir, META_FILE))) ?? { ownMemory: false }
}

export async function createProfile(name: string, opts: ProfileMeta, dirs = DEFAULT_DIRS): Promise<string> {
  validateProfileName(name)
  const dir = profileDir(name, dirs)
  await fs.mkdir(dirs.profiles, { recursive: true })
  try {
    await fs.mkdir(dir, { mode: 0o700 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Profile "${name}" already exists.`)
    throw err
  }
  try {
    await writeJsonFile(path.join(dir, META_FILE), opts, 0o600)
    await copyConfig(dir, dirs.sharedConfig)
    await linkShared(dir, dirs.shared)
  } catch (err) {
    // A half-built folder would block a retry with "already exists"; rm does not follow its links.
    await fs.rm(dir, { recursive: true, force: true })
    if ((err as NodeJS.ErrnoException).code === 'EPERM' && process.platform === 'win32') {
      throw new Error('Windows creates symbolic links only with Developer Mode on or from an administrator terminal. Turn on Developer Mode and run the command again.')
    }
    throw err
  }
  return dir
}

async function copyConfig(dir: string, sharedConfig: string): Promise<void> {
  // MCP servers and project trust carry over; the account identity, onboarding state and account caches do not,
  // so Claude Code starts its own login on the first run.
  const config = await readJsonFile<Record<string, unknown>>(sharedConfig)
  if (config) {
    await writeJsonFile(path.join(dir, '.claude.json'), { mcpServers: config.mcpServers, projects: config.projects }, 0o600)
  }
}

// Links every shared entry the profile does not have yet, so a folder Claude Code adds later shows up on the next run.
// Links point at the real target: Claude Code writes through one symlink hop and would replace a second link with a file.
// Returns the shared names the profile holds as real entries: those are not shared and drift from ~/.claude.
export async function linkShared(dir: string, sharedDir = CLAUDE_HOME_DIR): Promise<string[]> {
  const shared = await fs.realpath(sharedDir).catch(() => null)
  if (!shared) return []
  for (const [name, content] of SEEDED) {
    const entry = path.join(shared, name)
    if (await fs.lstat(entry).catch(() => null)) continue
    // wx and a plain mkdir never replace what appeared in the meantime, such as a dotfiles link.
    await (content === null ? fs.mkdir(entry) : fs.writeFile(entry, content, { flag: 'wx' })).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err
    })
  }
  const drifted: string[] = []
  for (const name of await fs.readdir(shared)) {
    if (!isShared(name)) continue
    const link = path.join(dir, name)
    const stat = await fs.lstat(link).catch(() => null)
    if (stat) {
      if (!stat.isSymbolicLink()) drifted.push(name)
      continue
    }
    const target = await fs.realpath(path.join(shared, name)).catch(() => path.join(shared, name))
    // Another run of the same profile may have linked it a moment ago.
    await fs.symlink(target, link).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err
    })
  }
  return drifted
}

// The folder to pass as autoMemoryDirectory, or undefined to leave the choice to Claude Code. A user-level
// autoMemoryDirectory is one folder for every project and reaches the profile through the linked settings.json:
// a shared profile then needs nothing, and an --own-memory profile needs its own folder.
export async function autoMemoryFor(dir: string, cwd: string, sharedDir = CLAUDE_HOME_DIR): Promise<string | undefined> {
  const settings = await readJsonFile<{ autoMemoryDirectory?: unknown }>(path.join(sharedDir, 'settings.json'))
  const userSet = typeof settings?.autoMemoryDirectory === 'string'
  if ((await readProfileMeta(dir)).ownMemory) return userSet ? memoryDirFor(cwd, dir) : undefined
  return userSet ? undefined : memoryDirFor(cwd, sharedDir)
}

// Same rule as Claude Code 2.1.335: the main repository root (worktrees and subfolders share it), else the real cwd;
// every non-alphanumeric becomes "-", and keys over 200 chars are cut and get a hash.
export async function memoryDirFor(cwd: string, sharedDir = CLAUDE_HOME_DIR): Promise<string> {
  const override = process.env.CLAUDE_CODE_PROJECT_DIR_NAME
  const key =
    override && /^[A-Za-z0-9_-]{1,64}$/.test(override) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(override)
      ? override
      : projectKey(await projectRoot(cwd))
  const shared = await fs.realpath(sharedDir).catch(() => sharedDir)
  return path.join(shared, 'projects', key, 'memory')
}

async function projectRoot(cwd: string): Promise<string> {
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf-8' })
    return res.status === 0 ? res.stdout.trim() : undefined
  }
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  // shortcut: submodules and bare repos use the working-tree top level, not measured against Claude Code; check if one splits memory.
  const root = common?.endsWith(`${path.sep}.git`) ? path.dirname(common) : (common && git(['rev-parse', '--show-toplevel'])) || cwd
  return fs.realpath(root).catch(() => root)
}

function projectKey(dir: string): string {
  const key = dir.replace(/[^a-zA-Z0-9]/g, '-')
  if (key.length <= 200) return key
  let hash = 0
  for (let i = 0; i < dir.length; i++) hash = ((hash << 5) - hash + dir.charCodeAt(i)) | 0
  return `${key.slice(0, 200)}-${Math.abs(hash).toString(36)}`
}

interface DeleteResult {
  merged: string[]
  conflicts: string[]
  backup: string
}

async function claudeLogout(dir: string): Promise<void> {
  const res = spawnSync('claude', ['auth', 'logout'], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdio: 'inherit' })
  if (res.error) {
    throw new Error(`Could not run "claude auth logout" (${res.error.message}). Nothing was deleted.`)
  }
  if (res.status !== 0) throw new Error(`"claude auth logout" failed (exit ${res.status}). Nothing was deleted.`)
}

// Signs out through Claude Code (it removes the Keychain item or the plaintext login file), adds a shared profile's
// memory to the shared memory, then moves the whole folder into the backups: files a session created inside the
// profile are the user's work, and ccs does not know them all. The links move as links; ~/.claude is never touched.
export async function deleteProfile(
  name: string,
  dirs = DEFAULT_DIRS,
  logout: (dir: string) => Promise<void> = claudeLogout
): Promise<DeleteResult> {
  validateProfileName(name)
  const dir = profileDir(name, dirs)
  if (!(await profileExists(name, dirs))) throw new Error(`Profile "${name}" not found.`)

  const shared = await fs.realpath(dirs.shared).catch(() => dirs.shared)
  const blocking: string[] = []
  for (const file of ['installed_plugins.json', 'known_marketplaces.json']) {
    const data = await readJsonFile<Record<string, unknown>>(path.join(shared, 'plugins', file))
    const entries = data?.plugins && typeof data.plugins === 'object' ? data.plugins : (data ?? {})
    for (const [key, value] of Object.entries(entries)) {
      if (JSON.stringify(value).includes(dir + path.sep)) blocking.push(key)
    }
  }
  if (blocking.length > 0) {
    throw new Error(
      `These plugins were installed from profile "${name}" and are loaded from its folder: ${blocking.join(', ')}. Remove them, or install them again from a plain "claude" session, then delete the profile.`
    )
  }

  await logout(dir)

  const result: DeleteResult = {
    merged: [],
    conflicts: [],
    backup: path.join(dirs.backups, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`),
  }
  if (!(await readProfileMeta(dir)).ownMemory) {
    const projects = path.join(dir, 'projects')
    for (const project of await fs.readdir(projects, { withFileTypes: true }).catch(() => [])) {
      if (!project.isDirectory()) continue
      await mergeMemory(path.join(projects, project.name, 'memory'), path.join(shared, 'projects', project.name, 'memory'), project.name, result)
    }
  }
  await fs.mkdir(dirs.backups, { recursive: true })
  await fs.rename(dir, result.backup)
  return result
}

// Copies memory files the shared folder lacks and appends their index lines; a same-named file with other content
// stays only in the backup, so nothing is overwritten.
async function mergeMemory(from: string, to: string, project: string, result: DeleteResult): Promise<void> {
  if (!(await fs.lstat(from).catch(() => null))?.isDirectory()) return
  const files = (await fs.readdir(from, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name)
  const conflicts: string[] = []
  for (const file of files) {
    if (file === 'MEMORY.md') continue
    const src = await fs.readFile(path.join(from, file))
    const dst = await fs.readFile(path.join(to, file)).catch(() => null)
    if (dst === null) {
      await fs.mkdir(to, { recursive: true })
      await fs.copyFile(path.join(from, file), path.join(to, file), constants.COPYFILE_EXCL)
      result.merged.push(path.join(project, 'memory', file))
    } else if (!src.equals(dst)) {
      conflicts.push(file)
      result.conflicts.push(path.join(project, 'memory', file))
    }
  }
  if (!files.includes('MEMORY.md')) return
  const index = path.join(to, 'MEMORY.md')
  const current = await fs.readFile(index, 'utf-8').catch(() => '')
  const have = new Set(current.split('\n').map((l) => l.trim()))
  const lines = (await fs.readFile(path.join(from, 'MEMORY.md'), 'utf-8'))
    .split('\n')
    .filter((l) => l.trim() && !have.has(l.trim()) && !conflicts.some((c) => l.includes(`(${c})`)))
  if (lines.length === 0) return
  await fs.mkdir(to, { recursive: true })
  await fs.appendFile(index, (current && !current.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n')
}
