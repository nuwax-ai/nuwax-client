/**
 * 特性内副本：R1 不允许特性 import `main/services/*`，而 R2 也不允许服务 import
 * 特性内部，因此这个纯函数在两处各留一份。
 *
 * **必须与 `main/services/utils/zipEntryMode.ts` 保持一致**（`zipEntryMode.test.ts`
 * 是那边的用例；本文件的 `zipEntryMode.test.ts` 是防漂移的对照用例）。
 */
export function zipEntryMode(mode: number, isDirectory: boolean): number {
  const permissions = mode & 0o777;
  return isDirectory ? permissions | 0o700 : permissions | 0o400;
}
