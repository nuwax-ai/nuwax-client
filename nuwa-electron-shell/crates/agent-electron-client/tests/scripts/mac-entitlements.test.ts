import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Developer ID 分发的 mac 包不内嵌 provisioning profile，而 keychain-access-groups、
 * application-groups、com.apple.developer.* 这类受限 entitlement 只有匹配到 profile
 * 才被系统接受，否则 AMFI 在 exec 时直接拒绝（"No matching profile found"）——主程序、
 * Helper、Squirrel ShipIt 全部起不来，App 打不开。签名与本地启动都看不出异常，
 * 只有装上真实签名包才暴露（v3.4.0-beta.6 的 keychain-access-groups 即此故障）。
 */
function isRestrictedEntitlement(key: string): boolean {
  return (
    key === 'keychain-access-groups' ||
    key.endsWith('application-groups') ||
    key.startsWith('com.apple.developer.')
  );
}

function entitlementKeys(plist: string): string[] {
  const withoutComments = plist.replace(/<!--[\s\S]*?-->/g, '');
  return [...withoutComments.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
}

/** electron-builder 的签名输入，加上 after-sign.js 重签主 App 与内置二进制时写死使用的两份。 */
function signingEntitlementFiles(): string[] {
  const { build } = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'),
  );
  return [
    build.mac.entitlements,
    build.mac.entitlementsInherit,
    'build/entitlements.mac.plist',
    'build/entitlements.child.plist',
  ].filter(
    (file, index, all): file is string =>
      Boolean(file) && all.indexOf(file) === index,
  );
}

describe('macOS signing entitlements', () => {
  it.each(signingEntitlementFiles())(
    '%s carries no entitlement that requires a provisioning profile',
    (file) => {
      const plist = fs.readFileSync(path.join(projectRoot, file), 'utf8');

      expect(entitlementKeys(plist).filter(isRestrictedEntitlement)).toEqual([]);
    },
  );

  it('flags restricted entitlements but leaves hardened runtime keys alone', () => {
    const plist = `
      <key>com.apple.security.cs.allow-jit</key><true/>
      <key>com.apple.security.device.camera</key><true/>
      <!-- <key>keychain-access-groups</key>：注释里提到不算 -->
      <key>keychain-access-groups</key><array/>
      <key>com.apple.security.application-groups</key><array/>
      <key>com.apple.developer.webcredentials.public-key-credential</key><true/>
    `;

    expect(entitlementKeys(plist).filter(isRestrictedEntitlement)).toEqual([
      'keychain-access-groups',
      'com.apple.security.application-groups',
      'com.apple.developer.webcredentials.public-key-credential',
    ]);
  });
});
