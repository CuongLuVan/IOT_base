'use strict';

/**
 * The same Mongoose scenarios run on the real Mongoose 5 (mongoose-original, over
 * mongodb-memory-server) and on the shim over every embedded engine. Results must be
 * identical: values and key order, error name / message / code.
 *
 * Schemas mirror mqttClient/app/models (defaults use fixed values instead of Date.now()
 * so that both sides produce the same documents).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  ENGINES, tempDir, engineConfig, startReference, stopReference,
} = require('../../db-adapter/test/helpers');
const { Mongoose } = require('../lib/Mongoose');

const T0 = 1700000000000;

function schemas(m) {
  const { Schema } = m;
  return {
    Chat: m.model('chat_data', new Schema({ topic: { type: String }, content: { type: Object }, time: { type: Number, default: T0 } })),
    CommentBlog: m.model('commentblogs', new Schema({
      comment_id: { type: Number }, topic: { type: String }, content: { type: Object }, time: { type: Number, default: T0 }, delete: { type: Boolean, default: false },
    })),
    Notification: m.model('noification_data', new Schema({
      id_user: { type: Number }, title: { type: String }, content: { type: String }, type_noification: { type: Number }, read: { type: Boolean }, time: { type: Number, default: T0 },
    })),
    SensorData: m.model('sensor_data', new Schema({ topic: { type: String }, content: { type: Object }, time: { type: Number, default: T0 } })),
    VotePage: m.model('vote_page', new Schema({
      link_pages: { type: String }, number_read: { type: Number, default: 1 }, value_vote: { type: Number, default: 0 }, id_read: { type: Number, default: 0 }, note: { type: String }, time: { type: Number, default: T0 },
    })),
    VoteProduct: m.model('vote_product', new Schema({
      id_product: { type: String }, number_vote: { type: Number, default: 1 }, value_vote: { type: Number, default: 1 }, avarge_vote: { type: Number, default: 1 }, id_vote: { type: Number, default: 0 }, note: { type: String }, time: { type: Number, default: T0 },
    })),
  };
}

const cb = (fn) => new Promise((resolve, reject) => fn((error, value) => (error ? reject(error) : resolve(value))));

const scenarios = {
  'insertMany + find (callbacks, as in BlockMemory / chat.route)': async (m) => {
    const { Chat } = schemas(m);
    const inserted = await cb((done) => Chat.insertMany([{ topic: 'a', content: { v: 1, nested: {} } }, { topic: 'b', content: { v: 2 } }, { topic: 'a', content: 'text' }], done));
    const found = await cb((done) => Chat.find({ topic: 'a' }, done));
    return { inserted, found, count: await Chat.countDocuments({}) };
  },
  'find().sort().limit().exec(cb) and promises': async (m) => {
    const { Notification } = schemas(m);
    await Notification.insertMany([1, 2, 3, 4].map((i) => ({ id_user: i % 2, title: `t${i}`, read: i > 2, time: T0 + i })));
    return {
      sorted: await cb((done) => Notification.find({ id_user: 0 }).sort({ time: -1 }).exec(done)),
      limited: await Notification.find({ id_user: 1 }).limit(1),
      unread: await Notification.find({ id_user: 1, read: false }),
      selected: await Notification.find({}).select('title -_id').sort('-time').lean(),
      stringNumber: await Notification.find({ id_user: '1' }).select({ title: 1 }).lean(),
    };
  },
  'findOne / insertMany with defaults (history.route votes)': async (m) => {
    const { VotePage, VoteProduct } = schemas(m);
    const none = await VotePage.findOne({ link_pages: 'x' });
    const pages = await VotePage.insertMany([{ link_pages: 'x', note: 'n' }, { link_pages: 'y', value_vote: '5' }]);
    const products = await VoteProduct.insertMany({ id_product: 'p1' });
    return { none, pages, products, one: await VotePage.findOne({ link_pages: 'y' }), product: await VoteProduct.findOne({ id_product: 'p1' }).lean() };
  },
  'findOneAndUpdate returns the old document (history.route notifications)': async (m) => {
    const { Notification } = schemas(m);
    await Notification.create({ id_user: 7, title: 'a', read: false });
    const before = await Notification.findOneAndUpdate({ id_user: 7 }, { read: true });
    const after = await Notification.findOneAndUpdate({ id_user: 7 }, { $set: { title: 'b' } }, { new: true });
    const missing = await Notification.findOneAndUpdate({ id_user: 99 }, { read: true });
    return { before, after, missing };
  },
  'findByIdAndUpdate with an invalid modifier (chat.controller)': async (m) => {
    const { Chat } = schemas(m);
    const chat = await Chat.create({ topic: 't', content: { chat_id: 1 } });
    return Chat.findByIdAndUpdate(chat._id, { $content: { delete: true } }, { new: true, upsert: true }).exec();
  },
  'find with an unknown operator inside a Mixed path (chat.controller)': async (m) => {
    const { Chat } = schemas(m);
    await Chat.create({ topic: 't', content: { chat_id: 1 } });
    return Chat.find({ topic: 't', content: { $coment_tag: null } });
  },
  'find with an exact embedded document (chat.controller)': async (m) => {
    const { Chat, CommentBlog } = schemas(m);
    await Chat.insertMany([{ topic: 't', content: { chat_id: 1 } }, { topic: 't', content: { chat_id: 1, x: 2 } }]);
    await CommentBlog.insertMany([{ topic: 't', comment_id: 3 }, { topic: 't', comment_id: 4, delete: true }]);
    return {
      exact: await Chat.find({ content: { chat_id: 1 } }).select('-_id content'),
      blogs: await cb((done) => CommentBlog.find({ topic: 't', delete: false }, done)),
      byComment: await CommentBlog.find({ topic: 't', comment_id: '4' }).select('comment_id -_id'),
    };
  },
  'insertMany ordered:false with duplicates (LissenAndReply)': async (m) => {
    const { SensorData } = schemas(m);
    const id = new m.Types.ObjectId('5f0000000000000000000001');
    await SensorData.create({ _id: id, topic: 's' });
    try {
      await SensorData.insertMany([{ topic: 'a' }, { _id: id, topic: 'dup' }, { topic: 'b' }], { ordered: false });
      return 'no error';
    } catch (error) {
      return { name: error.name, code: error.code, count: await SensorData.countDocuments({}) };
    }
  },
  'cast and validation errors': async (m) => {
    const { VoteProduct } = schemas(m);
    const outcomes = {};
    for (const [key, run] of Object.entries({
      castFind: () => VoteProduct.find({ number_vote: 'abc' }),
      castFindOne: () => VoteProduct.findOne({ id_vote: { $gt: 'x' } }),
      validation: () => VoteProduct.create({ id_product: 'p', number_vote: 'x' }),
      castUpdate: () => VoteProduct.updateOne({ id_product: 'p' }, { $set: { number_vote: 'y' } }),
    })) {
      try {
        // eslint-disable-next-line no-await-in-loop
        outcomes[key] = { value: await run() };
      } catch (error) {
        outcomes[key] = { error: { name: error.name, message: error.message, kind: error.kind, path: error.path } };
      }
    }
    return outcomes;
  },
  'update / updateMany / remove / deleteMany result shapes': async (m) => {
    const { Notification } = schemas(m);
    await Notification.insertMany([{ id_user: 1, read: false }, { id_user: 1, read: false }, { id_user: 2, read: true }]);
    return {
      update: await Notification.update({ id_user: 1 }, { read: true }),
      updateMulti: await Notification.update({ id_user: 1 }, { $set: { title: 'm' } }, { multi: true }),
      updateMany: await Notification.updateMany({ read: true }, { $inc: { type_noification: 1 } }),
      upsert: await Notification.updateOne({ id_user: 9 }, { title: 'u' }, { upsert: true }).then((result) => ({ ...result, upserted: result.upserted && result.upserted.length })),
      remove: await Notification.remove({ id_user: 2 }),
      deleteMany: await Notification.deleteMany({ id_user: 1 }),
      left: await Notification.find({}).select('-_id').lean(),
    };
  },
  'document save / modify / save again (history.controller)': async (m) => {
    const { VotePage } = schemas(m);
    const doc = new VotePage({ link_pages: 'z', extra: 'dropped by strict' });
    const isNew = doc.isNew;
    const saved = await cb((done) => doc.save(done));
    doc.number_read += 1;
    doc.note = 'changed';
    await doc.save();
    const stored = await VotePage.findById(doc._id).lean();
    return { isNew, savedIsNew: saved.isNew, sameId: doc.id === String(doc._id), json: doc.toJSON(), object: doc.toObject(), stored };
  },
  'count / distinct / exists / aggregate': async (m) => {
    const { VotePage } = schemas(m);
    await VotePage.insertMany([{ link_pages: 'a', value_vote: 3 }, { link_pages: 'a', value_vote: 5 }, { link_pages: 'b', value_vote: 1 }]);
    return {
      count: await VotePage.countDocuments({ link_pages: 'a' }),
      estimated: await VotePage.estimatedDocumentCount(),
      distinct: (await VotePage.distinct('link_pages')).sort(),
      exists: Boolean(await VotePage.exists({ link_pages: 'b' })),
      notExists: await VotePage.exists({ link_pages: 'q' }),
      grouped: await VotePage.aggregate([{ $group: { _id: '$link_pages', total: { $sum: '$value_vote' } } }, { $sort: { _id: 1 } }]),
    };
  },
};

// ---- comparable outcome ---------------------------------------------------------------

function normalize(value, ids) {
  if (value === null || value === undefined) return value === undefined ? '<undefined>' : null;
  if (value._bsontype === 'ObjectID' || value._bsontype === 'ObjectId') {
    const hex = value.toHexString();
    if (!ids.has(hex)) ids.set(hex, hex.startsWith('5f00') ? hex : `oid#${ids.size}`);
    return { $oid: ids.get(hex) };
  }
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map((item) => normalize(item, ids));
  if (typeof value === 'object') {
    // Mongoose documents (real or shim): compare their toObject() form.
    if (typeof value.toObject === 'function' && (value.$__ || value.$isDocument || value.constructor.modelName)) {
      return { document: normalize(value.toObject(), ids) };
    }
    const out = {};
    for (const key of Object.keys(value)) out[key] = normalize(value[key], ids);
    return out;
  }
  return value;
}

async function outcome(run) {
  const ids = new Map();
  try {
    return JSON.stringify({ value: normalize(await run(), ids) }, null, 1);
  } catch (error) {
    return JSON.stringify({ error: { name: error.name, message: error.message, code: error.code === undefined ? null : error.code } }, null, 1);
  }
}

// ---- runs -----------------------------------------------------------------------------

const names = Object.keys(scenarios);
const expected = new Map();

before(async () => {
  const { server } = await startReference();
  const Real = require('mongoose-original').Mongoose;
  for (let index = 0; index < names.length; index++) {
    const m = new Real();
    // eslint-disable-next-line no-await-in-loop
    await m.connect(`${server.getUri()}shim_${index}`, { useNewUrlParser: true, useUnifiedTopology: true, useCreateIndex: true });
    // eslint-disable-next-line no-await-in-loop
    await m.connection.db.dropDatabase();
    // eslint-disable-next-line no-await-in-loop
    expected.set(names[index], await outcome(() => scenarios[names[index]](m)));
    // eslint-disable-next-line no-await-in-loop
    await m.disconnect();
  }
});

after(stopReference);

for (const engine of ENGINES) {
  describe(`mongoose shim, DB_DRIVER=${engine}`, () => {
    names.forEach((name, index) => {
      it(name, async () => {
        const m = new Mongoose(engineConfig(engine, tempDir(`shim-${engine}`)));
        await m.connect(`mongodb://embedded/shim_${index}`, { useNewUrlParser: true, useUnifiedTopology: true });
        try {
          const actual = await outcome(() => scenarios[name](m));
          assert.equal(actual, expected.get(name));
        } finally {
          await m.disconnect();
        }
      });
    });
  });
}
