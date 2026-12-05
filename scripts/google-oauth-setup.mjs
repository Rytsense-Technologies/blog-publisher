#!/usr/bin/env node
/**
 * One-time interactive setup: connects the publisher to your own Google account (OAuth 2.0)
 * instead of a service account — see src/google/docsClient.mjs for why a service account
 * cannot be used on a non-Workspace account.
 *
 * Usage:
 *   node scripts/google-oauth-setup.mjs
 *
 * Needs GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET already in tools/blog-publisher/.env
 * (create an OAuth client: Google Cloud console → Credentials → Create credentials →
 * OAuth client ID → Application type "Desktop app"). This script opens a browser for you to
 * sign in and approve, runs a one-off local server to catch the redirect, exchanges the
 * resulting code for a refresh token, and prints it ONCE for you to paste into
 * GOOGLE_OAUTH_REFRESH_TOKEN yourself (locally and in Vercel's dashboard for production). It
 * never writes the token to a file or logs it anywhere other than this one line of your own
 * terminal.
 *
 * The callback carries a random `state` (see src/google/oauthState.mjs) that must match the one
 * this run generated, checked with a constant-time comparison; a request with a missing,
 * wrong, or already-used state is rejected without exchanging its code or trusting its content.
 */
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { loadEnv, getConfig } from '../src/config.mjs'
import { OAUTH_SCOPE } from '../src/google/docsClient.mjs'
import { generateState, validateState } from '../src/google/oauthState.mjs'
import { escapeHtml } from '../src/util/misc.mjs'

export function buildAuthUrl({ clientId, redirectUri, scope, state }) {
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('scope', scope)
  authUrl.searchParams.set('access_type', 'offline')
  // Forces Google to issue a fresh refresh token even if this account has consented before —
  // otherwise a repeat run can silently return no refresh_token at all.
  authUrl.searchParams.set('prompt', 'consent')
  authUrl.searchParams.set('state', state)
  return authUrl.toString()
}

/**
 * Builds the one-shot callback handler. Every outcome is reported through `onResult` instead of
 * calling process.exit directly, and the token exchange itself goes through the injectable
 * `exchangeCode` — both so this can be exercised in tests without a real HTTP server or network
 * call. `state` is captured once per run; `consumed` makes a second request with the same
 * (otherwise valid) state rejected as a replay.
 */
export function createCallbackHandler({ redirectUri, state, exchangeCode, onResult }) {
  let consumed = false
  const expectedPath = new URL(redirectUri).pathname
  return async function handleCallback(req, res) {
    const url = new URL(req.url, redirectUri)
    if (url.pathname !== expectedPath) {
      res.writeHead(404).end()
      return
    }

    const receivedState = url.searchParams.get('state')
    if (consumed || !validateState(receivedState, state)) {
      res.writeHead(400, { 'content-type': 'text/html' }).end('<p>Invalid or missing request. This callback was rejected.</p>')
      onResult({ type: 'rejected', reason: consumed ? 'state already used' : 'missing or invalid state' })
      return
    }
    consumed = true

    const error = url.searchParams.get('error')
    if (error) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<p>Google reported an error: ${escapeHtml(error)}. You can close this tab.</p>`)
      onResult({ type: 'error', error })
      return
    }

    const code = url.searchParams.get('code')
    if (!code) {
      res.writeHead(400).end('Missing code')
      onResult({ type: 'missing-code' })
      return
    }

    res.writeHead(200, { 'content-type': 'text/html' }).end('<p>Signed in. You can close this tab and return to the terminal.</p>')
    try {
      const tokens = await exchangeCode(code)
      onResult({ type: 'success', tokens })
    } catch (err) {
      onResult({ type: 'exchange-failed', error: err })
    }
  }
}

async function main() {
  const PORT = Number(process.env.GOOGLE_OAUTH_SETUP_PORT || 53682)
  const REDIRECT_URI = `http://127.0.0.1:${PORT}/oauth2callback`

  loadEnv()
  const { google } = getConfig()

  if (!google.oauthClientId || !google.oauthClientSecret) {
    console.error(
      '\nSet GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in tools/blog-publisher/.env first.\n' +
        'Create them at: Google Cloud console → APIs & Services → Credentials → Create credentials →\n' +
        'OAuth client ID → Application type "Desktop app".\n',
    )
    process.exit(1)
  }

  const state = generateState()
  const authUrl = buildAuthUrl({ clientId: google.oauthClientId, redirectUri: REDIRECT_URI, scope: OAUTH_SCOPE, state })

  console.log('\nOpen this URL in a browser, sign in with the Google account you want the publisher to use, and approve:\n')
  console.log(`  ${authUrl}\n`)
  console.log(`Waiting for the sign-in to complete (listening on ${REDIRECT_URI}) ...\n`)

  async function exchangeCode(code) {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: google.oauthClientId,
        client_secret: google.oauthClientSecret,
        code,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
      }),
    })
    const json = await tokenRes.json()
    if (!tokenRes.ok) throw new Error(json.error_description || json.error || `Token exchange failed (HTTP ${tokenRes.status})`)
    if (!json.refresh_token) {
      throw new Error(
        'Google did not return a refresh token. This usually means the account already has an active grant for ' +
          'this app. Revoke it at https://myaccount.google.com/permissions and run this script again.',
      )
    }
    return json
  }

  let server
  const handler = createCallbackHandler({
    redirectUri: REDIRECT_URI,
    state,
    exchangeCode,
    onResult: (result) => {
      if (result.type === 'rejected') {
        console.error(`\nRejected a callback (${result.reason}) — possibly a stale request or a CSRF attempt. Still waiting for the real sign-in...\n`)
        return // keep listening — the legitimate redirect may not have arrived yet
      }
      server.close()
      if (result.type === 'error') {
        console.error(`\nGoogle reported an error: ${result.error}\n`)
        process.exit(1)
      } else if (result.type === 'missing-code') {
        console.error('\nNo authorization code received.\n')
        process.exit(1)
      } else if (result.type === 'exchange-failed') {
        console.error(`\n${result.error.message}\n`)
        process.exit(1)
      } else if (result.type === 'success') {
        console.log("\nConnected. Paste this into tools/blog-publisher/.env (and into Vercel's Environment Variables for production):\n")
        console.log(`GOOGLE_OAUTH_REFRESH_TOKEN=${result.tokens.refresh_token}\n`)
        console.log('This value is a long-lived credential — treat it like a password. Do not commit it or paste it anywhere else.\n')
        process.exit(0)
      }
    },
  })

  server = http.createServer(handler)
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${PORT} is already in use. Set GOOGLE_OAUTH_SETUP_PORT to a free port and try again.\n`)
    } else {
      console.error(`\nLocal server error: ${err.message}\n`)
    }
    process.exit(1)
  })
  server.listen(PORT, '127.0.0.1')
}

// Runs the interactive flow only when executed directly (`node scripts/google-oauth-setup.mjs`),
// not when imported by tests for buildAuthUrl/createCallbackHandler.
if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
