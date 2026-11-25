#!/usr/bin/env node
// Usage: npm run publisher:hash-password -- <name> <password>
// Prints a PUBLISHER_ACCOUNTS entry. Join several with ";".
import { hashPassword } from '../src/server/auth.mjs'

const [name, password] = process.argv.slice(2)
if (!name || !password || password.length < 12) {
  console.error('Usage: npm run publisher:hash-password -- <name> <password>   (password: 12+ characters)')
  process.exit(1)
}
console.log(`${name.toLowerCase()}:${hashPassword(password)}`)
