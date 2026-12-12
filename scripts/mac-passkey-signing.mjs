import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { appId, team, keychainAccessGroup } = require('../nuwa-electron-shell/crates/agent-electron-client/src/shared/features/browser/macPasskey.json');
const applicationId = `${team}.${appId}`;
const groupKey = 'keychain-access-groups';
const appIdKey = 'com.apple.application-identifier';
const teamKey = 'com.apple.developer.team-identifier';

function plistValue(plist, key, format = 'raw') {
  return execFileSync('plutil', ['-extract', key, format, '-o', '-', '-'], { input: plist, encoding: 'utf8' }).trim();
}

export function verifyPasskeyProfile({ entitlements, allDevices, expires, certificateMatches }, now = Date.now()) {
  const groups = entitlements[groupKey];
  if (entitlements[appIdKey] !== applicationId || entitlements[teamKey] !== team ||
      !allDevices || !certificateMatches || !(Date.parse(expires) > now) ||
      !Array.isArray(groups) || !groups.some(group => group === keychainAccessGroup || group === `${team}.*`)) {
    throw new Error('Passkey requires a matching, unexpired Nuwax macOS Developer ID provisioning profile');
  }
}

function signedEntitlements(app) {
  const input = execFileSync('codesign', ['-d', '--entitlements', ':-', app], { stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input, encoding: 'utf8' }));
}

export function macPasskeySigningEnv(env = process.env) {
  return env.APPLE_MAC_PASSKEY_PROFILE ? {
    profile: Buffer.from(env.APPLE_MAC_PASSKEY_PROFILE, 'base64'),
    identity: env.APPLE_SIGNING_IDENTITY,
    keychain: env.CSC_KEYCHAIN,
  } : undefined;
}

/** Add the profile to the already signed main bundle before its first notarization. */
export function signMacPasskeyBundle(app, { profile, identity, keychain }, { allowSigning = true } = {}) {
  if (!identity || !profile.length) throw new Error('Missing Developer ID signing identity or Passkey profile');

  const contents = path.join(app, 'Contents');
  const info = fs.readFileSync(path.join(contents, 'Info.plist'));
  if (plistValue(info, 'CFBundleIdentifier') !== appId) {
    throw new Error('Passkey profile cannot be used with another app identifier');
  }
  const executable = path.join(contents, 'MacOS', plistValue(info, 'CFBundleExecutable'));
  const embedded = path.join(contents, 'embedded.provisionprofile');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nuwax-passkey-'));

  try {
    const profileFile = path.join(scratch, 'passkey.provisionprofile');
    fs.writeFileSync(profileFile, profile, { mode: 0o600 });
    const decoded = execFileSync('security', ['cms', '-D', '-i', profileFile]);
    const certPrefix = path.join(scratch, 'cert');
    execFileSync('codesign', ['-d', `--extract-certificates=${certPrefix}`, app], { stdio: ['ignore', 'ignore', 'pipe'] });
    const leaf = fs.readFileSync(`${certPrefix}0`);
    const certificateCount = Number(plistValue(decoded, 'DeveloperCertificates'));
    const certificateMatches = Array.from({ length: certificateCount }, (_, index) => (
      leaf.equals(Buffer.from(plistValue(decoded, `DeveloperCertificates.${index}`), 'base64'))
    )).some(Boolean);
    verifyPasskeyProfile({
      entitlements: JSON.parse(plistValue(decoded, 'Entitlements', 'json')),
      allDevices: plistValue(decoded, 'ProvisionsAllDevices') === 'true',
      expires: plistValue(decoded, 'ExpirationDate'),
      certificateMatches,
    });

    const current = signedEntitlements(app);
    const group = current[groupKey];
    const alreadyEnabled = current[appIdKey] === applicationId && current[teamKey] === team &&
      Array.isArray(group) && group.length === 1 && group[0] === keychainAccessGroup;
    const embeddedMatches = fs.existsSync(embedded) && fs.readFileSync(embedded).equals(profile);
    if (!alreadyEnabled || !embeddedMatches) {
      if (!allowSigning) throw new Error('Cannot change a Passkey profile after notarization was submitted');
      const entitlements = path.join(scratch, 'entitlements.plist');
      execFileSync('plutil', ['-convert', 'xml1', '-o', entitlements, '-'], {
        input: JSON.stringify({ ...current, [appIdKey]: applicationId, [teamKey]: team, [groupKey]: [keychainAccessGroup] }),
      });
      fs.copyFileSync(profileFile, embedded);
      execFileSync('codesign', [
        '--force', '--options', 'runtime', '--timestamp', '--sign', identity,
        ...(keychain ? ['--keychain', keychain] : []), '--entitlements', entitlements, app,
      ], { stdio: 'inherit', timeout: 120000 });
      execFileSync('codesign', ['-d', `--extract-certificates=${certPrefix}-final`, app], { stdio: ['ignore', 'ignore', 'pipe'] });
      if (!fs.readFileSync(`${certPrefix}-final0`).equals(leaf)) {
        throw new Error('Passkey signing changed the Developer ID certificate');
      }
    }

    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { timeout: 120000 });
    execFileSync(executable, ['-e', 'if (!process.versions.electron) process.exit(1)'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30000,
    });
    console.log('[mac-passkey] Developer ID profile and signed main executable verified');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
