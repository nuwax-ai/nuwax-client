import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { macPasskeySigningEnv, verifyPasskeyProfile } from './mac-passkey-signing.mjs';

const { appId, team, keychainAccessGroup } = JSON.parse(readFileSync(
  new URL('../nuwa-electron-shell/crates/agent-electron-client/src/shared/features/browser/macPasskey.json', import.meta.url),
  'utf8',
));
const now = Date.UTC(2026, 11, 12);
const entitlements = {
  'com.apple.application-identifier': `${team}.${appId}`,
  'com.apple.developer.team-identifier': team,
  'keychain-access-groups': [`${team}.*`],
};
const profile = { entitlements, allDevices: true, expires: '2044-12-07T08:43:08Z', certificateMatches: true };

test('accepts the Nuwax Developer ID profile with a matching keychain group', () => {
  verifyPasskeyProfile(profile, now);
  verifyPasskeyProfile({ ...profile, entitlements: { ...entitlements, 'keychain-access-groups': [keychainAccessGroup] } }, now);
});

test('rejects mismatched, development and expired profiles before signing', () => {
  for (const change of [
    { allDevices: false },
    { certificateMatches: false },
    { expires: '2026-12-11T08:43:08Z' },
    { entitlements: { ...entitlements, 'com.apple.application-identifier': `${team}.com.other.app` } },
    { entitlements: { ...entitlements, 'keychain-access-groups': [`${team}.com.other.app`] } },
  ]) {
    assert.throws(() => verifyPasskeyProfile({ ...profile, ...change }, now), /matching, unexpired/);
  }
});

test('only supplies the optional profile to signing when configured', () => {
  assert.equal(macPasskeySigningEnv({}), undefined);
  const cms = Buffer.from('example profile');
  assert.deepEqual(macPasskeySigningEnv({
    APPLE_MAC_PASSKEY_PROFILE: cms.toString('base64'),
    APPLE_SIGNING_IDENTITY: 'Developer ID Application',
    CSC_KEYCHAIN: 'signing.keychain',
  }), { profile: cms, identity: 'Developer ID Application', keychain: 'signing.keychain' });
});
