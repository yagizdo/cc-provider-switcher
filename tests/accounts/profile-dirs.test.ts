import { describe, it, expect, afterEach } from 'vitest'
import os from 'os'
import path from 'path'
import fs from 'fs/promises'
import { autoMemoryFor, deleteProfile, linkShared } from '../../src/accounts/profile-dirs.js'

const tmpDir = path.join(os.tmpdir(), `ccs-profiles-test-${process.pid}`)
const dirs = {
  profiles: path.join(tmpDir, 'profiles'),
  backups: path.join(tmpDir, 'backups'),
  shared: path.join(tmpDir, 'claude'),
  sharedConfig: path.join(tmpDir, 'claude.json'),
}
const slug = '-repo'
const sharedMemory = path.join(dirs.shared, 'projects', slug, 'memory')
const profile = path.join(dirs.profiles, 'work')
const profileMemory = path.join(profile, 'projects', slug, 'memory')

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

describe('deleteProfile', () => {
  // Losing the real ~/.claude, or memory written under the profile, is the worst outcome of a delete.
  it('removes only the profile, keeps the shared folder and the profile memory', async () => {
    await fs.mkdir(path.join(dirs.shared, 'skills', 'x'), { recursive: true })
    await fs.writeFile(path.join(dirs.shared, 'settings.json'), '{"a":1}')
    await fs.writeFile(path.join(dirs.shared, 'skills', 'x', 'SKILL.md'), 'skill')
    await fs.mkdir(sharedMemory, { recursive: true })
    await fs.writeFile(path.join(sharedMemory, 'MEMORY.md'), '- [A](a.md)\n')
    await fs.writeFile(path.join(sharedMemory, 'a.md'), 'shared a')
    await fs.mkdir(profileMemory, { recursive: true })
    await fs.symlink(path.join(dirs.shared, 'settings.json'), path.join(profile, 'settings.json'))
    await fs.symlink(path.join(dirs.shared, 'skills'), path.join(profile, 'skills'))
    await fs.writeFile(path.join(profileMemory, 'MEMORY.md'), '- [A](a.md)\n- [B](b.md)\n')
    await fs.writeFile(path.join(profileMemory, 'a.md'), 'profile a')
    await fs.writeFile(path.join(profileMemory, 'b.md'), 'profile b')

    const result = await deleteProfile('work', dirs, async () => {})

    await expect(fs.lstat(profile)).rejects.toThrow()
    expect(await fs.readFile(path.join(dirs.shared, 'settings.json'), 'utf-8')).toBe('{"a":1}')
    expect(await fs.readFile(path.join(dirs.shared, 'skills', 'x', 'SKILL.md'), 'utf-8')).toBe('skill')
    // New memory joins the shared one; a same-named file with other content is never overwritten.
    expect(await fs.readFile(path.join(sharedMemory, 'b.md'), 'utf-8')).toBe('profile b')
    expect(await fs.readFile(path.join(sharedMemory, 'a.md'), 'utf-8')).toBe('shared a')
    expect(await fs.readFile(path.join(sharedMemory, 'MEMORY.md'), 'utf-8')).toBe('- [A](a.md)\n- [B](b.md)\n')
    expect(result.conflicts).toEqual([path.join(slug, 'memory', 'a.md')])
    expect(await fs.readFile(path.join(result.backup!, 'projects', slug, 'memory', 'a.md'), 'utf-8')).toBe('profile a')
  })

  // On a case-insensitive disk "WORK" finds the "work" folder, but the logout would target another Keychain item.
  it('refuses a name that differs from the folder only in case', async () => {
    await fs.mkdir(profile, { recursive: true })
    let loggedOut = false
    await expect(deleteProfile('WORK', dirs, async () => { loggedOut = true })).rejects.toThrow('not found')
    expect(loggedOut).toBe(false)
    expect((await fs.lstat(profile)).isDirectory()).toBe(true)
  })

  // A file a profile session created (no ~/.claude entry to link to) is the user's work; delete must not destroy it.
  it('keeps the real files of the profile in the backup', async () => {
    await fs.mkdir(dirs.shared, { recursive: true })
    await fs.mkdir(path.join(profile, 'agents'), { recursive: true })
    await fs.writeFile(path.join(profile, 'CLAUDE.md'), 'mine')
    await fs.writeFile(path.join(profile, 'agents', 'a.md'), 'agent')

    const result = await deleteProfile('work', dirs, async () => {})

    await expect(fs.lstat(profile)).rejects.toThrow()
    expect(await fs.readFile(path.join(result.backup!, 'CLAUDE.md'), 'utf-8')).toBe('mine')
    expect(await fs.readFile(path.join(result.backup!, 'agents', 'a.md'), 'utf-8')).toBe('agent')
  })

  // --own-memory promises the memory stays with that account, after a delete too.
  it('does not merge the memory of an --own-memory profile', async () => {
    await fs.mkdir(profileMemory, { recursive: true })
    await fs.writeFile(path.join(profile, '.ccs-profile.json'), '{"ownMemory":true}')
    await fs.writeFile(path.join(profileMemory, 'b.md'), 'private')

    const result = await deleteProfile('work', dirs, async () => {})

    expect(result.merged).toEqual([])
    await expect(fs.lstat(path.join(sharedMemory, 'b.md'))).rejects.toThrow()
  })
})

describe('linkShared', () => {
  // Claude Code would create a missing entry inside the profile, where no other account sees it.
  it('links customization entries even when ~/.claude has none yet', async () => {
    await fs.mkdir(dirs.shared, { recursive: true })
    await fs.mkdir(profile, { recursive: true })

    await linkShared(profile, dirs.shared)

    for (const name of ['CLAUDE.md', 'settings.json', 'agents', 'skills']) {
      expect((await fs.lstat(path.join(profile, name))).isSymbolicLink()).toBe(true)
    }
  })
})

describe('autoMemoryFor', () => {
  // A user-level autoMemoryDirectory reaches the profile through the linked settings.json: ccs must not split
  // memory from a plain claude, and an --own-memory profile must not end up in that folder.
  it('follows a user-level autoMemoryDirectory', async () => {
    await fs.mkdir(dirs.shared, { recursive: true })
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(dirs.shared, 'settings.json'), '{"autoMemoryDirectory":"~/vault"}')

    expect(await autoMemoryFor(profile, tmpDir, dirs.shared)).toBeUndefined()

    await fs.writeFile(path.join(profile, '.ccs-profile.json'), '{"ownMemory":true}')
    expect(await autoMemoryFor(profile, tmpDir, dirs.shared)).toContain(path.join(await fs.realpath(profile), 'projects'))
  })
})
