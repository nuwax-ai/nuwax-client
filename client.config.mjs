/** Public product defaults. Credentials belong to the host environment. */
export default Object.freeze({
  product: Object.freeze({
    appId: 'com.nuwax-ai.nuwax',
    name: 'Nuwax',
    displayName: '女娲Nuwax',
    identifier: 'nuwax',
    feedBase: 'https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwax-electron',
    downloadUrl: 'https://nuwax.com',
    // Renderer development port and legacy constants; runtime services use automatic ports.
    portOffset: 1000,
  }),
  frontend: Object.freeze({
    mode: 'dist',
    port: 3000,
    buildNodeOptions: '--max-old-space-size=4096',
    devNodeOptions: '--max-old-space-size=8192',
  }),
  pack: Object.freeze({ outputDir: 'release', dir: false }),
  release: Object.freeze({
    repo: 'nuwax-ai/nuwax-client',
    signHost: 'win-sign',
    signCommand: `& "C:\\Program Files\\Git\\bin\\bash.exe" -lc "bash -s"`,
    sign7ZipPath: 'C:/tmp/nuwax-sign/tools/7zip-26.06/7z.exe',
    signGhPath: '/c/Program Files/GitHub CLI',
    s3Base: 'https://s3.nuwax.com:9443/nuwaclaw/nuwax-electron',
    ossBase: 'https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwax-electron',
  }),
});
