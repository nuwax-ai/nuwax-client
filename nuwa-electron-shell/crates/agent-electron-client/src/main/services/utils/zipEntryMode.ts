/**
 * 写入 ZIP 条目的权限位：只取 rwx 三类权限（低 9 位），丢弃文件类型位与
 * suid/sgid/sticky —— 解包方不该因为源机上的 setuid 位而拿到提权文件。
 *
 * Windows 上 `stat().mode` 对文件和目录恒为 0o666：目录同样没有 x 位。
 * 原样写入 ZIP 后，macOS/Linux 解包出来的目录就缺少可进入位，Finder 双击报
 * “不能打开，因为您没有权限查看其内容”，`cd` 也失败——而包本身是合法的，
 * 只是跨平台的权限语义被 Windows 抹平了。
 *
 * 所以目录一律补上所有者 rwx（源权限更宽时保留），文件至少补所有者可读，
 * 保证解包方一定能进入目录、读取内容。
 */
export function zipEntryMode(mode: number, isDirectory: boolean): number {
  const permissions = mode & 0o777;
  return isDirectory ? permissions | 0o700 : permissions | 0o400;
}
