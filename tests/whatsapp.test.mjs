import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../workers/whatsapp.mjs'

const groups = {
  azure_vancouver: 'www.azurecanada.ca',
  aws_vancouver: 'awscanada.ca',
  canadian_cloud: 'canadiancloud.org',
  hacker_rivals: 'hackerrivals.com',
  committee_toronto_summit: 'canadiancloud.org',
  committee_vancouver_summit: 'canadiancloud.org',
  committee_hacker_rivals: 'canadiancloud.org',
  committee_vancouver_aws: 'canadiancloud.org',
  committee_vancouver_azure: 'canadiancloud.org',
}
const codes = Object.fromEntries(Object.keys(groups).map((group, index) => [group, String(index).padStart(22, 'a')]))
const secrets = { TURNSTILE_SECRET: 'fixture-secret', WHATSAPP_INVITES: JSON.stringify(codes) }
function request(group, host, token = 'example') {
  return new Request('https://worker.example/join', {
    method: 'POST',
    headers: { Origin: 'https://' + host },
    body: new URLSearchParams({group, 'cf-turnstile-response': token}),
  })
}
let result
mock.method(globalThis, 'fetch', async (url, init) => {
  assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
  assert.equal(init.body.get('secret'), secrets.TURNSTILE_SECRET)
  if (result === 'network error') throw new Error('unreachable')
  return Response.json(result)
})
for (const [group, hostname] of Object.entries(groups)) {
  test('only verified ' + group + ' redirects to its intended group', async () => {
    for (const host of [hostname, hostname.startsWith('www.') ? hostname.slice(4) : 'www.' + hostname]) {
      result = { success: true, hostname: host, action: group }
      const success = await worker.fetch(request(group, host), secrets)
      assert.equal(success.status, 303)
      assert.equal(success.headers.get('location'), 'https://chat.whatsapp.com/' + codes[group])
      assert.match(success.headers.get('Cache-Control'), /no-store/)
      for (const badResult of [
        { ...result, action: 'different_group' }, { ...result, hostname: 'other.example' },
        { ...result, success: false }, { success: false, 'error-codes': ['timeout-or-duplicate'] },
        {}, 'network error',
      ]) {
        result = badResult
        const blocked = await worker.fetch(request(group, host), secrets)
        assert.ok(blocked.status >= 400)
        assert.equal(blocked.headers.get('location'), null)
        assert.doesNotMatch(await blocked.text(), /chat\.whatsapp|fixture-secret/)
      }
    }
  })
}
test('public and committee invites reject tokens from the wrong host or action', async () => {
  for (const [group, hostname, action] of [
    ['hacker_rivals', 'canadiancloud.org', 'hacker_rivals'],
    ['canadian_cloud', 'hackerrivals.com', 'canadian_cloud'],
    ['committee_hacker_rivals', 'hackerrivals.com', 'committee_hacker_rivals'],
    ['committee_hacker_rivals', 'canadiancloud.org', 'canadian_cloud'],
    ['canadian_cloud', 'canadiancloud.org', 'committee_hacker_rivals'],
  ]) {
    result = { success: true, hostname, action }
    const blocked = await worker.fetch(request(group, hostname), secrets)
    assert.equal(blocked.status, 403)
    assert.equal(blocked.headers.get('location'), null)
  }
})

test('the 8 KiB limit applies to streamed forms even without a reliable Content-Length', async () => {
  const original = request('aws_vancouver', 'awscanada.ca')
  const prefix = await original.text() + '&extra='
  result = { success: true, action: 'aws_vancouver', hostname: 'awscanada.ca' }
  for (const [length, declared, status] of [[8192, null, 303], [8193, null, 413], [8193, '20', 413]]) {
    const headers = new Headers(original.headers)
    if (declared) headers.set('Content-Length', declared)
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(prefix))
        controller.enqueue(new Uint8Array(length - prefix.length).fill(97))
        controller.close()
      },
    })
    const streamed = new Request(original.url, { method: 'POST', headers, body, duplex: 'half' })
    const response = await worker.fetch(streamed, secrets)
    assert.equal(response.status, status)
    if (status === 413) assert.equal(response.headers.get('location'), null)
  }
})

test('malformed, cross-community, unconfigured, and direct requests fail closed', async () => {
  result = {success: true, action: 'azure_vancouver', hostname: 'www.azurecanada.ca'}
  for (const bad of [
    new Request('https://worker.example/join'),
    request('azure_vancouver', 'awscanada.ca'),
    request('committee_vancouver_azure', 'www.azurecanada.ca'),
    request('azure_vancouver', 'www.azurecanada.ca', ''),
    request('azure_vancouver', 'www.azurecanada.ca', 'x'.repeat(2049)),
    request('__proto__', 'aws.example'),
    request('unknown', 'canadiancloud.org'),
    request('azure_vancouver', 'www.azurecanada.ca.evil.example')
  ]) {
    const response = await worker.fetch(bad, secrets)
    assert.ok(response.status >= 400)
    assert.equal(response.headers.get('location'), null)
  }
  for (const bad of [{}, { ...secrets, WHATSAPP_INVITES: 'invalid' }, {...secrets, WHATSAPP_INVITES: JSON.stringify({'azure_vancouver':'https://evil.example'})}]) {
    const response = await worker.fetch(request('azure_vancouver', 'www.azurecanada.ca'), bad)
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('location'), null)
  }
})
