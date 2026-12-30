'use strict';

const { connectMongo, disconnectMongo } = require('../db/mongoose');
const { openSqlite, closeSqlite } = require('../db/sqlite');
const { MongoTransferRepository } = require('./mongoTransferRepository');
const { SqliteTransferRepository } = require('./sqliteTransferRepository');

async function createDatabaseAdapter(config) {
  if (config.dbClient === 'mongodb') {
    await connectMongo(config.mongoUri);
    const repository = new MongoTransferRepository();
    return {
      client: 'mongodb',
      repository,
      async close() {
        await disconnectMongo();
      },
    };
  }

  const db = openSqlite(config.dbPath);
  const repository = new SqliteTransferRepository(db);
  return {
    client: 'sqlite',
    repository,
    async close() {
      closeSqlite(db);
    },
  };
}

module.exports = { createDatabaseAdapter, MongoTransferRepository, SqliteTransferRepository };
