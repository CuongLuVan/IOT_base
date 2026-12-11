'use strict';

/**
 * Compatibility scenarios. Each one runs against the real MongoDB server (reference) and
 * against every embedded engine; results (values, key order, error names / codes) must be
 * identical. `t` = { ObjectId, Long, Decimal128, Binary, now }.
 */
const path = require('path');

const WEB_MANAGER = path.resolve(__dirname, '..', '..', '..', 'web_manager', 'server');

function oid(n) {
  return `65a0000000000000000000${String(n).padStart(2, '0')}`;
}

function sensorFixtures(t) {
  const id = (n) => t.ObjectId.createFromHexString(oid(n));
  return [
    { _id: id(1), topic: 'pub_c/1', time: 1000, content: { payload: { va: '2500,6100', co: '1,0' } } },
    { _id: id(2), topic: 'pub_c/1', time: 2000, content: { payload: { va: '2500,6100', co: '1,0' } } },
    { _id: id(3), topic: 'pub_c/1', time: 3000, content: { payload: { va: '2600,6000', co: '3,0' } } },
    { _id: id(4), topic: 'pub_c/1', time: 4000, content: { payload: { co: 6, va: '12345' } } },
    { _id: id(5), topic: 'pub_c/2', time: 1500, content: { payload: { rc: 7, rs: 0 } } },
    { _id: id(6), topic: 'pub_c/1', time: 5000, content: { payload: { co: '0,0' } } },
    { _id: id(7), topic: 'pub_c/2', time: 2500, content: { payload: { va: 'x,y' } } },
    { _id: id(8), topic: 'pub_c/1', time: 6000, content: { packet: { cmd: 'publish' } } },
  ];
}

function mixedFixtures(t) {
  return [
    { _id: 1, name: 'a', n: 5, tags: ['x', 'y'], nested: { k: 1, arr: [{ q: 1 }, { q: 2 }] }, at: new Date(Date.UTC(2024, 0, 1, 20)) },
    { _id: 2, name: 'b', n: 10, tags: ['y'], nested: { k: 2 }, at: new Date(Date.UTC(2024, 0, 2, 3)) },
    { _id: 3, name: 'c', n: 2.5, tags: [], nested: { k: 1, arr: [{ q: 3 }] }, flag: true },
    { _id: 4, name: 'd', n: null, tags: ['z', 'x'], nested: null, flag: false },
    { _id: 5, name: 'e', tags: 'x', other: [1, 2, 3], at: new Date(Date.UTC(2023, 11, 31, 18)) },
    { _id: 6, name: 'F', n: '7', nested: { k: [1, 2] }, other: [[1], 2] },
    { _id: 7, name: 'g', n: -1, arr: [1, null], deep: { a: { b: { c: 'v' } } } },
    { _id: 'str', name: 'h', n: 0, oidRef: t.ObjectId.createFromHexString(oid(9)) },
  ];
}

async function seed(db, name, docs) {
  const collection = db.collection(name);
  await collection.insertMany(docs.map((doc) => ({ ...doc })));
  return collection;
}

const findAll = (collection, filter, options) => collection.find(filter, options).sort({ _id: 1 }).toArray();

