'use strict';

class AnalyticsService {
  constructor(repository) {
    this.repository = repository;
  }

  async getSummary() {
    const data = await this.repository.getAnalytics();
    return {
      summary: {
        totalRuns: data?.summary?.totalRuns || 0,
        compressRuns: data?.summary?.compressRuns || 0,
        decompressRuns: data?.summary?.decompressRuns || 0,
        totalOriginalBytes: data?.summary?.totalOriginalBytes || 0,
        totalOutputBytes: data?.summary?.totalOutputBytes || 0,
        totalBytesSaved: data?.summary?.totalBytesSaved || 0,
        avgCompressionRatio: data?.summary?.avgCompressionRatio || 0,
      },
      byMode: Array.isArray(data?.byMode) ? data.byMode : [],
      recent: Array.isArray(data?.recent) ? data.recent : [],
    };
  }
}

module.exports = { AnalyticsService };
