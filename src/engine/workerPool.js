'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const WORKER_SCRIPT = path.join(__dirname, 'worker.js');

class WorkerPool {
  constructor(size = 2) {
    this.size = Math.max(1, size);
    this.workers = [];
    this.idle = [];
    this.queue = [];
    this.nextJobId = 1;
    this.closed = false;

    for (let i = 0; i < this.size; i++) {
      this._spawnWorker();
    }
  }

  _spawnWorker() {
    if (this.closed) return;
    const worker = new Worker(WORKER_SCRIPT);
    const slot = { worker, activeJob: null };

    worker.on('message', (msg) => {
      const job = slot.activeJob;
      slot.activeJob = null;
      if (job) {
        if (msg.ok) {
          job.resolve(msg.stats);
        } else {
          job.reject(new Error(msg.error || 'Engine worker failed'));
        }
      }
      if (!this.closed) {
        this.idle.push(slot);
        this._dispatch();
      }
    });

    worker.on('error', (err) => {
      this._handleWorkerFailure(slot, err);
    });

    worker.on('exit', (code) => {
      if (!this.closed && code !== 0) {
        this._handleWorkerFailure(slot, new Error(`Engine worker exited with code ${code}`));
      }
    });

    this.workers.push(slot);
    this.idle.push(slot);
    this._dispatch();
  }

  _handleWorkerFailure(slot, err) {
    const job = slot.activeJob;
    slot.activeJob = null;
    if (job) {
      job.reject(err);
    }
    this.workers = this.workers.filter((w) => w !== slot);
    this.idle = this.idle.filter((w) => w !== slot);
    if (!this.closed) {
      this._spawnWorker();
    }
  }

  _dispatch() {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const slot = this.idle.pop();
      const job = this.queue.shift();
      slot.activeJob = job;
      slot.worker.postMessage({
        id: job.id,
        op: job.op,
        inputPath: job.inputPath,
        outputPath: job.outputPath,
      });
    }
  }

  run(op, inputPath, outputPath) {
    if (this.closed) {
      return Promise.reject(new Error('Worker pool is closed'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({
        id: this.nextJobId++,
        op,
        inputPath,
        outputPath,
        resolve,
        reject,
      });
      this._dispatch();
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;

    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job.reject(new Error('Server is shutting down'));
    }

    const activeWorkers = this.workers.slice();
    this.workers = [];
    this.idle = [];
    await Promise.all(activeWorkers.map((slot) => slot.worker.terminate()));
  }
}

module.exports = { WorkerPool };
