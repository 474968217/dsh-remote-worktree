#!/usr/bin/env node
// The Client entry must stay a classic script: the Client Module Loader reads it with a plain
// script tag, so any module syntax would break the whole file. TypeScript emits `export {}` for
// every file of a "type": "module" package, so the build removes exactly that marker and refuses
// to publish a Client entry that holds anything else module-shaped.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const file = join(root, 'dist', 'client.js')
const source = readFileSync(file, 'utf8')
const stripped = source.replace(/\r?\nexport \{\};?[ \t]*(\r?\n)?$/, '\n')

if (/(^|\n)[ \t]*(import|export)[ \t{*]/.test(stripped)) {
  console.error('dist/client.js still holds module syntax; the Client entry must be a classic script.')
  process.exit(1)
}

if (stripped !== source) writeFileSync(file, stripped)
