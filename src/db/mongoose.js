'use strict';

const mongoose = require('mongoose');

async function connectMongo(mongoUri) {
  mongoose.set('strictQuery', true);

  mongoose.connection.on('error', (err) => {
    console.error(`[mongo] connection error: ${err.message}`);
  });

  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 5000,
    autoIndex: true,
  });

  return mongoose.connection;
}

async function pingMongo() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return false;
  }
  await mongoose.connection.db.admin().ping();
  return true;
}

async function disconnectMongo() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

module.exports = { connectMongo, pingMongo, disconnectMongo };
