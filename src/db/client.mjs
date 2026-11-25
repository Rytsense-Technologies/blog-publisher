import { neon } from '@neondatabase/serverless'

export function createNeonClient(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for the Neon database')
  }

  if (!connectionString.startsWith('postgres://') &&
      !connectionString.startsWith('postgresql://')) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection string')
  }

  return neon(connectionString)
}
