'use strict';

const path = require('path');
const { createRequire } = require('module');

/**
 * require() an optional dependency.
 *
 * The package is usually installed in the application through a "file:" dependency. npm
 * links it (realpath = packages/db-adapter), so a plain require() would not see the
 * application's node_modules. Look next to the application's entry script first (the
 * application's own driver version wins), then in the current working directory, then in
 * this package.
 *
 * Returns the module, or throws an Error with code 'DB_ADAPTER_MISSING_DEPENDENCY'.
 */
function loadOptional(name, hint, { from } = {}) {
  const tried = [];
  const attempts = [
    () => (require.main && require.main.filename ? createRequire(require.main.filename)(name) : undefined),
    () => createRequire(path.join(process.cwd(), 'noop.js'))(name),
    () => require(name),
    // Last: next to the calling package (e.g. db-adapter-mongoose's own mongoose-original).
    () => (from ? createRequire(path.join(from, 'noop.js'))(name) : undefined),
  ];
  for (const attempt of attempts) {
    try {
      const loaded = attempt();
      if (loaded !== undefined) return loaded;
    } catch (error) {
      if (error && error.code !== 'MODULE_NOT_FOUND') throw error;
      // A MODULE_NOT_FOUND raised for a dependency of the package (not the package itself)
      // is a broken install: report it rather than hiding it.
      if (error && error.message && !error.message.includes(`'${name}'`)) throw error;
      tried.push(error.message.split('\n')[0]);
    }
  }
  const error = new Error(
    `Thiếu thư viện "${name}"${hint ? ` (${hint})` : ''}. Cài bằng: npm install ${name}`,
  );
  error.code = 'DB_ADAPTER_MISSING_DEPENDENCY';
  error.dependency = name;
  throw error;
}

module.exports = { loadOptional };
