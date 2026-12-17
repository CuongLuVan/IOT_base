'use strict';
const path = require('path');

// Installed package when deployed alone (package.json "file:" dependency),
// the monorepo copy otherwise.
function load(name, dir) {
  try {
    return require(name);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !String(error.message).includes(name)) throw error;
    return require(path.join(__dirname, '..', '..', '..', '..', 'packages', dir));
  }
}

module.exports = {
  mesh: load('iot-service-mesh', 'service-mesh'),
  credentials: load('iot-mqtt-credentials', 'mqtt-credentials'),
};
