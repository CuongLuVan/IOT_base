let client;
let connecting;

// db-adapter: DB_DRIVER=mongodb (default) gives the official MongoDB driver; sqlite,
// sqlite_json1, lmdb, rocksdb, nedb give the same API over an embedded database (DB_PATH).
function getMongoClientClass() {
  try {
    return require('db-adapter').MongoClient;
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      throw new Error('db-adapter is missing. Run: yarn add file:../packages/db-adapter');
    }
    throw error;
  }
}

function getMongoUri() {
  if (!process.env.MONGODB_URI) {
    // Embedded engines only read the database name (MONGODB_DB is used by the data sources).
    if (process.env.DB_DRIVER && process.env.DB_DRIVER !== 'mongodb') return 'mongodb://embedded/';
    throw new Error('MONGODB_URI is not configured');
  }
  return process.env.MONGODB_URI;
}

async function getMongoClient() {
  if (client) return client;
  if (!connecting) {
    const MongoClient = getMongoClientClass();
    connecting = new MongoClient(getMongoUri(), {
      maxPoolSize: Number(process.env.MONGODB_MAX_POOL_SIZE || 10),
      serverSelectionTimeoutMS: Number(process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS || 5000),
    }).connect().then((connectedClient) => {
      client = connectedClient;
      return client;
    }).finally(() => {
      connecting = null;
    });
  }
  return connecting;
}

async function getCollection(source) {
  const mongoClient = await getMongoClient();
  return mongoClient.db(source.database).collection(source.collection);
}

module.exports = { getMongoClient, getCollection, getMongoUri };
