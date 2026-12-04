import { describe, it, expect, afterEach } from 'vitest'
import os from 'os'
import path from 'path'
import fs from 'fs/promises'
import { writeFileAtomically } from '../../src/utils/fs.js'

const tmpDir = path.join(os.tmpdir(), `ccs-fs-test-${process.pid}`)

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

describe('writeFileAtomically', () => {
  // A settings.json linked into dotfiles or shared by a profile folder must stay a link after ccs writes it.
  it('writes through a symlink and keeps the link', async () => {
    const target = path.join(tmpDir, 'dotfiles', 'settings.json')
    const link = path.join(tmpDir, 'settings.json')
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, '{}')
    await fs.symlink(target, link)

    await writeFileAtomically(link, '{"a":1}')

    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
    expect(await fs.readFile(target, 'utf-8')).toBe('{"a":1}')
  })
})
