/**
 * @type {import('electron-builder').Configuration}
 */

// default to pure mode
const packageMode = process.env.PACKAGE_MODE || 'pure'
const runtimeAssetsDir = 'packages/runtime-assets'
const buildResourcesDir = `${runtimeAssetsDir}/build`
const appResourcesDir = `${runtimeAssetsDir}/resources`
const nativeBinDir = `${appResourcesDir}/bin`
const comfySourceDir = 'vendor/comfyui'
const packagedComfyDir = 'ComfyUI_windows_portable'
const releaseTimestamp = process.env.MAGICPOT_RELEASE_TIMESTAMP
const releaseArtifactSuffix = releaseTimestamp ? `-${releaseTimestamp}` : ''
const releaseArtifactName = `\${productName}-\${version}${releaseArtifactSuffix}`

const embeddedComfyUIStageFiles = {
  from: '.staging/embedded/ComfyUI',
  to: `${packagedComfyDir}/ComfyUI`
}

const embeddedPythonStageFiles = {
  from: '.staging/embedded/python_embeded',
  to: `${packagedComfyDir}/python_embeded`,
  filter: ['**/*', '!**/__pycache__/*', '!**/*.pyc']
}

// KohakuTerrarium ships only in the embedded build: its source tree runs from PYTHONPATH and its
// Python runtime is fully separate from the ComfyUI one. pure builds carry no KT program or
// runtime, only the license text that ships with the shared resources.
const embeddedKtStageFiles = {
  from: '.staging/embedded/kohakuterrarium',
  to: 'kohakuterrarium',
  filter: ['**/*', '!**/__pycache__/*', '!**/*.pyc']
}

const embeddedKtPythonStageFiles = {
  from: '.staging/embedded/kt_python',
  to: 'kt_python',
  filter: ['**/*', '!**/__pycache__/*', '!**/*.pyc']
}

const embeddedKtLicenseInventoryFiles = {
  from: '.staging/embedded/THIRD_PARTY_KT',
  to: 'packages/runtime-assets/resources/licenses/THIRD_PARTY_KT'
}

const comfySourceFile = (relativePath) => ({
  from: `${comfySourceDir}/${relativePath}`,
  to: `${packagedComfyDir}/${relativePath}`
})

const modeMap = {
  embedded: {
    appId: 'com.magicpot.app',
    productName: 'magicpot',
    executableName: 'magicpot',
    distDir: 'dist/embedded',
    winExtraFiles: [
      embeddedComfyUIStageFiles,
      embeddedPythonStageFiles,
      embeddedKtStageFiles,
      embeddedKtPythonStageFiles,
      embeddedKtLicenseInventoryFiles,
      comfySourceFile('README_VERY_IMPORTANT.txt'),
      comfySourceFile('run_cpu.bat'),
      comfySourceFile('run_nvidia_gpu.bat'),
      comfySourceFile('run_nvidia_gpu_fast_fp16_accumulation.bat'),
      comfySourceFile('advanced'),
      comfySourceFile('update')
    ],
    // The embedded delivery is the standalone .7z runtime package; the
    // app-body installer is produced by the pure build. Building an NSIS
    // installer here would duplicate the multi-GB embedded runtime and is
    // not consumed by any release contract.
    winTarget: ['dir', '7z'],
    nsis: {
      oneClick: false, // 允许选择安装目录 (对于大包建议 false)
      allowToChangeInstallationDirectory: true,
      perMachine: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      unicode: true,
      artifactName: `${releaseArtifactName}-setup.\${ext}`,
      shortcutName: '${productName}',
      uninstallDisplayName: '${productName}',
      include: `${buildResourcesDir}/magicpot-uninstall-cleanup.nsh`
    },
    afterPack: `${buildResourcesDir}/afterPack.js`,
    macExtraFiles: [
      embeddedComfyUIStageFiles,
      comfySourceFile('python_embedded_macos'),
      `!${comfySourceDir}/python_embedded_macos/**/__pycache__/*`
    ],
    linuxExtraFiles: [embeddedComfyUIStageFiles]
  },
  pure: {
    appId: 'com.magicpot.app',
    productName: 'magicpot',
    executableName: 'magicpot',
    distDir: 'dist/pure',
    winExtraFiles: [],
    winTarget: ['dir', '7z', 'nsis'],
    macExtraFiles: [],
    linuxExtraFiles: [],
    nsis: {
      oneClick: false, // 允许选择安装目录
      allowToChangeInstallationDirectory: true,
      perMachine: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      // allowToChangeInstallationDirectory: true, // oneClick 模式不支持
      unicode: true,
      artifactName: `${releaseArtifactName}-setup.\${ext}`,
      shortcutName: '${productName}',
      uninstallDisplayName: '${productName}',
      include: `${buildResourcesDir}/pure-installer.nsh` // pure installer options plus uninstall cleanup
    }
  }
}