const scenarios = {
  // ---- inserts ------------------------------------------------------------------------
  'insertOne / insertMany results': async (db) => {
    const c = db.collection('i');
    const one = await c.insertOne({ _id: 'a', v: 1 });
    const many = await c.insertMany([{ _id: 'b' }, { _id: 'c' }]);
    return { one, many, docs: await findAll(c, {}) };
  },
  'generated _id is set on the input object': async (db, t) => {
    const doc = { v: 1 };
    const result = await db.collection('g').insertOne(doc);
    return { same: result.insertedId.equals(doc._id), isOid: doc._id instanceof t.ObjectId || doc._id._bsontype === 'ObjectId' };
  },
  'duplicate _id insertOne': async (db) => {
    const c = db.collection('d');
    await c.insertOne({ _id: 1 });
    await c.insertOne({ _id: 1.0 });
  },
  'insertMany ordered stops at duplicate': async (db) => {
    const c = db.collection('d');
    try {
      await c.insertMany([{ _id: 1 }, { _id: 2 }, { _id: 1 }, { _id: 3 }]);
    } catch (error) {
      return { name: error.name, code: error.code, insertedCount: error.insertedCount, docs: await findAll(c, {}) };
    }
    return 'no error';
  },
  'insertMany unordered continues after duplicate': async (db) => {
    const c = db.collection('d');
    try {
      await c.insertMany([{ _id: 1 }, { _id: 1 }, { _id: 2 }], { ordered: false });
    } catch (error) {
      return { name: error.name, code: error.code, insertedCount: error.insertedCount, docs: await findAll(c, {}) };
    }
    return 'no error';
  },

  // ---- queries ------------------------------------------------------------------------
  'equality, dot notation, arrays': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const q = (filter) => findAll(c, filter, { projection: { _id: 1 } });
    return {
      str: await q({ name: 'b' }),
      num: await q({ n: 5 }),
      numFloat: await q({ n: 2.5 }),
      dot: await q({ 'nested.k': 1 }),
      arrContains: await q({ tags: 'x' }),
      arrExact: await q({ tags: ['x', 'y'] }),
      arrOrder: await q({ tags: ['y', 'x'] }),
      emptyArr: await q({ tags: [] }),
      subdocArray: await q({ 'nested.arr.q': 2 }),
      exactObject: await q({ nested: { k: 2 } }),
      exactObjectOrder: await q({ deep: { a: { b: { c: 'v' } } } }),
      nestedArrayValue: await q({ 'nested.k': 2 }),
      arrayIndex: await q({ 'other.0': 1 }),
      date: await q({ at: new Date(Date.UTC(2024, 0, 2, 3)) }),
      oid: await q({ oidRef: t.ObjectId.createFromHexString(oid(9)) }),
      bool: await q({ flag: true }),
      stringId: await q({ _id: 'str' }),
      idIn: await q({ _id: { $in: [1, 'str', 99] } }),
      undefinedIsNull: await q({ missing: undefined }),
    };
  },
  'array traversal rules for dotted paths': async (db) => {
    const c = await seed(db, 'p', [
      { _id: 1, a: [] }, { _id: 2, a: [1] }, { _id: 3, a: [{}] }, { _id: 4, a: [1, {}] }, { _id: 5, a: 5 },
      { _id: 6, a: [[1], 2] }, { _id: 7, a: [[]] }, { _id: 8, a: [[{ b: null }]] }, { _id: 9 }, { _id: 10, a: [null] },
    ]);
    const q = async (filter) => (await findAll(c, filter)).map((doc) => doc._id);
    return {
      bNull: await q({ 'a.b': null }),
      bNotExists: await q({ 'a.b': { $exists: false } }),
      bNeNull: await q({ 'a.b': { $ne: null } }),
      bInNull: await q({ 'a.b': { $in: [null] } }),
      index0: await q({ 'a.0': 1 }),
      index0Array: await q({ 'a.0': [1] }),
      index0Null: await q({ 'a.0': null }),
      index0bNull: await q({ 'a.0.b': null }),
      typeNull: await q({ 'a.b': { $type: 'null' } }),
      index0Size: await q({ 'a.0': { $size: 1 } }),
      index0ElemMatch: await q({ 'a.0': { $elemMatch: { $eq: 1 } } }),
      notGt: await q({ a: { $not: { $gt: 1 } } }),
    };
  },
  'null and $exists semantics': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const q = (filter) => findAll(c, filter, { projection: { _id: 1 } });
    return {
      nullEq: await q({ n: null }),
      neNull: await q({ n: { $ne: null } }),
      existsTrue: await q({ n: { $exists: true } }),
      existsFalse: await q({ n: { $exists: false } }),
      nestedNull: await q({ 'nested.k': null }),
      arrNull: await q({ arr: null }),
      throughScalarArray: await q({ 'other.x': null }),
      inNull: await q({ n: { $in: [null, 5] } }),
      ninNull: await q({ n: { $nin: [null, 5] } }),
    };
  },
  'comparison operators are type-bracketed': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const q = (filter) => findAll(c, filter, { projection: { _id: 1 } });
    return {
      gt: await q({ n: { $gt: 2 } }),
      gte0: await q({ n: { $gte: 0 } }),
      ltStr: await q({ name: { $lt: 'c' } }),
      gteStr: await q({ n: { $gte: '0' } }),
      range: await q({ n: { $gt: 0, $lte: 5 } }),
      dateRange: await q({ at: { $gte: new Date(Date.UTC(2024, 0, 1)), $lt: new Date(Date.UTC(2024, 1, 1)) } }),
      arrayElemCompare: await q({ other: { $gt: 2 } }),
      nullGte: await q({ n: { $gte: null } }),
      ne: await q({ name: { $ne: 'a' } }),
    };
  },
  'array, element and evaluation operators': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const q = (filter) => findAll(c, filter, { projection: { _id: 1 } });
    return {
      all: await q({ tags: { $all: ['x', 'y'] } }),
      allEmpty: await q({ tags: { $all: [] } }),
      size: await q({ tags: { $size: 1 } }),
      size0: await q({ tags: { $size: 0 } }),
      elemMatchValue: await q({ other: { $elemMatch: { $gte: 2, $lt: 3 } } }),
      elemMatchDoc: await q({ 'nested.arr': { $elemMatch: { q: { $gt: 1 } } } }),
      typeString: await q({ n: { $type: 'string' } }),
      typeNumber: await q({ n: { $type: 'number' } }),
      typeDouble: await q({ n: { $type: 'double' } }),
      typeInt: await q({ n: { $type: 'int' } }),
      typeArray: await q({ tags: { $type: 'array' } }),
      typeNull: await q({ n: { $type: 'null' } }),
      typeDate: await q({ at: { $type: 'date' } }),
      typeObjectId: await q({ oidRef: { $type: 'objectId' } }),
      typeCodes: await q({ n: { $type: [2, 10] } }),
      regex: await q({ name: /^[a-c]$/ }),
      regexOp: await q({ name: { $regex: '^f', $options: 'i' } }),
      regexIn: await q({ name: { $in: [/^a/, 'd'] } }),
      regexArray: await q({ tags: /^z/ }),
      notRegex: await q({ name: { $not: /^[a-c]/ } }),
      notOp: await q({ n: { $not: { $gt: 2 } } }),
      mod: await q({ n: { $mod: [5, 0] } }),
    };
  },
  'logical operators': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const q = (filter) => findAll(c, filter, { projection: { _id: 1 } });
    return {
      or: await q({ $or: [{ name: 'a' }, { n: { $lt: 0 } }] }),
      and: await q({ $and: [{ tags: 'x' }, { n: { $gt: 1 } }] }),
      nor: await q({ $nor: [{ tags: 'x' }, { n: null }] }),
      combined: await q({ tags: { $exists: true }, $or: [{ 'nested.k': 1 }, { flag: false }] }),
    };
  },

  // ---- projection / sort / paging ---------------------------------------------------------
  'projection': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const p = (projection) => findAll(c, {}, { projection });
    return {
      include: await p({ name: 1, n: 1 }),
      includeNoId: await p({ _id: 0, name: 1 }),
      exclude: await p({ tags: 0, nested: 0, at: 0, other: 0 }),
      onlyId: await p({ _id: 1 }),
      noId: await p({ _id: 0, deep: 1 }),
      nestedInclude: await p({ 'nested.k': 1 }),
      nestedArrayInclude: await p({ 'nested.arr.q': 1 }),
      deepExclude: await p({ 'deep.a.b': 0, tags: 0, nested: 0, other: 0, at: 0 }),
      slice: await p({ tags: { $slice: 1 }, name: 1 }),
    };
  },
  'projection error': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    return c.find({}, { projection: { a: 1, b: 0 } }).toArray();
  },
  'sort, skip, limit': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const ids = (docs) => docs.map((doc) => doc._id);
    return {
      byN: ids(await c.find({}).sort({ n: 1, _id: 1 }).toArray()),
      byNDesc: ids(await c.find({}).sort({ n: -1, _id: 1 }).toArray()),
      byName: ids(await c.find({}).sort({ name: 1 }).toArray()),
      byTagsAsc: ids(await c.find({}).sort({ tags: 1, _id: 1 }).toArray()),
      byTagsDesc: ids(await c.find({}).sort({ tags: -1, _id: 1 }).toArray()),
      byNested: ids(await c.find({}).sort({ 'nested.k': -1, _id: -1 }).toArray()),
      paged: ids(await c.find({}).sort({ _id: -1 }).skip(2).limit(3).toArray()),
      limitOnly: (await c.find({}).limit(2).toArray()).length,
      sortTypes: ids(await c.find({}).sort({ at: 1, _id: 1 }).toArray()),
    };
  },
  'count, estimatedDocumentCount, distinct': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    return {
      count: await c.countDocuments({ tags: { $exists: true } }),
      countSkipLimit: await c.countDocuments({}, { skip: 2, limit: 3 }),
      estimated: await c.estimatedDocumentCount(),
      distinctTags: await c.distinct('tags'),
      distinctK: await c.distinct('nested.k', { name: { $ne: 'z' } }),
      missingCollection: await db.collection('nope').countDocuments({}),
    };
  },
  'cursor API': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const cursor = c.find({ n: { $type: 'number' } }).sort({ n: 1 }).project({ _id: 0, n: 1 });
    const first = await cursor.next();
    const has = await cursor.hasNext();
    const second = await cursor.next();
    await cursor.close();
    const iterated = [];
    for await (const doc of c.find({}, { projection: { name: 1 } }).sort({ _id: -1 }).limit(3)) iterated.push(doc.name);
    const mapped = await c.find({ _id: { $in: [1, 2] } }).sort({ _id: 1 }).map((doc) => doc.name.toUpperCase()).toArray();
    return { first, has, second, iterated, mapped, findOne: await c.findOne({ name: 'b' }, { projection: { nested: 1 } }), findOneNone: await c.findOne({ name: 'zz' }) };
  },

  // ---- updates ------------------------------------------------------------------------
  'update operators': async (db) => {
    const c = db.collection('u');
    await c.insertMany([
      { _id: 1, a: 1, list: [1, 2, 3, 2], obj: { x: 1 }, s: 'v', d: [{ k: 1 }, { k: 2 }] },
      { _id: 2, a: 5, list: [], s: 'w' },
    ]);
    const out = {};
    out.set = await c.updateOne({ _id: 1 }, { $set: { 'obj.y': 2, 'new.deep': true, s: 'v' } });
    out.noop = await c.updateOne({ _id: 1 }, { $set: { s: 'v' } });
    out.inc = await c.updateOne({ _id: 1 }, { $inc: { a: 2, cnt: 1 }, $mul: { 'obj.x': 3, zero: 4 } });
    out.minmax = await c.updateOne({ _id: 1 }, { $min: { a: 0 }, $max: { top: 9 } });
    out.push = await c.updateOne({ _id: 1 }, { $push: { list: { $each: [9, 8], $slice: -4 } } });
    out.add = await c.updateOne({ _id: 1 }, { $addToSet: { list: { $each: [9, 100] } } });
    out.pull = await c.updateOne({ _id: 1 }, { $pull: { list: { $gte: 9 }, d: { k: 1 } } });
    out.pop = await c.updateOne({ _id: 1 }, { $pop: { list: -1 } });
    out.rename = await c.updateOne({ _id: 1 }, { $rename: { s: 'renamed' }, $unset: { 'obj.x': '' } });
    out.many = await c.updateMany({}, { $inc: { a: 10 } });
    out.none = await c.updateMany({ _id: 99 }, { $set: { a: 1 } });
    out.docs = await findAll(c, {});
    return out;
  },
  'upserts': async (db) => {
    const c = db.collection('up');
    // One equality field per upsert: with several, MongoDB itself seeds them in no fixed order.
    const a = await c.updateOne({ n: { $gt: 5 }, 'sub.v': 3 }, { $set: { s: 1 }, $setOnInsert: { created: true } }, { upsert: true });
    await c.updateOne({ k: 'x', n: { $lt: 0 } }, { $set: { s: 2 } }, { upsert: true });
    const b = await c.updateOne({ _id: 'fixed' }, { $inc: { n: 1 } }, { upsert: true });
    const c2 = await c.updateOne({ _id: 'fixed' }, { $inc: { n: 1 }, $setOnInsert: { never: 1 } }, { upsert: true });
    const r = await c.replaceOne({ _id: 'r' }, { v: 1 }, { upsert: true });
    const docs = (await c.find({}).sort({ _id: 1 }).toArray()).map((doc) => (typeof doc._id === 'string' ? doc : { ...doc, _id: 'generated' }));
    return { a: { ...a, upsertedId: a.upsertedId ? 'generated' : null }, b, c2, r, docs };
  },
  'update field order (lexicographic, across operators)': async (db) => {
    const c = db.collection('fo');
    const run = async (doc, update) => {
      await c.deleteMany({});
      await c.insertOne(doc);
      await c.updateOne({ _id: doc._id }, update);
      return c.findOne({ _id: doc._id });
    };
    return {
      mixed: await run({ _id: 1, m: 1 }, { $set: { z: 1, b: 2 }, $inc: { a: 1 } }),
      nested: await run({ _id: 1, m: 1 }, { $set: { 'x.z': 1, 'x.b': 2, c: 1 }, $push: { aa: 1 } }),
      existing: await run({ _id: 1, m: 1, x: { q: 1 } }, { $set: { 'x.b': 2, 'x.a': 1 } }),
      renameA: await run({ _id: 1, q: 1 }, { $rename: { q: 'a' }, $set: { b: 1 } }),
      renameZ: await run({ _id: 1, q: 1 }, { $rename: { q: 'z' }, $set: { b: 1 } }),
      bytes: await run({ _id: 1, q: 1 }, { $set: { B: 1, a: 1, _a: 1 } }),
      arrayGap: await run({ _id: 1, arr: [1] }, { $set: { 'arr.5': 1, 'arr.3': 2 } }),
    };
  },
  'replaceOne': async (db) => {
    const c = db.collection('r');
    await c.insertOne({ _id: 1, a: 1, b: 2 });
    const res = await c.replaceOne({ _id: 1 }, { c: 3, a: 9 });
    return { res, doc: await c.findOne({ _id: 1 }) };
  },
  'deletes': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    const one = await c.deleteOne({ tags: 'x' });
    const many = await c.deleteMany({ n: { $type: 'number' } });
    return { one, many, left: (await findAll(c, {})).map((doc) => doc._id) };
  },
  'findOneAndUpdate / Replace / Delete': async (db) => {
    const c = db.collection('f');
    await c.insertMany([{ _id: 1, v: 1, g: 'a' }, { _id: 2, v: 2, g: 'a' }, { _id: 3, v: 3, g: 'b' }]);
    return {
      before: await c.findOneAndUpdate({ g: 'a' }, { $inc: { v: 10 } }, { sort: { v: -1 } }),
      after: await c.findOneAndUpdate({ g: 'a' }, { $set: { x: 1 } }, { sort: { v: 1 }, returnDocument: 'after', projection: { _id: 0 } }),
      none: await c.findOneAndUpdate({ g: 'zz' }, { $set: { x: 1 } }),
      meta: await c.findOneAndUpdate({ _id: 3 }, { $set: { m: 1 } }, { includeResultMetadata: true, returnDocument: 'after' }),
      upsert: await c.findOneAndUpdate({ _id: 9 }, { $set: { u: true } }, { upsert: true, returnDocument: 'after' }),
      replaced: await c.findOneAndReplace({ _id: 3 }, { r: 1 }, { returnDocument: 'after' }),
      deleted: await c.findOneAndDelete({ g: 'a' }, { sort: { _id: -1 } }),
      docs: await findAll(c, {}),
    };
  },
  'bulkWrite': async (db) => {
    const c = db.collection('b');
    const res = await c.bulkWrite([
      { insertOne: { document: { _id: 1, v: 1 } } },
      { insertOne: { document: { _id: 2, v: 2 } } },
      { updateOne: { filter: { _id: 1 }, update: { $set: { v: 5 } } } },
      { updateMany: { filter: {}, update: { $inc: { v: 1 } } } },
      { replaceOne: { filter: { _id: 3 }, replacement: { v: 0 }, upsert: true } },
      { deleteOne: { filter: { _id: 2 } } },
    ]);
    return {
      counts: [res.insertedCount, res.matchedCount, res.modifiedCount, res.deletedCount, res.upsertedCount],
      docs: await findAll(c, {}),
    };
  },

  // ---- errors -------------------------------------------------------------------------
  'error: update without operators': (db) => db.collection('e').updateOne({}, { a: 1 }),
  'error: empty update': (db) => db.collection('e').updateOne({}, {}),
  'error: unknown query operator': async (db) => {
    await db.collection('e').insertOne({ a: 1 });
    return db.collection('e').find({ a: { $foo: 1 } }).toArray();
  },
  'error: unknown operator inside an embedded object filter': async (db) => {
    await db.collection('e').insertOne({ content: { a: 1 } });
    return db.collection('e').find({ content: { $coment_tag: null } }).toArray();
  },
  'error: $inc on a string': async (db) => {
    await db.collection('e').insertOne({ _id: 1, a: 'x' });
    return db.collection('e').updateOne({ _id: 1 }, { $inc: { a: 1 } });
  },
  'error: modify _id': async (db) => {
    await db.collection('e').insertOne({ _id: 1, a: 'x' });
    return db.collection('e').updateOne({ _id: 1 }, { $set: { _id: 2 } });
  },
  'error: conflicting update paths': async (db) => {
    await db.collection('e').insertOne({ _id: 1, a: { b: 1 } });
    return db.collection('e').updateOne({ _id: 1 }, { $set: { a: 1 }, $unset: { 'a.b': 1 } });
  },

  // ---- aggregation --------------------------------------------------------------------
  'aggregate: group / accumulators / sort': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    return c.aggregate([
      { $match: { name: { $ne: 'zz' } } },
      { $group: { _id: { $type: '$n' }, count: { $sum: 1 }, total: { $sum: '$n' }, avg: { $avg: '$n' }, min: { $min: '$n' }, max: { $max: '$n' }, names: { $push: '$name' }, first: { $first: '$name' }, set: { $addToSet: '$flag' } } },
      { $sort: { _id: 1 } },
    ]).toArray();
  },
  'aggregate: project order / computed / unwind / count': async (db, t) => {
    const c = await seed(db, 'm', mixedFixtures(t));
    return {
      project: await c.aggregate([{ $sort: { _id: 1 } }, { $limit: 3 }, { $project: { _id: 0, label: '$name', n: 1, name: 1, twice: { $multiply: ['$n', 2] } } }]).toArray(),
      addFields: await c.aggregate([{ $match: { _id: { $in: [1, 2] } } }, { $sort: { _id: 1 } }, { $addFields: { k2: '$nested.k', name: { $toUpper: '$name' } } }, { $unset: ['tags', 'at', 'nested'] }]).toArray(),
      unwind: await c.aggregate([{ $unwind: '$tags' }, { $group: { _id: '$tags', c: { $sum: 1 } } }, { $sort: { c: -1, _id: 1 } }]).toArray(),
      unwindPreserve: await c.aggregate([{ $match: { _id: { $in: [3, 5, 7] } } }, { $sort: { _id: 1 } }, { $unwind: { path: '$tags', preserveNullAndEmptyArrays: true, includeArrayIndex: 'i' } }, { $project: { tags: 1, i: 1 } }]).toArray(),
      count: await c.aggregate([{ $match: { n: { $type: 'number' } } }, { $count: 'numbers' }]).toArray(),
      countNone: await c.aggregate([{ $match: { n: 'nothing' } }, { $count: 'x' }]).toArray(),
      skipLimit: await c.aggregate([{ $sort: { _id: -1 } }, { $skip: 1 }, { $limit: 2 }, { $project: { _id: 1 } }]).toArray(),
      limitThenSkip: await c.aggregate([{ $sort: { name: 1 } }, { $limit: 4 }, { $skip: 1 }, { $project: { _id: 1 } }]).toArray(),
      exprs: await c.aggregate([{ $match: { _id: 1 } }, { $project: { _id: 0, cond: { $cond: [{ $gt: ['$n', 3] }, 'big', 'small'] }, ifNull: { $ifNull: ['$missing', 'dflt'] }, concat: { $concat: ['$name', '-', 'x'] }, size: { $size: '$tags' }, elem: { $arrayElemAt: ['$tags', -1] }, eqMissing: { $eq: ['$missing', null] }, year: { $year: '$at' }, local: { $dateToString: { format: '%Y-%m-%d %H:%M', date: '$at', timezone: 'Asia/Ho_Chi_Minh' } } } }]).toArray(),
    };
  },
  'aggregate: web_manager dataQuery pipelines': async (db, t) => {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const { buildPipeline } = require(path.join(WEB_MANAGER, 'services', 'mongo', 'dataQuery.js'));
    const c = db.collection('sensor_data');
    const docs = [];
    for (let i = 0; i < 40; i++) {
      docs.push({
        _id: i,
        time_save: new Date(Date.UTC(2024, 0, 1) + i * 7 * 3600 * 1000),
        temp: i % 7 === 0 ? 'bad' : i % 5 === 0 ? null : (i % 3 === 0 ? String(20 + i / 2) : 20 + i / 2),
        humi: 60 - i,
      });
    }
    await c.insertMany(docs);
    const base = { timeField: 'time_save', valueField: 'temp', timeStart: new Date(Date.UTC(2024, 0, 2)), timeEnd: new Date(Date.UTC(2024, 0, 10)), max: 1000, timezone: 'Asia/Ho_Chi_Minh' };
    const out = {};
    for (const type of [1, 2, 3, 4, 7]) {
      // eslint-disable-next-line no-await-in-loop
      out[type] = await c.aggregate(buildPipeline({ ...base, type }), { allowDiskUse: true }).toArray();
    }
    return out;
  },
  'aggregate: unsupported stage': async (db) => db.collection('m').aggregate([{ $lookup: { from: 'x', localField: 'a', foreignField: 'b', as: 'c' } }]).toArray(),

  // ---- web_manager device history queries ----------------------------------------------
  'deviceHistory queries': async (db, t) => {
    const c = db.collection('sensor_data');
    await c.createIndex({ topic: 1, time: -1 });
    await c.insertMany(sensorFixtures(t));
    const history = await c.find(
      { topic: 'pub_c/1', $or: [{ 'content.payload.va': { $exists: true } }, { 'content.payload.co': { $exists: true } }] },
      { projection: { _id: 0, time: 1, 'content.payload': 1 } },
    ).sort({ time: -1 }).limit(5000).batchSize(200).maxTimeMS(20000).toArray();
    const portFilter = { topic: 'pub_c/1', 'content.payload.co': { $type: 'string' } };
    const projection = { _id: 0, time: 1, 'content.payload.co': 1 };
    const before = await c.findOne({ ...portFilter, time: { $lt: 3000 } }, { projection, sort: { time: -1 }, maxTimeMS: 20000 });
    const window = await c.find({ ...portFilter, time: { $gte: 2000, $lte: 6000 } }, { projection }).sort({ time: 1 }).limit(3000000).toArray();
    const sensors = await c.find(
      { topic: 'pub_c/1', time: { $gte: 0, $lte: 9999 }, 'content.payload.va': { $type: 'string' } },
      { projection: { _id: 0, time: 1, 'content.payload.va': 1, 'content.payload.co': 1 } },
    ).sort({ time: 1 }).toArray();
    return { history, before, window, sensors, indexes: (await c.indexes()).map((index) => index.name) };
  },

  // ---- indexes / types ----------------------------------------------------------------
  'index on a path that later holds arrays': async (db) => {
    const c = db.collection('ix');
    await c.createIndex({ tag: 1 });
    await c.insertMany([{ _id: 1, tag: 'a' }, { _id: 2, tag: 'b' }]);
    const beforeArray = await findAll(c, { tag: 'a' });
    await c.insertOne({ _id: 3, tag: ['a', 'c'] });
    await c.insertOne({ _id: 4, tag: { sub: 1 } });
    return {
      beforeArray,
      afterArray: await findAll(c, { tag: 'a' }),
      inQuery: await findAll(c, { tag: { $in: ['c', 'b'] } }),
      sortedStrings: (await c.find({ _id: { $lte: 2 } }).sort({ tag: -1 }).toArray()).map((doc) => doc._id),
      dropped: await c.dropIndex('tag_1'),
      names: (await c.indexes()).map((index) => index.name),
    };
  },
  'unique index': async (db) => {
    const c = db.collection('uq');
    await c.createIndex({ email: 1 }, { unique: true });
    await c.insertOne({ _id: 1, email: 'a@x' });
    try {
      await c.insertOne({ _id: 2, email: 'a@x' });
    } catch (error) {
      return { name: error.name, code: error.code, keyValue: error.keyValue, count: await c.countDocuments({}) };
    }
    return 'no error';
  },
  'BSON types round-trip': async (db, t) => {
    const c = db.collection('types');
    const doc = {
      _id: 1,
      oid: t.ObjectId.createFromHexString(oid(42)),
      date: new Date(Date.UTC(2020, 5, 15, 1, 2, 3, 4)),
      bin: new t.Binary(Buffer.from([1, 2, 3, 250])),
      long: t.Long.fromString('9007199254740993'),
      smallLong: t.Long.fromNumber(42),
      dec: t.Decimal128.fromString('12.345'),
      nan: NaN,
      inf: -Infinity,
      regex: /ab+c/i,
      nested: { arr: [new Date(0), null, { x: t.ObjectId.createFromHexString(oid(43)) }] },
      empty: {},
      emptyArr: [],
    };
    await c.insertOne(doc);
    const back = await c.findOne({ _id: 1 });
    return { back, byDate: await c.countDocuments({ 'nested.arr': new Date(0) }), byNested: await c.countDocuments({ 'nested.arr.x': t.ObjectId.createFromHexString(oid(43)) }) };
  },
  'listCollections / drop': async (db) => {
    await db.collection('one').insertOne({ a: 1 });
    await db.collection('two').insertOne({ a: 1 });
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name).sort();
    const dropped = await db.collection('one').drop();
    const after = (await db.listCollections().toArray()).map((item) => item.name).sort();
    return { names, dropped, after, emptyFind: await db.collection('one').find({}).toArray() };
  },
};

/**
 * Documented, intentional differences from MongoDB (see docs/db-adapter/audit.md).
 * divergences[name](engine) returns the outcome the engine must produce instead of the
 * MongoDB one, or undefined when the engine behaves exactly like MongoDB.
 */
const notSupported = { error: { name: 'NotSupportedError', code: 'DB_ADAPTER_NOT_SUPPORTED' } };
const divergences = {
  // Stages outside the supported list fail loudly instead of returning a wrong result.
  'aggregate: unsupported stage': () => notSupported,
  // Only sqlite_json1 maintains real secondary (unique) indexes.
  'unique index': (engine) => (engine === 'sqlite_json1' ? undefined : notSupported),
};

module.exports = { scenarios, divergences, sensorFixtures, mixedFixtures, oid };
