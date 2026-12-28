const version = process.env.ECHOFLOW_LOCAL_VERSION ?? '999.0.0-local';
const packageUrl = process.env.ECHOFLOW_LOCAL_PACKAGE_URL ?? '@echoflow/agentmates';
const buildTime = process.env.ECHOFLOW_LOCAL_BUILD_TIME ?? new Date().toISOString();

process.env.ECHOFLOW_LOCAL_SKIP_REMOTE_PREFETCH ??= '1';

const buildMetadata = {
  VERSION: version,
  PACKAGE_URL: packageUrl,
  NATIVE_PACKAGE_URL: packageUrl,
  BUILD_TIME: buildTime,
  FEEDBACK_CHANNEL: 'local',
  VERSION_CHANGELOG: '',
  ISSUES_EXPLAINER: '',
}

declare global {
  const MACRO: Readonly<typeof buildMetadata>
}

Object.assign(globalThis, { MACRO: buildMetadata })

// Switch to the current workspace
if (process.env.CALLER_DIR) {
  process.chdir(process.env.CALLER_DIR);
}

export {}