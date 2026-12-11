'use strict';

/* eslint-disable no-await-in-loop */
// Writes like mqttClient, reads like web_manager; prints a JSON summary (see compare.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const ROOT = path.resolve(__dirname, '../../../..');
const WM = path.join(ROOT, 'web_manager/server/');
const MQ = path.join(ROOT, 'mqttClient/');
(async () => {
  const out = {};
  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MQTT_MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true });
  const SensorData = require(MQ + 'app/models/SensorData.model.js');
  const T = Date.UTC(2026, 10, 20, 3, 0, 0);
  const H = 3600 * 1000;
  const batch = [];
  const ports = [1, 1, 3, 3, 2, 0, 0, 1, 3, 3];
  for (let i = 0; i < ports.length; i++) {
    batch.push({ topic: 'dev/1', content: { payload: { co: `${ports[i]},1`, ts: i }, packet: { qos: 1 } }, time: T + i * 7 * H });
    batch.push({ topic: 'dev/2', content: { payload: { va: `${20 + i},${50 + (i % 3)}` }, packet: { qos: 0 } }, time: T + i * 5 * H + 60000 });
  }
  batch.push({ topic: 'dev/1', content: { payload: { co: 6 } }, time: T + 3 * H + 1 });
  const inserted = await SensorData.insertMany(batch, { ordered: false });
  out.inserted = inserted.length;
  out.byModel = (await SensorData.find({ topic: 'dev/2' }).sort({ time: -1 }).limit(2).select('-_id time content').lean());

  // routes/cron.route.js: MySQL rows flagged deleteflag = 1 are archived in delete_data.
  const DataDelete = require(MQ + 'cron/models/dataDelete.js');
  const row = { id: 5, name: 'x', created_at: new Date(Date.UTC(2025, 4, 6, 7, 8, 9)), deleteflag: 1, oldid: 0, note: null };
  await new Promise((resolve, reject) => DataDelete.insertMany({ table: 'device', data: row, value: row.id, originId: row.id, time: T }, (error, data) => (error ? reject(error) : resolve(data))));
  out.archived = await DataDelete.find({ table: 'device' }).select('-_id').lean();
  out.mongooseNow = mongoose.now() instanceof Date;

  const { getCollection, getMongoClient } = require(WM + 'services/mongo/mongoClient.js');
  const sources = require(WM + 'defines/mongoDataSources.js');
  const raw = await getCollection(sources.sensor);
  const D = Date.UTC(2026, 0, 30, 20, 0, 0);
  await raw.insertMany(Array.from({ length: 40 }, (_, i) => ({ time_save: new Date(D + i * 11 * H), temp: i % 7 === 0 ? 'bad' : 20 + (i % 5), humi: String(40 + i) })));

  const history = require(WM + 'services/mongo/deviceHistory.js');
  const now = T + 80 * H;
  out.history1 = await history.getDeviceHistory('dev/1', 5);
  if (!out.history1.history.length) throw new Error('deviceHistory read no data: check MONGODB_DEVICE_COLLECTION');
  out.history2 = await history.getDeviceHistory('dev/2', 3);
  out.stats = await history.getSwitchStats('dev/1', { groupBy: 'day', count: 7 }, now);
  out.statsMonth = await history.getSwitchStats('dev/1', { groupBy: 'month', count: 2 }, now);
  out.sensor = await history.getSensorData('dev/2', { groupBy: 'day', count: 7 }, now);

  const { validateRequest, buildPipeline } = require(WM + 'services/mongo/dataQuery.js');
  const queries = {};
  for (const type of [1, 2, 3, 4, 5, 6, 7]) {
    const query = validateRequest({ info: 'sensor', type_time: 'time_save', data_check: 'temp', type, export: 1, time_start: '2026-01-31', time_end: '2026-03-01', max: 50 });
    const docs = await raw.aggregate(buildPipeline(query), { allowDiskUse: true }).toArray();
    queries[type] = type === 1 ? docs.map(({ _id, ...rest }) => rest) : docs;
  }
  out.dataQuery = queries;

  const query = validateRequest({ info: 'sensor', type_time: 'time_save', data_check: 'humi', type: 3, export: 3, time_start: '2026-01-31', time_end: '2026-03-01', max: 100 });
  const outputPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'csv-')), 'x.csv');
  out.worker = await new Promise((resolve) => {
    const worker = new Worker(WM + 'workers/mongoCsvExport.worker.js', { workerData: { query, outputPath, mongoUri: require(WM + 'services/mongo/mongoClient.js').getMongoUri() } });
    worker.once('message', resolve);
    worker.once('error', (error) => resolve({ status: 'error', error: error.message }));
  });
  out.csv = out.worker.status === 'completed' ? fs.readFileSync(outputPath, 'utf8') : null;
  await mongoose.disconnect();
  await (await getMongoClient()).close();
  console.log(JSON.stringify(out, null, 1));
})().catch((error) => { console.error('FAILED', error); process.exit(1); });
