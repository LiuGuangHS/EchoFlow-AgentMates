#!/usr/bin/env bun

import { resolve } from 'node:path'
import { rootBunTestFilter, TEST_FILE_PATTERN } from '../pr/bun-test-filter'
import { contractSuites, runReportedTests, type RequiredTests } from '../pr/contract-tests'

type Check = {
  title: string
  command: string[]
  cwd?: string
  required?: RequiredTests
  nativeStorage?: boolean
}

const storageLeases: RequiredTests = {
  'src/migrations/settingsStartup.test.ts': [
    'version 10 upgrades once while project approvals follow A → B → A',
    'v0.7.7 version 11 leftovers migrate without replaying unrelated upgrades',
    'future version 12 blocks global, project and changelog migration writes',
    'both user write failures preserve the source and environment, then retry on restart',
    'a failed project write retries after a partially successful unversioned migration',
    'an occupied config lock defers the bridge update and leaves all source bytes intact',
    'a concurrent upgrade to 12 stops cleanup and subsequent settings writes',
  ],
  'src/utils/settings/__tests__/updateSettingsRawFallback.test.ts': [
    ...[
      'applies the effort patch to the latest server publication after a cached read',
      'declines the update while the server owns the settings lease',
      'preserves pending provider recovery bytes even without a live writer',
      'leaves damaged UTF-8 and non-object settings intact',
      'retains precise numeric extensions without restoring explicitly edited settings',
      'refuses duplicate settings keys even when one key uses a Unicode escape',
      'keeps precise extension rows separate when an unknown array repeats its display ID',
      'preserves legacy encoded settings, file mode and relative symlinks',
      ...['file', 'lease'].map(kind => `aborts when another writer replaces the ${kind} during staging`),
    ].map(name => 'CLI settings writeback > ' + name),
    'updateSettingsForSource raw fallback > never poisons parses of byte-identical settings content (GH #1126 family)',
  ],
  'src/utils/echoFlowConfigRoot.binding.test.ts': [
    ...['current', 'legacy'].map(kind => `app.json rejects damaged ${kind} extensions at the bound runtime root`),
    'app.json accepts a BOM on old and current markers and rejects unsupported versions',
    'app.json preserves precise extensions and rejects hidden future versions before rebinding',
    ...['source', 'target', 'BOM'].map(kind => `app.json protects a concurrent change resembling the ${kind}`),
    ...['BOM', 'damage'].map(kind => `app.json checks UTF-8 during Windows Local and Roaming discovery (${kind})`),
  ],
  'src/utils/lockfile.test.ts': [
    'a filesystem completion delayed beyond stale takeover cannot adopt the new directory',
    'the first writer cannot adopt a directory reclaimed while its native mkdir callback waits',
    'a delayed mkdir acknowledgement cannot renew, claim or release a successor JSON lease',
    ...['renewed', 'replaced'].map(change => `stale cleanup rechecks a ${change} directory before taking over`),
    'a failed initial timestamp probe only removes the directory it created',
    'a replacement between the first timestamp probe and claim invalidates the original lock',
    'the first renewal detects a successor even with the same timestamp',
    ...[false, true].map(replaced => `exit before claim removes only the acquired directory (replaced=${replaced})`),
  ],
}
// The in-process suite exercises Linux XDG ownership and skips every case on other hosts.
if (process.platform === 'linux') {
  storageLeases['src/services/storageStartup.inProcess.test.ts'] = [
    'in-process headless storage startup > retries provider recovery after an invalid receipt without requiring an unrelated user lease',
  ]
}

