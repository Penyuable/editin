/**
 * Pins the CMake version used for the app module's native (New Architecture codegen) build.
 *
 * Why: the SDK default (CMake 3.22.1) ships ninja 1.10.2, which cannot open paths longer than
 * 260 characters on Windows even when LongPathsEnabled=1. React Native codegen object paths in
 * this monorepo exceed that ("Filename longer than 260 characters"). CMake 3.31.x ships a ninja
 * with long-path support. Gradle downloads the package automatically if it is missing.
 * Harmless on macOS/Linux (CI), where the limit does not exist.
 */
const { withAppBuildGradle } = require('expo/config-plugins');

const MARKER = '// klipr: pinned cmake version';

module.exports = function withCmakeVersion(config, { version = '3.31.6' } = {}) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') throw new Error('with-cmake-version expects a Groovy app/build.gradle');
    let src = cfg.modResults.contents;
    if (!src.includes(MARKER)) {
      src = src.replace(
        /\nandroid \{\n/,
        `\nandroid {\n    ${MARKER}\n    externalNativeBuild {\n        cmake {\n            version "${version}"\n        }\n    }\n`,
      );
      if (!src.includes(MARKER)) throw new Error('with-cmake-version: could not find the android { } block');
    }
    cfg.modResults.contents = src;
    return cfg;
  });
};