function isBuildMode(mode) {
  return Object.keys(modeMap).includes(mode)
}

if (!isBuildMode(packageMode)) {
  throw new Error('BUILD_MODE is not set or invalid')
}

const modeConfig = modeMap[packageMode]

const bundledContentExtraFiles = [
  { from: 'packages/qapps', to: 'qApps' },
  { from: 'packages/skills', to: 'customSkills' },
  { from: 'packages/target-schemes', to: 'targetSchemes' },
  { from: appResourcesDir, to: appResourcesDir },
  { from: nativeBinDir, to: 'bin', filter: ['**/*'] }
]

const config = {
  appId: modeConfig.appId,
  productName: modeConfig.productName,
  directories: {
    buildResources: buildResourcesDir,
    output: modeConfig.distDir
  },
  files: [
    'out',
    // Retired SQLite preview worker: a stale build of it may still sit in
    // out/ on a machine that built before its removal; never package it.
    '!out/sqlite-preview-worker/**',
    '!out/bundle-analysis/**',
    // Native sharp is available on each supported Electron target; never ship WASM fallbacks.
    '!**/node_modules/@img/sharp-wasm32/**',
    '!**/node_modules/@img/sharp-webcontainers-wasm32/**',
    '!**/node_modules/@img/sharp-freebsd-wasm32/**',
    // The document worker extracts text with denied canvas factories, never rasterises pages.
    '!**/node_modules/@napi-rs/canvas/**',
    '!**/node_modules/@napi-rs/canvas-*/**',
    'README.md',
    'LICENSE',
    '!**/*.map',
    '!**/demo/**',
    '!**/demos/**',
    '!**/example/**',
    '!**/examples/**',
    '!**/test/**',
    '!**/tests/**'
  ],
  extraFiles: bundledContentExtraFiles,
  asar: true,
  asarUnpack: [
    'out/cpu-worker/cpuWorker.js',
    '**/node_modules/@img/**/*',
    '**/node_modules/sharp/**/*',
    '**/*.safetensors',
    '**/*.ckpt',
    '**/*.pt',
    '**/*.pth',
    '**/models/**/*'
  ],
  win: {
    icon: `${buildResourcesDir}/icon.png`,
    artifactName: `${releaseArtifactName}-win.\${ext}`,
    defaultArch: 'x64',
    executableName: modeConfig.executableName,
    extraFiles: modeConfig.winExtraFiles,
    target: modeConfig.winTarget,
    signtoolOptions: {
      sign: null
    }
  },
  nsis: modeConfig.nsis,
  mac: {
    icon: `${buildResourcesDir}/icon.png`,
    entitlementsInherit: `${buildResourcesDir}/entitlements.mac.plist`,
    defaultArch: 'arm64',
    extendInfo: [
      {
        NSDocumentsFolderUsageDescription:
          "Application requests access to the user's Documents folder."
      },
      {
        NSDownloadsFolderUsageDescription:
          "Application requests access to the user's Downloads folder."
      }
    ],

    notarize: false,
    extraFiles: modeConfig.macExtraFiles
  },
  linux: {
    extraFiles: modeConfig.linuxExtraFiles
  },
  dmg: {
    artifactName: '${productName}-${version}.${ext}'
  },
  npmRebuild: false,
  electronDownload: {
    mirror: 'https://npmmirror.com/mirrors/electron/'
  },
  afterPack: modeConfig.afterPack || `${buildResourcesDir}/afterPack.js`
}

module.exports = config