export const checks: Check[] = [
  {
    title: 'Storage lease ownership and startup recovery',
    command: ['bun', 'test', '--isolate', ...Object.keys(storageLeases).map(rootBunTestFilter)],
    required: storageLeases,
  },
  {
    title: 'Single-root transactions, startup ownership and consumer boundaries',
    required: {
      'src/services/storageMigration.test.ts': [
        'precise storage metadata survives both sides of a cold merge and legacy task conversion',
        ...['collision', 'future schema', 'fractional schema'].map(kind => `precise storage metadata refuses a hidden ${kind} in a cold merge`),
      ].map(name => 'single-root storage transaction > ' + name),
      'src/services/storageMigration.lock.test.ts': [
        ...['lock', 'writer'].flatMap(kind => [
          ...['empty', 'truncated', 'same bytes', 'other owner'].map(fault =>
            `${kind} creation preserves interrupted or replaced receipts: ${fault}`),
          `${kind} needs unambiguous identity and a confirmed process exit`,
          `${kind} cannot transfer a stopped PID check to a replacement receipt`,
        ]),
        'writer admission rechecks its own registration after final root verification',
      ],
      'src/services/storageMigration.handoff.test.ts': [
        'a target lock replaced during admission cannot start a transfer',
        ...['empty lock', 'truncated lock', 'truncated writer'].map(kind =>
          `an interrupted source receipt keeps the pending originals through recovery: ${kind}`),
        ...['lock takeover', 'reopened file'].map(fault => `validation must retain the pending handoff after ${fault}`),
      ],
    },
    command: ['bun', '--no-env-file', 'test', './src/services/storageMigration.test.ts', './src/services/storageMigration.configAdoption.test.ts', './src/services/storageMigration.sqliteCohorts.test.ts', './src/services/storageMigration.inPlace.test.ts', './src/services/storageMigration.legacyNamespaces.test.ts', './src/services/storageMigration.selective.test.ts', './src/services/storageMigration.externalSources.test.ts', './src/services/storageMigration.handoff.test.ts', './src/services/storageMigration.lock.test.ts', './src/services/storageStartup.migration.test.ts', './src/services/storageStartup.overrides.test.ts', './src/services/storageStartup.externalSources.test.ts', './src/utils/fsOperations.storage.test.ts', './src/server/__tests__/storage-library-startup.test.ts', './src/server/migrationInventory.test.ts', './src/server/migrationInventoryWindows.test.ts', './src/utils/echoFlowConfigRoot.test.ts', './src/utils/storageRootConvergence.test.ts', './src/utils/managedStoragePath.test.ts', './src/services/storageStartup.test.ts', './src/server/services/storageConsumers.test.ts', './adapters/common/storageConsumers.test.ts', './scripts/quality-gate/sandbox.test.ts'],
  },
  {
    title: 'Published desktop storage upgrades and session recovery',
    // These fixtures fsync SQLite snapshots and transaction journals across restarts.
    // Match the root server test budget while preserving explicit per-test timeouts.
    command: ['bun', '--no-env-file', 'test', '--timeout=20000', './src/services/storageMigration.published.test.ts'],
  },
  {
    title: 'Exact IM config and complete WhatsApp sign-in adoption',
    command: ['bun', '--no-env-file', 'test', './src/services/storageAdoption.test.ts', './adapters/whatsapp/storageAdoption.test.ts', './src/services/storageMigration.whatsapp.test.ts', './adapters/common/__tests__/session-store.test.ts'],
  },
  {
    title: 'Session deletion, IM mappings and concurrent clear and rewind recovery',
    command: [
      'bun', 'test', './src/server/__tests__/sessions.test.ts',
      '--test-name-pattern', [
        'committed deletions across IM accounts', 'matching IM adapter session mappings', 'batch-delete',
        'blocks a stale clear', 'lifetime when another service deletes the session',
        'between clear admission and the archive lock', 'rejects a clear when delayed metadata reads',
        'rejects a staged rewind', 'rewind keeps a committed trim', 'when the transcript changes during file restore',
      ].join('|'),
    ],
    required: {
      'src/server/__tests__/sessions.test.ts': [
        ...[false, true].map(batch =>
          `Sessions API > finishes committed deletions across IM accounts when a runtime fails to retire, batch=${batch}`),
        ...[0, 365].map(days => `SessionService > blocks a stale clear after explicit deletion, retention=${days}`),
        ...['created', 'resumed'].map(origin =>
          `SessionService > invalidates a stale ${origin} lifetime when another service deletes the session`),
        'SessionService > does not rebuild a transcript removed between clear admission and the archive lock',
        'SessionService > rejects a clear when delayed metadata reads race a transcript replacement',
        ...['delete', 'clear', 'append'].map(change => `SessionService > rejects a staged rewind after a concurrent ${change}`),
        'Sessions API > rewind keeps a committed trim and its file restore together after lock cleanup fails',
        ...['both', 'code'].map(mode => `Sessions API > rewind rolls back ${mode} when the transcript changes during file restore`),
      ],
    },
  },
  {
    title: 'Private product scratch containment and cleanup',
    command: ['bun', '--no-env-file', 'test', './src/bridge/sessionRunner.storage.test.ts', './src/commands/copy/copy.storage.test.ts', './src/screens/REPL.storage.test.ts', './src/utils/computerUse/replRuntime.storage.test.ts', './src/utils/computerUse/cuHelperInstall.storage.test.ts', './src/utils/privateStorageTempDirectory.test.ts', './src/utils/tempfile.storage.test.ts', './src/utils/ide.storage.test.ts', './src/utils/__tests__/cachePaths.test.ts', './src/utils/plugins/zipCache.storage.test.ts', './src/utils/screenshotClipboard.storage.test.ts', './src/server/__tests__/market-install.test.ts', './src/server/services/macAppIcon.storage.test.ts', './src/server/services/openTargetService.storage.test.ts', './src/server/services/sessionHistoryScratch.test.ts', './src/server/services/reviewService.test.ts'],
  },
  {
    title: 'Shell scratch permissions, provider paths and clipboard cleanup',
    command: ['bun', '--no-env-file', 'test', './src/utils/shellStorage.test.ts', './src/utils/imagePaste.storage.test.ts', './src/utils/shell/bashProvider.test.ts', './src/utils/shell/powershellProvider.test.ts', './src/utils/permissions/filesystem.test.ts', './src/utils/task/diskOutput.test.ts', './src/server/__tests__/background-task-output-route.test.ts'],
  },
  {
    title: 'Auto-memory keeps the selected physical root and existing prompt contract',
    command: ['bun', '--no-env-file', 'test', './src/memdir/paths.storage.test.ts', './src/memdir/memdir.test.ts', './src/services/autoDream/consolidationLock.test.ts'],
  },
  {
    title: 'Team archives import through the storage transaction without resurrection',
    command: ['bun', '--no-env-file', 'test', './src/server/__tests__/teams.test.ts', '--test-name-pattern', 'imports legacy archives through the transaction'],
  },
  {
    title: 'Cold desktop storage admission and merged sidecar ownership',
    // The startup and recovery fixtures both fsync complete desktop profiles.
    // Run one file at a time to keep disk contention outside the per-test budget.
    command: [
      'bun', 'run', 'test', '--', '--run', '--maxWorkers=1', '--no-file-parallelism',
      'electron/services/desktopStorageStartup.test.ts',
      'electron/services/desktopStorageColdRecovery.test.ts',
      'electron/services/desktopStorageMove.test.ts',
      'electron/services/desktopStorageAdoption.test.ts',
      'electron/services/desktopStorageProvenance.test.ts',
      'electron/services/appMode.test.ts',
      'electron/services/appModeLifecycle.test.ts',
      'electron/storageBootstrap.test.ts',
      'electron/services/desktopStorageValidation.test.ts',
      'electron/main.security.test.ts',
      'sidecars/storageStartup.test.ts',
    ],
    cwd: 'desktop',
  },
  {
    title: 'Restricted native Electron profile validation',
    command: ['bun', 'run', 'test', '--run', 'electron/storageValidation.test.ts'],
    cwd: 'desktop',
    nativeStorage: true,
  },
  {
    title: 'Legacy desktop transaction journal recovery',
    command: ['bun', 'run', 'test', '--', '--run', 'electron/services/dataMigrationLegacyRecovery.test.ts'],
    cwd: 'desktop',
  },
  {
    title: 'Installer storage bridge uses the shared durable transaction before uninstall',
    command: [
      'bun', '--no-env-file', 'test',
      './desktop/sidecars/installerStorageRecovery.test.ts',
      './scripts/pr/windows-installer-process-check.test.ts',
      './scripts/pr/windows-installer-recovery.test.ts',
      './src/services/storageMigration.windowsSplit.test.ts',
      './src/services/storageMigrationValidation.test.ts',
      './src/shared/brandCompatibility.test.ts',
    ],
  },
  {
    title: 'Project auxiliary directories and legacy session snapshots',
    command: ['bun', 'test', './src/server/services/sessionService.additionalDirectories.test.ts'],
  },
  {
    title: 'Native preferences, window state and the last idle power action',
    command: [
      'bun', 'run', 'test', '--', '--run',
      'electron/services/idlePowerPersistence.test.ts',
      'electron/services/localePreference.test.ts',
      'electron/services/nativeAppearance.test.ts',
      'electron/services/terminal.test.ts',
      'electron/services/windows.test.ts',
    ],
    cwd: 'desktop',
  },
  {
    title: 'Session archive metadata migration and transcript-preserving restart recovery',
    required: {
      'src/utils/sessionArchiveStore.test.ts': [
        'preserves precise metadata through import and an explicit restore',
        ...['marker', 'state'].map(kind => `rejects hidden future decisions in the ${kind} before cleanup`),
        ...['state', 'marker', 'lease'].map(kind => `stops publication after a ${kind} replacement during staging`),
        'verifies the imported state again before claiming migration completed',
      ].map(name => 'legacy archive migration publication and recovery > archive protection ' + name),
      'src/utils/cleanup.sessionArchive.test.ts': [
        ['file-history', 'refreshed'], ['session-env', 'refreshed'],
        ['file-history', 'replaced'], ['session-env', 'replaced'], ['transcript', 'replaced'],
        ['transcript', 'future marker'], ['file-history', 'missing marker'], ['session-env', 'future marker'],
      ].map(([kind, change]) => `archived session retention > retention rechecks the ${kind} candidate under lock when ${change}`),
    },
    command: ['bun', 'test', './src/server/__tests__/session-archive.test.ts', './src/utils/cleanup.sessionArchive.test.ts', './src/utils/sessionArchiveStore.test.ts', './src/server/services/sessionService.runtimeSelection.test.ts', './src/server/services/sessionService.archivePagination.test.ts', './src/server/services/localIndex/sessionIndex.archivePagination.test.ts', './src/server/services/localIndex/transcriptReducer.test.ts', './src/server/services/localIndex/sessionProjector.test.ts', './src/server/services/sessionMetadataReader.test.ts'],
  },
  {
    title: 'Session inbox consumption and retention across cleanup and restart',
    command: ['bun', 'test', '--isolate', './src/utils/__tests__/sessionStorageRetention.test.ts', './src/utils/sessionMessageInbox.test.ts'],
    required: {
      'src/utils/__tests__/sessionStorageRetention.test.ts': [
        ...['deleted', 'replaced'].map(change => `session retention transitions > refuses a delivery receipt when its transcript was ${change}`),
        'session retention transitions > keeps receipts out of the user chain and does not restore them after cleanup',
      ],
      'src/utils/sessionMessageInbox.test.ts': ['transcript index deduplicates messages outside the resumed context window'],
    },
  },
  {
    title: 'Issue router shared SQLite schema migration and consistent backup recovery',
    command: ['bun', '--no-env-file', 'test', './scripts/issue-router/persistence.test.ts'],
  },
  {
    title: 'Desktop scheduled tasks preserve legacy definitions and replay scheduled provenance',
    command: ['bun', 'test', './src/server/services/scheduledTaskRuntime.test.ts', './src/server/services/sessionService.scheduledTask.test.ts', './src/server/services/scheduledTaskFileLock.test.ts'],
    required: {
      'src/server/services/scheduledTaskFileLock.test.ts': [
        'precise task extensions survive migration and a later edit',
        'precise task extensions reject a duplicate schema before migration or edit',
        'startup migration rejects an edit made after the original read',
        ...['backup', 'staging'].map(stage => `startup migration keeps the original backup and a replacement during ${stage}`),
        'a failed backup also fences a direct legacy edit until the next successful attempt',
        'a first create cannot replace a file that appeared during staging',
        ...['edit', 'delete', 'admit', 'release'].map(action => `${action} refuses a changed file after staging`),
        'a lease replaced before the first renewal blocks admission and survives cleanup',
        'an unrelated edit during one-shot completion leaves its receipt recoverable without redelivery',
        ...['ENOENT', 'EPERM', 'EBUSY'].map(code => `${code} rename retry rechecks a newer version before publication`),
      ].map(name => 'scheduled task snapshots with a writer that ignores the lease > ' + name),
      'src/server/services/scheduledTaskRuntime.test.ts': [
        'scheduled task persistence > upgrades a PowerShell task document and preserves its byte-exact backup',
        'session execution > recovers an uncertain interrupted receipt as failure without replaying it',
      ],
    },
  },
  {
    title: 'Desktop WebSearch settings migrate old fixtures for the DeepSeek backend',
    command: ['bun', 'run', 'test', '--', '--run', 'src/stores/settingsStoreWebSearch.test.ts'],
    cwd: 'desktop',
  },
  {
    title: 'WebSearch legacy settings remain compatible with the DeepSeek backend',
    command: ['bun', 'test', './src/tools/WebSearchTool/deepseekSearch.test.ts'],
  },
  {
    title: 'Data directory relocation metadata and legacy attachment aliases',
    command: ['bun', 'test', './src/utils/storageMigrationMetadata.test.ts', './src/utils/storageRelocations.test.ts', './src/server/__tests__/storage-attachment-migration.test.ts', './src/server/__tests__/storage-public-access-restart.test.ts', './src/server/__tests__/conversation-attachments.test.ts'],
    required: {
      'src/utils/storageMigrationMetadata.test.ts': [
        'copied storage metadata migration > whole-root migration preserves BOM and genuine replacement characters in legacy connector and plugin paths',
        'copied storage metadata migration > relocation records retain precise extensions when another root is added',
        'copied storage metadata migration > relocation records reject a shadowed version before any path rewrite',
      ],
      'src/utils/storageRelocations.test.ts': [
        'managed attachment relocation > relocation readers accept a PowerShell marker and refuse ambiguous or damaged paths',
      ],
    },
  },
  {
    title: 'Desktop data migration journal recovery and credential namespace copy',
    command: ['bun', 'run', 'test', '--', '--run', 'electron/services/dataMigration.test.ts', 'electron/services/migrationCredentials.test.ts'],
    cwd: 'desktop',
  },
  {
    title: 'Agent Teams plan sidecar compatibility and approval recovery',
    command: ['bun', 'test', './src/utils/swarm/teamPlanStore.test.ts', './src/server/services/teamPlanService.test.ts'],
  },
  {
    title: 'Agent Teams legacy mailbox migration to unread inbox plus history',
    command: ['bun', 'test', './src/utils/teammateMailbox.test.ts', '--test-name-pattern', 'legacy inbox files'],
  },
  {
    title: 'Agent Teams legacy instructions and unread mail recovery',
    command: ['bun', 'test', './src/server/services/teamPlanRuntime.supervisor.test.ts', '--test-name-pattern', 'written before deferred instructions|detached workers keep unread mail'],
    required: {
      'src/server/services/teamPlanRuntime.supervisor.test.ts': [
        'members written before deferred instructions rehydrate as already instructed',
        'detached workers keep unread mail until a live SDK write, then deliver exactly once',
      ],
    },
  },
  {
    title: 'Agent Teams teammate resume from agent metadata written before the teammate fields',
    command: ['bun', 'test', './src/utils/swarm/inProcessRunner.resume.test.ts', '--test-name-pattern', 'metadata written before'],
  },
  {
    title: 'SubAgent runs from agent metadata written before launch effort was recorded report no effort',
    command: ['bun', 'test', './src/server/services/subagentRunService.test.ts', '--test-name-pattern', 'metadata written before effort was recorded'],
  },
  {
    title: 'Session collaboration state migration and recovery',
    command: [
      'bun', 'test', './src/server/services/sessionCollaborationService.test.ts',
      './src/server/services/sessionCollaborationService.delegation.test.ts',
      '--test-name-pattern', 'migrat|recover|restart pauses unknown admissions|unknown delivery stays accepted',
    ],
    required: {
      'src/server/services/sessionCollaborationService.test.ts': [
        'session collaboration > restart pauses unknown admissions instead of launching them again',
        'session collaboration > unknown delivery stays accepted and a duplicate message id never retries it',
      ],
    },
  },
  {
    title: 'Connector installation state migrations',
    command: ['bun', 'test', './src/server/services/connectorsPersistence.test.ts'],
    required: {
      'src/server/services/connectorsPersistence.test.ts': [
        'connector persistence upgrades > connector ownership is rechecked after staging even if a writer does not use the lock',
      ],
    },
  },
  {
    title: 'Plugin registry upgrades, cache retention and connector policy restart',
    command: [
      'bun', 'test', '--isolate',
      './src/utils/plugins/installedPluginsManager.test.ts',
      './src/utils/plugins/marketplaceManager.test.ts',
      './src/services/connectors/businessApi.test.ts',
      './src/server/services/connectorService.custom.test.ts',
      '--test-name-pattern', 'startup registry consolidation|marketplace cache deletion safety|declared marketplace sources|connector permissions honor a BOM|persists tool policy across restart',
    ],
    required: {
      'src/utils/plugins/installedPluginsManager.test.ts': [
        'promotes a BOM legacy V2 and keeps its only installed version through startup cleanup',
        ...['bad bytes', 'newer version', 'hidden newer version', 'incomplete'].map(kind =>
          `blocks writes and garbage collection when the only legacy registry has ${kind}`),
        'keeps V1 and its only install if publication fails, then retries on a new startup',
        'leaves diverging nonempty V1 and legacy V2 registries intact for reconciliation',
        'prunes an expired version without removing files or installed descendants in its parent',
        'preserves flat V1 contents and unknown metadata through conversion and cleanup (nested: %s)',
      ].map(name => ({
        name: 'deletePluginCache > startup registry consolidation > ' + name,
        count: name.endsWith('(nested: %s)') ? 2 : 1,
      })),
      'src/utils/plugins/marketplaceManager.test.ts': [
        'marketplace cache deletion safety > reads a BOM registry at both cache-only entry points and when loading settings',
        'marketplace cache deletion safety > toggling marketplace updates preserves source, entry and other marketplace extensions',
        'marketplace cache deletion safety > a stale refresh cannot overwrite a newer marketplace choice',
        'declared marketplace sources > an incomplete winning declaration cannot schedule a fetch from a lower priority source',
        ...[
          ...['add', 'toggle', 'remove'].map(action => `marketplace intent preserves concurrent choices during ${action}`),
          'marketplace intent replaces the old URL and its private headers together',
          'marketplace intent reports rejected saves and retries a partially applied toggle',
          'marketplace intent toggles the original relative project declaration in place',
          ...['plain', 'BOM'].map(encoding => `standalone marketplace registration survives cache-only reload with ${encoding}`),
          'standalone marketplace repair returns the location that survives a restart',
          'standalone marketplace registration refuses damaged bytes without overwriting the registry',
          ...['settings', 'installations'].map(kind => `marketplace removal can retry after rejected ${kind}`),
          ...['local', 'shared', 'nested', 'unrelated'].map(kind => `marketplace removal retains ${kind} catalog data`),
          'marketplace removal cleans only the registered unshared remote cache',
          'marketplace removal restores the catalog when the installation write loses its lease',
          'inline marketplace publication keeps the previous cache until its registration commits',
          'inline marketplace publication releases private staging after invalid input',
          'inline marketplace publication releases the first catalog when the registry is busy',
        ].map(name => 'marketplace cache deletion safety > ' + name),
      ],
      'src/services/connectors/businessApi.test.ts': [
        'connector permissions honor a BOM and reject damaged or unrecognized tool state',
      ],
      'src/server/services/connectorService.custom.test.ts': [
        'registers a JSON endpoint, persists tool policy across restart and removes its grant',
      ],
    },
  },
  {
    title: 'Connector ownership, concurrent plugin choices and recoverable skill replacements',
    command: [
      'bun', 'test', '--isolate',
      './src/server/services/connectorService.test.ts',
      './src/server/services/remoteHostSkillSync.test.ts',
      './src/server/__tests__/remote-host-runtime.test.ts',
      './src/services/connectors/pluginBridge.compatibility.test.ts',
      './src/services/plugins/pluginOperations.test.ts',
      './src/utils/plugins/pluginInstallationHelpers.test.ts',
      './src/utils/plugins/pluginInstallationHelpers.compatibility.test.ts',
      '--test-name-pattern', [
        'connector ownership', 'replacement', 'preserves concurrent', 'startup sync', 'cache-only startup',
        'plugin update', 'selected install', 'cache publication', 'installs relative sources',
        'a missing marketplace entry', 'invalid settings preserve the file',
      ].join('|'),
    ],
    required: {
      'src/server/services/connectorService.test.ts': [
        'connector ownership > losing the operation lock while staging an update prevents its rename',
      ],
      'src/server/services/remoteHostSkillSync.test.ts': [
        'a replacement missing both the displaced skill and target keeps its recovery evidence',
      ],
      'src/server/__tests__/remote-host-runtime.test.ts': [
        'host startup restores an interrupted replacement before the first skill read and stops with its listener',
      ],
      'src/services/connectors/pluginBridge.compatibility.test.ts': [
        ...['install', 'enable', 'revoke', 'remove'].map(action => `${action} preserves concurrent plugin choices and defaults`),
        ...['future', 'invalid'].map(kind => `startup sync refuses an existing ${kind} registry without changing records or cache`),
        'startup sync preserves registry extensions when adding a known enabled plugin',
        'startup sync keeps existing scope owners when a second plugin is missing',
        ...['flat', 'versioned', 'local'].map(kind => `startup sync records the actual ${kind} installation and reloads its skills`),
        ...['empty', 'marker', 'other marketplace'].map(kind => `startup sync skips a cache containing only ${kind}`),
        'connector replacement at the same release version updates the executable seen by both loaders',
        'connector replacement retains the BOM catalog extension across install and removal',
        ...['invalid bytes', 'duplicate key'].map(kind => `connector replacement refuses ${kind} without changing any originals`),
        ...['startup', 'refresh'].map(mode => `ZIP replacement isolates the previous extraction on ${mode}`),
        'ZIP replacement keeps an unreadable archive on explicit refresh for recovery',
        'cache-only startup ignores a foreign project installation (user installed: %s)',
      ].map(name => ({
        name: 'released connector bridge compatibility > ' + name,
        count: name.startsWith('cache-only startup') ? 2 : 1,
      })),
      'src/services/plugins/pluginOperations.test.ts': [
        'uninstall preserves concurrent plugin choices while loading the disabled connector',
        'user toggle of office-feishu@echoflow-connectors preserves concurrent plugin choices',
        'project toggle of office-feishu@echoflow-connectors preserves concurrent plugin choices',
        'user toggle of fixture@builtin preserves concurrent plugin choices',
        ...['removed', 'replaced'].map(kind => `plugin update rejects a ${kind} installation after staging`),
        'plugin update repairs a missing versioned cache before claiming success',
        ...['empty', 'marker'].map(kind => `plugin update retains commit metadata after repairing an incomplete cache (${kind})`),
      ].map(name => 'shared plugin operations > ' + name),
      'src/utils/plugins/pluginInstallationHelpers.test.ts': [
        ...['file', 'directory'].map(kind => `installs relative sources from a ${kind} marketplace, including dependencies`),
        'a missing marketplace entry cannot report a successful external install or enable it',
        'invalid settings preserve the file and return the write failure before caching',
      ],
      'src/utils/plugins/pluginInstallationHelpers.compatibility.test.ts': [
        ...['user', 'project'].map(scope => `${scope} install preserves concurrent choices during dependency lookup`),
        'selected install binds the project registration to the settings root after a working directory change',
        'selected install preserves concurrent settings and only enables the requested plugin',
        ...['policy', 'settings'].map(kind => `selected install reports ${kind} refusal without rewriting the live registration`),
        'cache publication preserves an installed directory when preparing a ZIP for a new scope',
        'cache publication keeps the legacy sibling and other marketplace versions with the same name',
        'cache publication leaves the live version readable when registry validation fails',
        'cache publication cleans a staged plugin with an invalid manifest',
        ...['.', '..'].map(version => `cache publication rejects an ambiguous ${version} version without rebinding the installation`),
        'cache publication rejects an unreadable ZIP without changing the source or registration',
        'cache publication never exposes a partial version when copying fails',
      ].map(name => 'shared plugin installation > ' + name),
    },
  },
  {
    title: 'Shared settings conflicts and model selection ownership',
    command: [
      'bun', 'test', './src/server/__tests__/settings.test.ts', '--test-name-pattern',
      [
        'made by an older client before publication', 'custom model tag', 'legacy split custom model',
        'provider selected by the caller', 'provider change between catalog', 'obsolete automatic fallback',
        'rejects a stale selection', 'rechecks the index before publishing', 'confirms publication despite',
        'follows the newly activated provider', 'retains provider environment updates',
      ].join('|'),
    ],
    required: {
      'src/server/__tests__/settings.test.ts': [
        ...['user', 'official', 'project', 'local', 'agent'].map(scope =>
          `SettingsService > preserves a concurrent ${scope} settings edit made by an older client before publication`),
        ...['qwen:7b', 'vendor:family:8b', 'vendor:family:8b:1m'].map(id =>
          `Models API > round-trips a custom model tag without splitting its identifier (${id})`),
        'Models API > reads a legacy split custom model without rewriting the shared settings file',
        ...[null, 'old-provider', {}, ''].map(id =>
          `Models API > checks the provider selected by the caller before applying a model (${JSON.stringify(id)})`),
        'Models API > an obsolete automatic fallback cannot replace the users newly selected provider',
        // Bun 1.4.3 leaves %s literal for booleans, so each of these titles has two JUnit rows.
        ...[
          'refuses a provider change between catalog and settings reads (switched back=%s)',
          'PUT /api/models/current rejects a stale selection after switching providers (custom=%s)',
          'PUT /api/models/current rechecks the index before publishing (custom=%s)',
        ].map(name => ({ name: 'Models API > ' + name, count: 2 })),
        ...['index', 'user', 'managed'].map(lock =>
          `Models API > PUT /api/models/current confirms publication despite a failed ${lock} unlock`),
        'Models API > GET /api/models/current follows the newly activated provider without a prior providers context tier',
        'Models API > PUT /api/models/current retains provider environment updates already queued by another window',
      ],
    },
  },
  {
    title: 'Provider model extensions and trace settings writes during activation',
    command: [
      'bun', 'test', '--isolate',
      './src/server/__tests__/provider-runtime-env.test.ts',
      './src/server/__tests__/provider-write-guard.test.ts',
      './src/services/api/traceCapture.storage.test.ts',
      './src/utils/managedEnv.test.ts',
      '--test-name-pattern', [
        'synchronous provider readers', 'model extensions', 'native model', 'trace updates', 'legacy settings fields',
        'PowerShell managed file', 'uncommitted provider route', 'provider write guard', 'clears prior account aliases',
        'settings cannot re-enable interrupted turn recovery',
      ].join('|'),
    ],
    required: {
      'src/server/__tests__/provider-runtime-env.test.ts': contractSuites.provider['src/server/__tests__/provider-runtime-env.test.ts']!,
      'src/server/__tests__/provider-write-guard.test.ts': contractSuites.provider['src/server/__tests__/provider-write-guard.test.ts']!,
      'src/utils/managedEnv.test.ts': contractSuites.provider['src/utils/managedEnv.test.ts']!,
      'src/services/api/traceCapture.storage.test.ts': [
        'trace updates preserve the original on a managed settings read failure',
        'trace updates detect a replacement after staging and discard their temporary file',
        'trace updates share the managed settings lease during official activation',
      ],
    },
  },
  {
    title: 'Mobile push registration encryption, workspace and native draft migrations',
    command: [
      'bun', 'test', '--isolate',
      './src/server/services/mobilePushService.test.ts',
      './mobile/src/state/workspaceStorage.test.ts',
      './mobile/src/state/nativeTaskDrafts.test.ts',
      '--test-name-pattern', 'migration|extensions|encrypted|a version 1 manifest|cold start restores|a future .* blocks edits|a newer document stays read-only',
    ],
    required: {
      'mobile/src/state/workspaceStorage.test.ts': [
        'a version 1 manifest without follow-ups retains existing fields when typing and promoting a new draft',
        'cold start restores the pending first send and the next edit with independent attachments',
      ],
      'mobile/src/state/nativeTaskDrafts.test.ts': [
        'a newer document stays read-only and does not authorize a fresh draft',
      ],
    },
  },
  {
    title: 'Public browser device store migration',
    command: ['bun', 'test', './src/server/publicAccess.test.ts', '--test-name-pattern', 'old store migration|device store writes'],
  },
  {
    title: 'Private remote access settings migrate from legacy tunnels to Cloudflare',
    command: ['bun', 'run', 'test', '--', '--run', 'electron/services/publicAccess.test.ts', '-t', 'migrat|future|invalid saved|public access settings write protection'],
    cwd: 'desktop',
  },
  {
    title: 'Local index schema compatibility, archive classification and usage rebuild',
    command: [
      'bun', '--no-env-file', 'test', '--isolate',
      './src/server/services/localIndex/database.test.ts', './src/server/services/localIndex/coordinator.test.ts',
      '--test-name-pattern', 'frozen (real )?v[0-9]+|rebuilds v10 family claims',
    ],
    required: {
      'src/server/services/localIndex/database.test.ts': [
        'upgrades a frozen real v1 database to current without replaying v1 or losing rows',
        'upgrades a frozen real v2 database to current without losing session or locator rows',
        'upgrades a frozen real v3 database to current, keeping activity rows',
        'upgrades a frozen v4 cache additively and preserves its existing rows',
      ].map(name => 'local index database > ' + name),
    },
  },
  {
    title: 'Historical usage cache rebuild and future version preservation',
    command: ['bun', '--no-env-file', 'test', './src/utils/__tests__/statsCache.test.ts'],
  },
  {
    title: 'Trace projection resource-window schema migrations',
    command: ['bun', 'test', './src/server/services/localIndex/traceIndex.test.ts'],
  },
  {
    title: 'SiHub account store migration and preservation',
    command: ['bun', '--no-env-file', 'test', './src/server/services/echoflowApiService.test.ts', '--test-name-pattern', 'account data|extension fields|corrupt account'],
  },
  {
    title: 'Server persistent JSON migrations',
    command: ['bun', 'test', './src/server/__tests__/persistence-upgrade.test.ts'],
    required: {
      'src/server/__tests__/persistence-upgrade.test.ts': [
        ...['user', 'managed', 'index'].flatMap(scope => [
          `PowerShell UTF-16LE survives ${scope} startup and subsequent edits`,
          `preserves precise JSON extension values during a ${scope} write`,
          `a duplicate key cannot hide future ${scope} data from a writer`,
        ]),
        'precise provider extensions follow the surviving record after deletion',
        'a rounded schema cannot authorize a managed edit, but equivalent decimal versions remain readable',
        'a duplicate recovery version cannot authorize a provider rollback',
        'a provider activation interrupted by another writer retains ambiguous evidence and blocks the derived route',
        'official activation rechecks managed bytes after staging the provider index',
        'a rejected provider migration can be retried after the source is repaired',
        'a model selection cancelled while queued for managed settings is never published',
        ...['user', 'index'].map(lock => `an error releasing the ${lock} lease cannot undo a committed selection`),
        ...['providers.json', 'settings.json'].map(file => `losing the ${file} lease after staging cannot publish or release another writer`),
        ...['managed', 'shared', 'committed'].map(stop => `a process exit after the ${stop} rename recovers a coherent provider choice`),
      ].map(name => 'persistent storage upgrade migrations > ' + name),
    },
  },
  {
    title: 'Desktop UI preference migrations',
    command: [
      'bun',
      'test',
      './src/server/__tests__/desktop-ui-preferences.test.ts',
      '--test-name-pattern',
      'normalizes old schema files|future preferences|future schema|migrates a schema',
    ],
    required: {
      'src/server/__tests__/desktop-ui-preferences.test.ts': [
        'DesktopUiPreferencesService > rejects invalid pin requests, extra paths and writes to future preferences without changing the file',
        'DesktopUiPreferencesService > refuses every desktop preference write for a future schema',
      ],
    },
  },
  {
    title: 'Voice input preferences saved before AI correction and the personal vocabulary file',
    command: [
      'bun',
      'test',
      './src/server/__tests__/desktop-ui-preferences.test.ts',
      './src/server/services/voice/vocabulary/store.test.ts',
      '--test-name-pattern',
      'voiceInput|voice vocabulary file',
    ],
    required: {
      'src/server/services/voice/vocabulary/store.test.ts': [
        'voice vocabulary file (persistence) > a future version installed during a staged write survives with all its data',
      ],
    },
  },
  {
    title: 'Desktop localStorage migrations and complete persistence consumers',
    command: [
      'bun', 'run', 'test', '--', '--run', '--maxWorkers=1', '--no-file-parallelism',
      'src/theme/systemAppearance.test.ts',
      'src/theme/bootstrapScript.test.ts',
      'src/features/taskInbox/inboxReminders.test.ts',
      'src/stores/uiStore.test.ts',
      'src/stores/tabStore.test.ts',
      'src/stores/powerSettingsStore.test.ts',
      'src/stores/sessionRuntimeStore.test.ts',
      'src/pages/EmptySession.test.tsx',
      'src/lib/tabBehavior.test.ts',
      'src/pages/settings/TabBehaviorSettings.test.tsx',
      'src/stores/settingsStore.test.ts',
      'src/pages/settings/H5Settings.test.tsx',
      'src/pages/settings/GeneralSettingsTheme.test.tsx',
      'src/lib/persistenceMigrations.test.ts',
      'src/lib/legacyPreferenceMigration.test.ts',
      'src/i18n/locale.test.ts',
      'src/lib/workspace/persistence.test.ts',
      'src/lib/workspace/persistenceBridge.test.ts',
      'src/lib/persistenceHydration.test.tsx',
      'src/lib/desktopRuntime.test.ts',
      'src/lib/chatAppearance.test.ts',
      'src/lib/appZoom.test.ts',
      'src/stores/openTargetStore.test.ts',
      'src/__tests__/generalSettings.test.tsx',
      'src/pages/TerminalSettings.test.tsx',
    ],
    cwd: 'desktop',
    required: {
      'src/features/taskInbox/inboxReminders.test.ts': [
        'inbox reminder storage > retains extensions and refuses to clear another window’s later reminder',
      ],
      'src/lib/workspace/persistence.test.ts': [
        'bridge > isolates review source extensions by tab and exact turn when storage changes before flush',
      ],
      'src/lib/workspace/persistenceBridge.test.ts': [
        'workspace writer lifecycle > leaves an uncertain workspace copy untouched on pagehide',
        'workspace writer lifecycle > checks the global schema again when another window upgrades before flush',
      ],
    },
  },
]

