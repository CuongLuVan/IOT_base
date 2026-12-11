'use strict';

/**
 * Same scenarios on the real MongoDB server and on every embedded engine; the outcomes
 * must be identical (values, field order, error name and code).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bson = require('bson');
const { MongoClient } = require('../facade/MongoClient');
const { scenarios, divergences } = require('./scenarios');
const {
  ENGINES, tempDir, engineConfig, outcome, startReference, stopReference,
} = require('./helpers');

const types = require('../core/types');

const t = {
  ObjectId: types.ObjectId, Long: types.Long, Decimal128: types.Decimal128, Binary: types.Binary,
};
// The reference driver has its own copy of bson: give it its own constructors.
const tRef = {
  ObjectId: bson.ObjectId, Long: bson.Long, Decimal128: bson.Decimal128, Binary: bson.Binary,
};

const names = Object.keys(scenarios);
const expected = new Map();

before(async () => {
  const { client } = await startReference();
  for (let index = 0; index < names.length; index++) {
    const db = client.db(`ref_${index}`);
    await db.dropDatabase();
    // eslint-disable-next-line no-await-in-loop
    expected.set(names[index], await outcome(() => scenarios[names[index]](db, tRef)));
  }
});

after(stopReference);

for (const engine of ENGINES) {
  describe(`DB_DRIVER=${engine}`, () => {
    let client;
    before(async () => {
      client = await new MongoClient('mongodb://embedded/test', { dbAdapterConfig: engineConfig(engine, tempDir(engine)) }).connect();
    });
    after(async () => {
      if (client) await client.close();
    });
    it('data, indexes and BSON types survive a restart', async () => {
      const config = engineConfig(engine, tempDir(`restart-${engine}`));
      const id = types.ObjectId.createFromHexString('65a1b2c3d4e5f60718293a4b');
      const at = new Date(Date.UTC(2026, 1, 3, 4, 5, 6, 789));
      const first = await new MongoClient('mongodb://embedded/keep', { dbAdapterConfig: config }).connect();
      const c1 = first.db().collection('k');
      await c1.createIndex({ at: -1 });
      await c1.insertMany([{ _id: id, at, n: types.Long.fromString('9007199254740993'), nested: { a: [1, 'x', null] } }, { _id: 2, gone: true }]);
      await c1.deleteOne({ _id: 2 });
      await c1.updateOne({ _id: id }, { $inc: { count: 1 } });
      await first.close();

      const second = await new MongoClient('mongodb://embedded/keep', { dbAdapterConfig: config }).connect();
      try {
        const c2 = second.db().collection('k');
        const docs = await c2.find({}).toArray();
        assert.equal(docs.length, 1);
        assert.ok(docs[0]._id.equals(id));
        assert.equal(docs[0].at.getTime(), at.getTime());
        assert.equal(docs[0].n.toString(), '9007199254740993');
        assert.deepEqual(docs[0].nested, { a: [1, 'x', null] });
        assert.equal(docs[0].count, 1);
        assert.deepEqual((await c2.indexes()).map((index) => index.name), ['_id_', 'at_-1']);
        assert.deepEqual((await second.db().listCollections().toArray()).map((item) => item.name), ['k']);
      } finally {
        await second.close();
      }
    });

    names.forEach((name, index) => {
      it(name, async () => {
        const actual = await outcome(() => scenarios[name](client.db(`t_${index}`), t));
        const divergent = divergences[name] && divergences[name](engine);
        if (divergent) assert.deepEqual(JSON.parse(actual), divergent);
        else assert.equal(actual, expected.get(name));
      });
    });
  });
}
