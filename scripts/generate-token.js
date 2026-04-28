// Mint a JWT for any seeded userId.
// Usage:
//   node scripts/generate-token.js                                 # defaults to Alex Mercer
//   node scripts/generate-token.js <userId>
//   node scripts/generate-token.js <userId> <name>
//
// The signing secret is the canonical hackathon secret, identical across all three tracks.

import crypto from 'node:crypto';

const SECRET = process.env.JWT_SECRET
  || '97791d4db2aa5f689c3cc39356ce35762f0a73aa70923039d8ef72a2840a1b02';

const SEED_USERS = {
  'f412f236-4edc-47a2-8f54-8763a6ed2ce8': 'Alex Mercer',
  'fcd434aa-2201-4060-aeb2-f44c77aa0683': 'Jordan Lee',
  '84a6a3dd-f2d0-4167-960b-7319a6033d49': 'Sam Rivera',
  '4f2f0816-f350-4684-b6c3-29bbddbb1869': 'Casey Kim',
  '75076413-e8e8-44ac-861f-c7acb3902d6d': 'Morgan Bell',
  '8effb0f2-f16b-4b5f-87ab-7ffca376f309': 'Taylor Grant',
  '50dd1053-73b0-43c5-8d0f-d2af88c01451': 'Riley Stone',
  'af2cfc5e-c132-4989-9c12-2913f89271fb': 'Drew Patel',
  '9419073a-3d58-4ee6-a917-be2d40aecef2': 'Quinn Torres',
  'e84ea28c-e5a7-49ef-ac26-a873e32667bd': 'Avery Chen',
};

function b64url(s) {
  return Buffer.from(s).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function signJwt(payload, secret = SECRET) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}

const sub = process.argv[2] || 'f412f236-4edc-47a2-8f54-8763a6ed2ce8';
const name = process.argv[3] || SEED_USERS[sub] || 'Test Trader';
const now = Math.floor(Date.now() / 1000);
const token = signJwt({ sub, iat: now, exp: now + 86400, role: 'trader', name });

if (process.argv[1].endsWith('generate-token.js')) {
  process.stdout.write(token + '\n');
}
