import { $ } from 'bun'
import { readFile, rename, rm } from 'node:fs/promises'

const outfile = './resources/preview-agent.js'
const tmpfile = `${outfile}.${process.pid}.tmp`

try {
  await $`bun build ./src/preview-agent/index.ts --outfile=${tmpfile} --format=iife --minify`
  const current = await readFile(outfile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (current && current.equals(await readFile(tmpfile))) {
    console.log('preview-agent.js unchanged')
  } else {
    await rename(tmpfile, outfile)
    console.log('preview-agent.js built')
  }
} finally {
  await rm(tmpfile, { force: true })
}
