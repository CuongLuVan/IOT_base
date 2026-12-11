'use strict';

const { requireCore } = require('./core');

const { NotSupportedError } = requireCore('errors');

/** Errors with the names / messages of Mongoose 5. */
class MongooseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MongooseError';
  }
}

function typeName(kind) {
  return kind;
}

class CastError extends MongooseError {
  constructor(kind, value, path, reason, modelName) {
    const shown = typeof value === 'string' ? `"${value}"` : (() => {
      try {
        return `"${JSON.stringify(value)}"`;
      } catch (_) {
        return `"${String(value)}"`;
      }
    })();
    super(`Cast to ${typeName(kind)} failed for value ${shown} at path "${path}"${modelName ? ` for model "${modelName}"` : ''}`);
    this.name = 'CastError';
    this.stringValue = shown;
    this.kind = kind;
    this.value = value;
    this.path = path;
    this.reason = reason;
    if (modelName) this.model = modelName;
  }
}

class ValidatorError extends MongooseError {
  constructor({ message, path, value, kind }) {
    super(message);
    this.name = 'ValidatorError';
    this.properties = { message, type: kind, path, value };
    this.kind = kind;
    this.path = path;
    this.value = value;
  }
}

class ValidationError extends MongooseError {
  constructor(modelName) {
    super(`${modelName} validation failed`);
    this.name = 'ValidationError';
    this.errors = {};
    this._message = `${modelName} validation failed`;
  }

  addError(path, error) {
    this.errors[path] = error;
    const details = Object.keys(this.errors).map((key) => `${key}: ${this.errors[key].message}`).join(', ');
    this.message = `${this._message}: ${details}`;
  }
}

class StrictModeError extends MongooseError {
  constructor(path) {
    super(`Field \`${path}\` is not in schema and strict mode is set to throw.`);
    this.name = 'StrictModeError';
    this.path = path;
  }
}

function notSupported(feature) {
  return new NotSupportedError(`Mongoose ${feature} is not supported by db-adapter-mongoose`);
}

module.exports = { MongooseError, CastError, ValidatorError, ValidationError, StrictModeError, NotSupportedError, notSupported };
