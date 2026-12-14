// Checks the Apple key in .env without printing it. Sends nothing to any device or account:
// APNs gets an all-zero device token, Sign in with Apple gets a made-up code.
const path = require('path');
const APP = '/home/wallet/public_html';
require(path.join(APP, 'node_modules/dotenv')).config({ path: path.join(APP, '.env') });
const http2 = require('http2'), https = require('https'), crypto = require('crypto');
const { appleJwt } = require(path.join(APP, 'dist/common/apple-jwt'));
const env = process.env;
const team = env.APNS_TEAM_ID || env.APPLE_TEAM_ID, kid = env.APNS_KEY_ID || env.APPLE_KEY_ID;
const pem = (env.APNS_PRIVATE_KEY || env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
console.log('team', team, 'key', kid);
try { const k = crypto.createPrivateKey(pem); console.log('private key parses:', k.asymmetricKeyType, k.asymmetricKeyDetails.namedCurve); }
catch (e) { console.log('PRIVATE KEY DOES NOT PARSE:', e.message); process.exit(1); }
const jwt = appleJwt(kid, pem, { iss: team, iat: Math.floor(Date.now() / 1000) });
function apns(host) {
  return new Promise((done) => {
    const s = http2.connect(host);
    s.on('error', (e) => done(`error ${e.message}`));
    const r = s.request({ ':method': 'POST', ':path': '/3/device/' + '0'.repeat(64), authorization: `bearer ${jwt}`,
      'apns-push-type': 'voip', 'apns-topic': 'com.dranzo.clariva.voip', 'apns-priority': '10', 'apns-expiration': '0' });
    let status, body = '';
    r.on('response', (h) => { status = h[':status']; });
    r.on('data', (d) => { body += d; });
    r.on('end', () => { s.close(); done(`${status} ${body}`); });
    r.end('{"aps":{}}');
  });
}
function siwa() {
  const clientId = (env.APPLE_CLIENT_IDS || 'com.dranzo.clariva').split(',')[0].trim();
  const now = Math.floor(Date.now() / 1000);
  const secret = appleJwt(env.APPLE_KEY_ID, (env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    { iss: env.APPLE_TEAM_ID, iat: now, exp: now + 300, aud: 'https://appleid.apple.com', sub: clientId });
  const form = new URLSearchParams({ client_id: clientId, client_secret: secret, grant_type: 'authorization_code', code: 'clariva-key-check' }).toString();
  return new Promise((done) => {
    const r = https.request('https://appleid.apple.com/auth/token', { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(form) } }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => done(`${res.statusCode} ${b} (client_id ${clientId})`));
    });
    r.on('error', (e) => done(`error ${e.message}`)); r.end(form);
  });
}
(async () => {
  console.log('APNs sandbox   :', await apns('https://api.sandbox.push.apple.com'), '  <- BadDeviceToken = key OK');
  console.log('APNs production:', await apns('https://api.push.apple.com'), '  <- BadDeviceToken = key OK');
  console.log('Sign in w/Apple:', await siwa(), '  <- invalid_grant = key OK');
})();
