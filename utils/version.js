/**
 * @module utils/version
 * @description Server-side version management utility.
 * Priority: APP_VERSION env var → consumer package.json fallback.
 */

import { readFileSync } from 'fs';
import { dirname, join } from 'path';

let versionCache = null;

/**
 * Configure the base directory for package.json resolution.
 * By default, walks up from this file. Call this if your package.json
 * is in a different location.
 */
let _packageDir = null;

/**
 * Set the directory containing the consuming application's package.json.
 * @param {string} dir - Absolute path to the directory
 */
export function setPackageDir(dir) {
  _packageDir = dir;
  versionCache = null;
}

function loadPackageVersion() {
  const searchDir = _packageDir || process.cwd();
  try {
    const packagePath = join(searchDir, 'package.json');
    const packageJson = JSON.parse(readFileSync(packagePath, 'utf-8'));
    return packageJson.version;
  } catch {
    return '0.0.0-DEV';
  }
}

/**
 * Get version info object.
 * @param {Object} [options]
 * @param {string} [options.appName='App'] - Application name for display strings
 * @returns {{version: string, buildDate: string, buildEnv: string, displayString: string, fullString: string}}
 */
export function getVersionInfo(options = {}) {
  if (versionCache) return versionCache;

  const { appName = 'App' } = options;
  const version = process.env.APP_VERSION || loadPackageVersion();
  const buildDate = process.env.BUILD_DATE || new Date().toISOString().split('T')[0];
  const buildEnv = process.env.NODE_ENV || 'development';

  versionCache = {
    version,
    buildDate,
    buildEnv,
    displayString: `v${version}`,
    fullString: `${appName} v${version} (${buildEnv}) - Built ${buildDate}`
  };

  return versionCache;
}