export async function runCheck(check: Check, rootDir = process.cwd()): Promise<number> {
  const cwd = check.cwd ? `${rootDir}/${check.cwd}` : rootDir
  console.log(`\n[persistence-upgrade] ${check.title}`)
  const environment: Record<string, string> = {}
  if (check.nativeStorage) {
    if (process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION !== '1') {
      console.log('[persistence-upgrade] skipped native Electron profiles (requires GUI and ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION=1)')
      return 0
    }
    environment.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION = '1'
    for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
      if (process.env[name]) environment[name] = process.env[name]!
    }
    // The native suite runs from desktop/ with its own temporary home.
    if (process.env.XAUTHORITY) environment.XAUTHORITY = resolve(process.env.XAUTHORITY)
  }
  console.log(`$ ${check.command.join(' ')}`)
  const files = check.command.filter(arg => TEST_FILE_PATTERN.test(arg)).map(file => file.replace(/^\.\//, ''))
  const runner = check.command.includes('run') ? 'vitest' : 'bun'
  const command = check.command.includes('--no-env-file')
    ? check.command
    : ['bun', '--no-env-file', ...check.command.slice(1)]
  return runReportedTests(cwd, command, files, runner, check.required, environment)
}

if (import.meta.main) {
  let failures = 0
  for (const check of checks) {
    try {
      if (await runCheck(check) !== 0) failures += 1
    } catch (error) {
      console.error(`[persistence-upgrade] ${check.title}:`, error)
      failures += 1
    }
  }
  if (failures > 0) {
    console.error(`\n[persistence-upgrade] failed checks: ${failures}`)
    process.exit(1)
  }
  console.log('\n[persistence-upgrade] all checks passed')
}
