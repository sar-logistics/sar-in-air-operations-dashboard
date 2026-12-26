import { MongoClient } from 'mongodb';
import { DB, requireAccess } from './_auth.js';

const uri    = process.env.MONGO_URI;
const SECRET = process.env.BATCH_SECRET;
const TTL_MS = 6 * 60 * 60 * 1000; // 6 hrs

let mongoClient;
async function getClient() {
  if (!mongoClient) {
    mongoClient = new MongoClient(uri, { maxPoolSize: 5, socketTimeoutMS: 45000 });
    await mongoClient.connect();
  }
  return mongoClient;
}

let cache = { data: null, builtAt: null };

// A push empties the cache only of the server copy that received it, and staging never receives one
// (the data goes to the live site). So each load asks when data last arrived: every push wipes and
// re-inserts the records, and the newest record's creation time (from its ObjectId) is that time.
async function newestPush(db) {
  const newest = await Promise.all(['air_ops_export', 'air_ops_import', 'air_ops_etdeta'].map(name =>
    db.collection(name).find({}, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).next()));
  return Math.max(0, ...newest.map(d => d && d._id && d._id.getTimestamp ? d._id.getTimestamp().getTime() : 0));
}

async function buildCache(db) {
  console.log('[AIR-OPS] Building cache...');
  const expDocs   = await db.collection('air_ops_export').find({}).toArray();
  const impDocs   = await db.collection('air_ops_import').find({}).toArray();
  const userDocs  = await db.collection('users').find({}).toArray();
  const etdEtaDocs = await db.collection('air_ops_etdeta').find({}).toArray();
  const zoneMappingDocs = await db.collection('air_ops_zone_mapping').find({}).toArray();
  const opsMappingDocs = await db.collection('air_ops_ops_mapping').find({}).toArray();
  const allDocs   = [...expDocs, ...impDocs];
  // Every push wipes and re-inserts the records, so the newest record's
  // creation time (from its ObjectId) is when data was last pushed
  const newest = [...allDocs, ...etdEtaDocs].reduce((max, d) => {
    const t = d._id && typeof d._id.getTimestamp === 'function' ? d._id.getTimestamp().getTime() : 0;
    return t > max ? t : max;
  }, 0);
  console.log(`[AIR-OPS] Total docs: ${allDocs.length}, users: ${userDocs.length}, etdEta: ${etdEtaDocs.length}, zoneMapping: ${zoneMappingDocs.length}, opsMapping: ${opsMappingDocs.length}`);
  cache = { data: allDocs, users: userDocs, etdEta: etdEtaDocs, zoneMapping: zoneMappingDocs, opsMapping: opsMappingDocs, lastSyncAt: newest ? new Date(newest).toISOString() : null, builtAt: new Date().toISOString() };
  return cache;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-batch-secret');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'POST') {
    const secret = req.headers['x-batch-secret'];
    if (!secret || secret !== SECRET) return res.status(401).json({ error: 'Unauthorized' });

    const { action, records, direction } = req.body;

    if (action === 'wipe') {
      const c  = await getClient();
      const db = c.db(DB);
      const colName = direction === 'Export' ? 'air_ops_export' : direction === 'Import' ? 'air_ops_import' : direction === 'EtdEta' ? 'air_ops_etdeta' : direction === 'ZoneMapping' ? 'air_ops_zone_mapping' : direction === 'OpsMapping' ? 'air_ops_ops_mapping' : null;
      if (!colName) return res.status(400).json({ error: 'Invalid direction' });
      const result = await db.collection(colName).deleteMany({});
      cache = { data: null, builtAt: null };
      return res.status(200).json({ deleted: result.deletedCount, direction });
    }

    if (action === 'push') {
      if (!records || !records.length) return res.status(400).json({ error: 'No records' });
      const c  = await getClient();
      const db = c.db(DB);
      const colName = direction === 'Export' ? 'air_ops_export' : direction === 'Import' ? 'air_ops_import' : direction === 'ZoneMapping' ? 'air_ops_zone_mapping' : direction === 'OpsMapping' ? 'air_ops_ops_mapping' : 'air_ops_etdeta';
      const result = await db.collection(colName).insertMany(records, { ordered: false });
      cache = { data: null, builtAt: null };
      return res.status(200).json({ inserted: result.insertedCount, direction });
    }

    return res.status(400).json({ error: 'Unknown action' });
  }

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const { ping, forceRefresh } = req.query || {};
    if (ping) return res.status(200).json({ ok: true });   // keeps the function warm: no data
    try {
      const c = await getClient();
      // Only a signed-in dashboard user or the data sync script
      if (!await requireAccess(c, req, res, { allowScript: true })) return;
      const db = c.db(DB), now = new Date();
      if (forceRefresh || !cache.data || !cache.builtAt || (now - new Date(cache.builtAt)) > TTL_MS
          || await newestPush(db) > new Date(cache.lastSyncAt || 0).getTime()) {
        await buildCache(db);
      }
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-Age', Math.floor((new Date() - new Date(cache.builtAt)) / 1000));
      return res.status(200).json({ records: cache.data, users: cache.users || [], etdEta: cache.etdEta || [], zoneMapping: cache.zoneMapping || [], opsMapping: cache.opsMapping || [], lastSyncAt: cache.lastSyncAt || null, builtAt: cache.builtAt });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
