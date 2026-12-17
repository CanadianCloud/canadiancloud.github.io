// Keep the Turnstile secret and the group-to-invite-code map in Worker secrets.
const destinations = new Map([
  ['azure_vancouver', 'azurecanada.ca'],
  ['aws_vancouver', 'awscanada.ca'],
  ['canadian_cloud', 'canadiancloud.org'],
  ['hacker_rivals', 'hackerrivals.com'],
  ['committee_toronto_summit', 'canadiancloud.org'],
  ['committee_vancouver_summit', 'canadiancloud.org'],
  ['committee_hacker_rivals', 'canadiancloud.org'],
  ['committee_vancouver_aws', 'canadiancloud.org'],
  ['committee_vancouver_azure', 'canadiancloud.org'],
])

const maxFormBytes = 8192
const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
}

async function readForm(body) {
  const bytes = new Uint8Array(maxFormBytes)
  let size = 0
  for await (const chunk of body) {
    if (size + chunk.byteLength > maxFormBytes) return null
    bytes.set(chunk, size)
    size += chunk.byteLength
  }
  return new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, size)))
}

function failure(status) {
  const reason = status >= 500
    ? 'The WhatsApp invitation is temporarily unavailable.'
    : 'We couldn’t verify this request.'
  return new Response(`${reason} Please go back to the community page and try again.`, {
    status,
    headers,
  })
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/join') return failure(404)
    if (request.method !== 'POST') return failure(405)
    const type = request.headers.get('Content-Type')?.split(';')[0].trim()
    if (type !== 'application/x-www-form-urlencoded') return failure(415)
    if (Number(request.headers.get('Content-Length')) > maxFormBytes) return failure(413)
    if (!request.body) return failure(400)

    let form
    try {
      form = await readForm(request.body)
    } catch {
      return failure(400)
    }
    if (!form) return failure(413)
    const group = form.get('group')
    const domain = destinations.get(group)
    const origin = request.headers.get('Origin')
    if (!domain || (origin !== 'https://' + domain && origin !== 'https://www.' + domain)) {
      return failure(403)
    }
    const token = form.get('cf-turnstile-response')
    if (!token || token.length > 2048) return failure(400)
    if (!env.TURNSTILE_SECRET || !env.WHATSAPP_INVITES) return failure(503)

    try {
      const code = JSON.parse(env.WHATSAPP_INVITES)[group]
      if (typeof code !== 'string' || !/^[a-zA-Z0-9_-]{22}$/.test(code)) return failure(503)
      const check = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token }),
        signal: AbortSignal.timeout(8000),
      })
      if (!check.ok) return failure(503)
      const result = await check.json()
      if (result.success !== true || result.hostname !== new URL(origin).hostname || result.action !== group) {
        return failure(403)
      }
      return new Response(null, {
        status: 303,
        headers: { ...headers, Location: 'https://chat.whatsapp.com/' + code },
      })
    } catch {
      return failure(503)
    }
  },
}
